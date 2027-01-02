import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'ava';
import { WebSocket, WebSocketServer } from 'ws';
import {
	CloudAudioError,
	CloudAudioUnsupportedError,
	supportsCloudAudio,
	synthesizeCloudSpeech,
	transcribeCloudAudio,
} from './cloud-audio.js';
import type { AIProviderConfig } from '@/types/config';

test('supportsCloudAudio only detects verified OpenAI providers and fails closed for generic openai-compatible', t => {
	const openaiConfig: AIProviderConfig = {
		name: 'openai',
		sdkProvider: 'openai',
		models: ['gpt-4o'],
		config: { apiKey: 'sk-test' },
	};
	t.deepEqual(supportsCloudAudio(openaiConfig), { stt: true, tts: true });

	const openaiWithBaseUrlConfig: AIProviderConfig = {
		name: 'openai',
		sdkProvider: 'openai',
		models: ['gpt-4o'],
		config: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-test' },
	};
	t.deepEqual(supportsCloudAudio(openaiWithBaseUrlConfig), { stt: true, tts: true });

	// Generic openai-compatible providers without confirmed /v1/audio endpoints must fail closed
	const ollamaConfig: AIProviderConfig = {
		name: 'ollama',
		sdkProvider: 'openai-compatible',
		models: ['llama3'],
		config: { baseURL: 'http://localhost:11434/v1' },
	};
	t.deepEqual(supportsCloudAudio(ollamaConfig), { stt: false, tts: false });

	const openrouterConfig: AIProviderConfig = {
		name: 'openrouter',
		sdkProvider: 'openai-compatible',
		models: ['meta-llama/llama-3-70b-instruct'],
		config: { baseURL: 'https://openrouter.ai/api/v1', apiKey: 'sk-or' },
	};
	t.deepEqual(supportsCloudAudio(openrouterConfig), { stt: false, tts: false });

	const deceptiveHostConfig: AIProviderConfig = {
		name: 'openai',
		sdkProvider: 'openai',
		models: ['gpt-4o'],
		config: { baseURL: 'https://evil.example/api.openai.com/v1', apiKey: 'sk-test' },
	};
	t.deepEqual(supportsCloudAudio(deceptiveHostConfig), { stt: false, tts: false });

	const insecureOpenAIConfig: AIProviderConfig = {
		name: 'openai',
		sdkProvider: 'openai',
		models: ['gpt-4o'],
		config: { baseURL: 'http://api.openai.com/v1', apiKey: 'sk-test' },
	};
	t.deepEqual(supportsCloudAudio(insecureOpenAIConfig), { stt: false, tts: false });

	const anthropicConfig: AIProviderConfig = {
		name: 'anthropic',
		sdkProvider: 'anthropic',
		models: ['claude-3-5-sonnet-20241022'],
		config: { apiKey: 'sk-ant' },
	};
	t.deepEqual(supportsCloudAudio(anthropicConfig), { stt: false, tts: false });

	t.deepEqual(supportsCloudAudio(null), { stt: false, tts: false });
});

test('transcribeCloudAudio throws CloudAudioUnsupportedError for non-cloud providers', async t => {
	const anthropicConfig: AIProviderConfig = {
		name: 'anthropic',
		sdkProvider: 'anthropic',
		models: ['claude-3'],
		config: { apiKey: 'sk-ant' },
	};

	await t.throwsAsync(
		async () => {
			await transcribeCloudAudio('/tmp/fake.wav', {
				providerConfig: anthropicConfig,
			});
		},
		{ instanceOf: CloudAudioUnsupportedError },
	);
});

test('transcribeCloudAudio reports missing credentials before reading the file', async t => {
	const openaiConfig: AIProviderConfig = {
		name: 'openai',
		sdkProvider: 'openai',
		models: ['gpt-4o'],
		config: {},
	};

	const err = await t.throwsAsync(
		transcribeCloudAudio('/tmp/missing.wav', {providerConfig: openaiConfig}),
		{instanceOf: CloudAudioError},
	);
	t.is((err as CloudAudioError).code, 'MISSING_API_KEY');
});

