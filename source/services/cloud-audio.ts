import {readFileSync, writeFileSync} from 'node:fs';
import {basename} from 'node:path';
import {type ClientOptions, WebSocket} from 'ws';
import type {AIProviderConfig} from '@/types/config';

// OpenAI shuts down every /v1/audio/speech model on 2027-01-06. The named
// replacement only runs on the Realtime API, so speech goes over a WebSocket.
const CLOUD_TTS_MODEL = 'gpt-realtime-2.1-mini';
const CLOUD_TTS_INSTRUCTIONS =
	'You are a text-to-speech engine. Read the user message aloud exactly as written, word for word. Do not answer it, add to it or comment on it.';
// The Realtime API only outputs 16-bit mono PCM at 24 kHz.
const CLOUD_TTS_SAMPLE_RATE = 24_000;
const CLOUD_TTS_DEFAULT_VOICE = 'alloy';
const VOICES_MISSING_FROM_REALTIME = new Set(['fable', 'nova', 'onyx']);

export class CloudAudioError extends Error {
	constructor(
		message: string,
		public readonly code?: string,
	) {
		super(message);
		this.name = 'CloudAudioError';
	}
}

export class CloudAudioUnsupportedError extends CloudAudioError {
	constructor(providerName?: string) {
		super(
			`Provider ${providerName || 'unknown'} does not support cloud STT/TTS endpoints.`,
			'UNSUPPORTED_PROVIDER',
		);
		this.name = 'CloudAudioUnsupportedError';
	}
}

export function supportsCloudAudio(providerConfig?: AIProviderConfig | null): {
	stt: boolean;
	tts: boolean;
} {
	if (!providerConfig) {
		return {stt: false, tts: false};
	}

	const sdk = (providerConfig.sdkProvider || '').toLowerCase();
	const name = (providerConfig.name || '').toLowerCase();
	const baseURL = providerConfig.config?.baseURL || '';
	const isVerifiedOpenAIBaseUrl = (() => {
		if (!baseURL) return true;
		try {
			const url = new URL(baseURL);
			return url.protocol === 'https:' && url.hostname === 'api.openai.com';
		} catch {
			return false;
		}
	})();

	// Explicit allowlist: Only genuine OpenAI is confirmed to support
	// /v1/audio/transcriptions (speech to text) and the Realtime API (text to speech).
	// Fail closed for generic 'openai-compatible' providers (Ollama, LM Studio, llama.cpp, OpenRouter)
	// that do not implement them.
	const isRealOpenAI =
		(name === 'openai' || sdk === 'openai') && isVerifiedOpenAIBaseUrl;

	return {
		stt: Boolean(isRealOpenAI),
		tts: Boolean(isRealOpenAI),
	};
}

export interface CloudSTTOptions {
	providerConfig?: AIProviderConfig | null;
	timeoutMs?: number;
	signal?: AbortSignal;
	fetchFn?: typeof fetch;
}

export interface CloudTTSOptions {
	providerConfig?: AIProviderConfig | null;
	timeoutMs?: number;
	signal?: AbortSignal;
	voice?: string;
	createWebSocket?: (url: string, options: ClientOptions) => WebSocket;
}

/**
 * Transcribe audio via cloud endpoint (e.g. OpenAI /v1/audio/transcriptions)
 */