test('transcribeCloudAudio successfully posts to transcription endpoint and parses text', async t => {
	const tmpAudio = join(tmpdir(), `test-audio-${Date.now()}.wav`);
	writeFileSync(tmpAudio, Buffer.from('RIFF mock wav data'));

	const openaiConfig: AIProviderConfig = {
		name: 'openai',
		sdkProvider: 'openai',
		models: ['gpt-4o'],
		config: { apiKey: 'sk-test-key', baseURL: 'https://api.openai.com/v1' },
	};

	let capturedUrl = '';
	let capturedAuth = '';
	let capturedModel: FormDataEntryValue | null = null;

	const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		capturedUrl = String(url);
		capturedAuth = String(
			(init?.headers as Record<string, string>)?.Authorization,
		);
		capturedModel = (init?.body as FormData).get('model');
		return new Response(JSON.stringify({ text: 'transcribed speech from cloud' }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	}) as typeof fetch;

	try {
		const text = await transcribeCloudAudio(tmpAudio, {
			providerConfig: openaiConfig,
			fetchFn: mockFetch,
		});

		t.is(text, 'transcribed speech from cloud');
		t.is(capturedUrl, 'https://api.openai.com/v1/audio/transcriptions');
		t.is(capturedAuth, 'Bearer sk-test-key');
		// whisper-1 shuts down on 2027-02-26
		t.is(capturedModel, 'gpt-transcribe');
	} finally {
		if (existsSync(tmpAudio)) unlinkSync(tmpAudio);
	}
});

test('transcribeCloudAudio throws ABORTED error when AbortSignal triggers', async t => {
	const tmpAudio = join(tmpdir(), `test-audio-abort-${Date.now()}.wav`);
	writeFileSync(tmpAudio, Buffer.from('RIFF mock wav data'));

	const openaiConfig: AIProviderConfig = {
		name: 'openai',
		sdkProvider: 'openai',
		models: ['gpt-4o'],
		config: { apiKey: 'sk-test-key' },
	};

	const abortController = new AbortController();
	const mockSlowFetch = (async () => {
		abortController.abort();
		const err = new Error('The operation was aborted');
		err.name = 'AbortError';
		throw err;
	}) as typeof fetch;

	try {
		const err = await t.throwsAsync(
			async () => {
				await transcribeCloudAudio(tmpAudio, {
					providerConfig: openaiConfig,
					fetchFn: mockSlowFetch,
					signal: abortController.signal,
				});
			},
			{ instanceOf: CloudAudioError },
		);
		t.is((err as CloudAudioError).code, 'ABORTED');
	} finally {
		if (existsSync(tmpAudio)) unlinkSync(tmpAudio);
	}
});

test('transcribeCloudAudio reports HTTP failures', async t => {
	const tmpAudio = join(tmpdir(), `test-audio-http-${Date.now()}.wav`);
	writeFileSync(tmpAudio, Buffer.from('RIFF mock wav data'));
	const openaiConfig: AIProviderConfig = {
		name: 'openai',
		sdkProvider: 'openai',
		models: ['gpt-4o'],
		config: {apiKey: 'sk-test-key'},
	};

	try {
		const err = await t.throwsAsync(
			transcribeCloudAudio(tmpAudio, {
				providerConfig: openaiConfig,
				fetchFn: (async () => new Response('bad request', {status: 400})) as typeof fetch,
			}),
			{instanceOf: CloudAudioError},
		);
		t.is((err as CloudAudioError).code, 'HTTP_ERROR');
	} finally {
		if (existsSync(tmpAudio)) unlinkSync(tmpAudio);
	}
});

const ttsConfig: AIProviderConfig = {
	name: 'openai',
	sdkProvider: 'openai',
	models: ['gpt-4o'],
	config: { apiKey: 'sk-test-key', baseURL: 'https://api.openai.com/v1' },
};

type ServerEvent = Record<string, unknown>;

/**
 * Runs synthesizeCloudSpeech against a local Realtime stand-in. `reply` gets
 * each client event and returns the server events to send back.
 */
async function withRealtimeServer(
	reply: (clientEvent: {type: string}) => ServerEvent[] | 'close',
	run: (
		createWebSocket: (url: string, options: object) => WebSocket,
	) => Promise<void>,
) {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
	await new Promise(resolve => server.once('listening', resolve));
	const seen = {
		url: '',
		auth: '',
		clientEvents: [] as Array<Record<string, any>>,
	};
	server.on('connection', (socket, request) => {
		seen.auth = String(request.headers.authorization);
		socket.on('message', raw => {
			const event = JSON.parse(raw.toString());
			seen.clientEvents.push(event);
			const out = reply(event);
			if (out === 'close') socket.close();
			else for (const e of out) socket.send(JSON.stringify(e));
		});
	});
	const { port } = server.address() as AddressInfo;
	try {
		await run((url, options) => {
			seen.url = url;
			return new WebSocket(`ws://127.0.0.1:${port}`, options);
		});
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
	return seen;
}

test('synthesizeCloudSpeech streams Realtime audio into a playable WAV file', async t => {
	const tmpOut = join(tmpdir(), `test-tts-out-${Date.now()}.wav`);
	const pcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);

	try {
		const seen = await withRealtimeServer(
			event =>
				event.type === 'response.create'
					? [
							{ type: 'response.output_audio.delta', delta: pcm.subarray(0, 4).toString('base64') },
							{ type: 'response.output_audio.delta', delta: pcm.subarray(4).toString('base64') },
							{ type: 'response.done', response: { status: 'completed' } },
						]
					: [],
			createWebSocket =>
				synthesizeCloudSpeech('hello world', tmpOut, {
					providerConfig: ttsConfig,
					voice: 'echo',
					createWebSocket,
				}),
		);

		// tts-1 shuts down on 2027-01-06; its replacement only runs on the Realtime API
		t.is(seen.url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
		t.is(seen.auth, 'Bearer sk-test-key');
		t.deepEqual(
			seen.clientEvents.map(e => e.type),
			['session.update', 'conversation.item.create', 'response.create'],
		);
		const session = seen.clientEvents[0]!.session;
		t.deepEqual(session.output_modalities, ['audio']);
		t.is(session.audio.output.voice, 'echo');
		t.deepEqual(session.audio.output.format, { type: 'audio/pcm', rate: 24000 });
		t.is(seen.clientEvents[1]!.item.content[0].text, 'hello world');

		const wav = readFileSync(tmpOut);
		t.is(wav.toString('ascii', 0, 4), 'RIFF');
		t.is(wav.toString('ascii', 8, 12), 'WAVE');
		t.is(wav.readUInt32LE(24), 24000);
		t.is(wav.readUInt32LE(40), pcm.length);
		t.deepEqual(wav.subarray(44), pcm);
	} finally {
		if (existsSync(tmpOut)) unlinkSync(tmpOut);
	}
});

for (const voice of ['fable', 'nova', 'onyx']) {
	test(`synthesizeCloudSpeech falls back to alloy for the ${voice} voice`, async t => {
		const tmpOut = join(tmpdir(), `test-tts-${voice}-${Date.now()}.wav`);
		try {
			const seen = await withRealtimeServer(
				event =>
					event.type === 'response.create'
						? [
								{ type: 'response.output_audio.delta', delta: Buffer.from([1, 2]).toString('base64') },
								{ type: 'response.done', response: { status: 'completed' } },
							]
						: [],
				createWebSocket =>
					synthesizeCloudSpeech('hello world', tmpOut, {
						providerConfig: ttsConfig,
						voice,
						createWebSocket,
					}),
			);
			t.is(seen.clientEvents[0]!.session.audio.output.voice, 'alloy');
		} finally {
			if (existsSync(tmpOut)) unlinkSync(tmpOut);
		}
	});
}

for (const [label, delta] of [
	['empty', '===='],
	['incomplete', Buffer.from([1, 2, 3]).toString('base64')],
] as const) {
	test(`synthesizeCloudSpeech rejects ${label} PCM audio`, async t => {
		const tmpOut = join(tmpdir(), `test-tts-${label}-${Date.now()}.wav`);
		try {
			await withRealtimeServer(
				event =>
					event.type === 'response.create'
						? [
								{ type: 'response.output_audio.delta', delta },
								{ type: 'response.done', response: { status: 'completed' } },
							]
						: [],
				async createWebSocket => {
					const err = await t.throwsAsync(
						synthesizeCloudSpeech('hello world', tmpOut, {
							providerConfig: ttsConfig,
							createWebSocket,
						}),
						{ instanceOf: CloudAudioError },
					);
					t.is((err as CloudAudioError | undefined)?.code, 'HTTP_ERROR');
				},
			);
			t.false(existsSync(tmpOut));
		} finally {
			if (existsSync(tmpOut)) unlinkSync(tmpOut);
		}
	});
}

test('synthesizeCloudSpeech reports Realtime error events', async t => {
	const tmpOut = join(tmpdir(), `test-tts-err-${Date.now()}.wav`);
	await withRealtimeServer(
		event =>
			event.type === 'session.update'
				? [{ type: 'error', error: { message: 'Incorrect API key provided' } }]
				: [],
		async createWebSocket => {
			const err = await t.throwsAsync(
				synthesizeCloudSpeech('hello world', tmpOut, {
					providerConfig: ttsConfig,
					createWebSocket,
				}),
				{ instanceOf: CloudAudioError },
			);
			t.is((err as CloudAudioError).code, 'HTTP_ERROR');
			t.regex(err!.message, /Incorrect API key provided/);
		},
	);
	t.false(existsSync(tmpOut));
});

test('synthesizeCloudSpeech fails when the response ends without completed audio', async t => {
	await withRealtimeServer(
		event =>
			event.type === 'response.create'
				? [{ type: 'response.done', response: { status: 'failed' } }]
				: [],
		async createWebSocket => {
			const err = await t.throwsAsync(
				synthesizeCloudSpeech('hello world', join(tmpdir(), 'unused.wav'), {
					providerConfig: ttsConfig,
					createWebSocket,
				}),
				{ instanceOf: CloudAudioError },
			);
			t.regex(err!.message, /failed/);
		},
	);
});

test('synthesizeCloudSpeech reports a connection dropped mid-response', async t => {
	await withRealtimeServer(
		event => (event.type === 'response.create' ? 'close' : []),
		async createWebSocket => {
			const err = await t.throwsAsync(
				synthesizeCloudSpeech('hello world', join(tmpdir(), 'unused.wav'), {
					providerConfig: ttsConfig,
					createWebSocket,
				}),
				{ instanceOf: CloudAudioError },
			);
			t.is((err as CloudAudioError).code, 'NETWORK_ERROR');
		},
	);
});

test('synthesizeCloudSpeech reports request failures', async t => {
	const err = await t.throwsAsync(
		synthesizeCloudSpeech('hello world', join(tmpdir(), 'unused.wav'), {
			providerConfig: ttsConfig,
			// nothing listens on port 1
			createWebSocket: (_url, options) => new WebSocket('ws://127.0.0.1:1', options),
		}),
		{ instanceOf: CloudAudioError },
	);
	t.is((err as CloudAudioError).code, 'NETWORK_ERROR');
});

test('synthesizeCloudSpeech stops when the AbortSignal fires mid-response', async t => {
	const abortController = new AbortController();
	await withRealtimeServer(
		event => {
			if (event.type === 'response.create') abortController.abort();
			return [];
		},
		async createWebSocket => {
			const err = await t.throwsAsync(
				synthesizeCloudSpeech('hello world', join(tmpdir(), 'unused.wav'), {
					providerConfig: ttsConfig,
					signal: abortController.signal,
					createWebSocket,
				}),
				{ instanceOf: CloudAudioError },
			);
			t.is((err as CloudAudioError).code, 'ABORTED');
		},
	);
});

test('synthesizeCloudSpeech times out when the server never answers', async t => {
	await withRealtimeServer(
		() => [],
		async createWebSocket => {
			const err = await t.throwsAsync(
				synthesizeCloudSpeech('hello world', join(tmpdir(), 'unused.wav'), {
					providerConfig: ttsConfig,
					timeoutMs: 200,
					createWebSocket,
				}),
				{ instanceOf: CloudAudioError },
			);
			t.regex(err!.message, /timed out/);
		},
	);
});