export async function transcribeCloudAudio(
	filePath: string,
	options: CloudSTTOptions = {},
): Promise<string> {
	const {providerConfig, timeoutMs = 60_000, signal, fetchFn = fetch} = options;

	if (!supportsCloudAudio(providerConfig).stt) {
		throw new CloudAudioUnsupportedError(providerConfig?.name);
	}

	const apiKey =
		providerConfig?.config?.apiKey || process.env.OPENAI_API_KEY || '';

	if (!apiKey) {
		throw new CloudAudioError(
			`No API key configured for cloud STT (provider: ${providerConfig?.name || 'unknown'}).`,
			'MISSING_API_KEY',
		);
	}

	const baseUrl = (
		providerConfig?.config?.baseURL || 'https://api.openai.com/v1'
	).replace(/\/+$/, '');

	const endpoint = `${baseUrl}/audio/transcriptions`;

	const fileBuffer = readFileSync(filePath);
	const fileName = basename(filePath) || 'audio.wav';
	const fileBlob = new Blob([fileBuffer], {type: 'audio/wav'});

	const formData = new FormData();
	formData.append('file', fileBlob, fileName);
	formData.append('model', 'gpt-transcribe');

	const abortController = new AbortController();
	const timer = setTimeout(() => abortController.abort(), timeoutMs);

	const abortHandler = () => abortController.abort();
	if (signal) {
		signal.addEventListener('abort', abortHandler);
	}

	try {
		const response = await fetchFn(endpoint, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${apiKey}`,
			},
			body: formData,
			signal: abortController.signal,
		});

		if (!response.ok) {
			const errBody = await response.text().catch(() => '');
			throw new CloudAudioError(
				`Cloud STT failed with status ${response.status}: ${errBody || response.statusText}`,
				'HTTP_ERROR',
			);
		}

		const data = (await response.json()) as {text?: string};
		return (data.text || '').trim();
	} catch (err) {
		if (err instanceof CloudAudioError) throw err;
		if (signal?.aborted || abortController.signal.aborted) {
			throw new CloudAudioError('Cloud STT aborted', 'ABORTED');
		}
		throw new CloudAudioError(
			`Cloud STT request failed: ${err instanceof Error ? err.message : String(err)}`,
			'NETWORK_ERROR',
		);
	} finally {
		clearTimeout(timer);
		if (signal) signal.removeEventListener('abort', abortHandler);
	}
}

/**
 * Synthesize speech via the OpenAI Realtime API and write it as a WAV file.
 */
export async function synthesizeCloudSpeech(
	text: string,
	outputPath: string,
	options: CloudTTSOptions = {},
): Promise<void> {
	const {
		providerConfig,
		timeoutMs = 60_000,
		signal,
		voice = CLOUD_TTS_DEFAULT_VOICE,
		createWebSocket = (url, wsOptions) => new WebSocket(url, wsOptions),
	} = options;

	if (!supportsCloudAudio(providerConfig).tts) {
		throw new CloudAudioUnsupportedError(providerConfig?.name);
	}

	const apiKey =
		providerConfig?.config?.apiKey || process.env.OPENAI_API_KEY || '';

	if (!apiKey) {
		throw new CloudAudioError(
			`No API key configured for cloud TTS (provider: ${providerConfig?.name || 'unknown'}).`,
			'MISSING_API_KEY',
		);
	}

	if (signal?.aborted) {
		throw new CloudAudioError('Cloud TTS aborted', 'ABORTED');
	}

	const baseUrl = (
		providerConfig?.config?.baseURL || 'https://api.openai.com/v1'
	).replace(/\/+$/, '');

	const endpoint = `${baseUrl.replace(/^http/, 'ws')}/realtime?model=${CLOUD_TTS_MODEL}`;

	const pcm = await new Promise<Buffer>((resolve, reject) => {
		const chunks: Buffer[] = [];
		const ws = createWebSocket(endpoint, {
			headers: {Authorization: `Bearer ${apiKey}`},
		});

		let settled = false;
		const finish = (err?: CloudAudioError) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', abortHandler);
			ws.terminate();
			if (err) reject(err);
			else resolve(Buffer.concat(chunks));
		};
		const abortHandler = () =>
			finish(new CloudAudioError('Cloud TTS aborted', 'ABORTED'));
		const timer = setTimeout(
			() =>
				finish(
					new CloudAudioError(
						`Cloud TTS timed out after ${timeoutMs}ms`,
						'ABORTED',
					),
				),
			timeoutMs,
		);
		signal?.addEventListener('abort', abortHandler);

		ws.on('open', () => {
			const events = [
				{
					type: 'session.update',
					session: {
						type: 'realtime',
						output_modalities: ['audio'],
						instructions: CLOUD_TTS_INSTRUCTIONS,
						audio: {
							output: {
								voice: VOICES_MISSING_FROM_REALTIME.has(voice)
									? CLOUD_TTS_DEFAULT_VOICE
									: voice,
								format: {type: 'audio/pcm', rate: CLOUD_TTS_SAMPLE_RATE},
							},
						},
					},
				},
				{
					type: 'conversation.item.create',
					item: {
						type: 'message',
						role: 'user',
						content: [{type: 'input_text', text}],
					},
				},
				{type: 'response.create', response: {output_modalities: ['audio']}},
			];
			for (const event of events) ws.send(JSON.stringify(event));
		});

		ws.on('message', raw => {
			let event: {
				type?: string;
				delta?: string;
				error?: {message?: string};
				response?: {status?: string};
			};
			try {
				event = JSON.parse(raw.toString());
			} catch {
				finish(
					new CloudAudioError(
						'Cloud TTS received an unreadable server event',
						'NETWORK_ERROR',
					),
				);
				return;
			}

			if (event.type === 'response.output_audio.delta' && event.delta) {
				chunks.push(Buffer.from(event.delta, 'base64'));
			} else if (event.type === 'error') {
				finish(
					new CloudAudioError(
						`Cloud TTS failed: ${event.error?.message || 'unknown error'}`,
						'HTTP_ERROR',
					),
				);
			} else if (event.type === 'response.done') {
				const status = event.response?.status;
				const pcmBytes = chunks.reduce(
					(total, chunk) => total + chunk.length,
					0,
				);
				if (status === 'completed' && pcmBytes > 0 && pcmBytes % 2 === 0) {
					finish();
				} else {
					finish(
						new CloudAudioError(
							`Cloud TTS response ended (${status || 'unknown status'}) without complete audio`,
							'HTTP_ERROR',
						),
					);
				}
			}
		});

		ws.on('error', err =>
			finish(
				new CloudAudioError(
					`Cloud TTS request failed: ${err.message}`,
					'NETWORK_ERROR',
				),
			),
		);
		ws.on('close', () =>
			finish(
				new CloudAudioError(
					'Cloud TTS connection closed before the response finished',
					'NETWORK_ERROR',
				),
			),
		);
	});

	writeFileSync(outputPath, Buffer.concat([wavHeader(pcm.length), pcm]));
}

/** RIFF header for 16-bit mono PCM at the Realtime output rate. */
function wavHeader(dataLength: number): Buffer {
	const header = Buffer.alloc(44);
	header.write('RIFF', 0);
	header.writeUInt32LE(36 + dataLength, 4);
	header.write('WAVE', 8);
	header.write('fmt ', 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // mono
	header.writeUInt32LE(CLOUD_TTS_SAMPLE_RATE, 24);
	header.writeUInt32LE(CLOUD_TTS_SAMPLE_RATE * 2, 28); // byte rate
	header.writeUInt16LE(2, 32); // block align
	header.writeUInt16LE(16, 34); // bits per sample
	header.write('data', 36);
	header.writeUInt32LE(dataLength, 40);
	return header;
}
