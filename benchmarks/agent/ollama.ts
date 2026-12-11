import {once} from 'node:events';
import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {ReadableStream} from 'node:stream/web';
import type {RunnerOptions} from './args';
import type {RunOptions} from './harness';

const malformedReadId = 'agent-eval-malformed-read';

function malformedReadStream(model: string): string {
	const base = {
		id: malformedReadId,
		object: 'chat.completion.chunk',
		created: 0,
		model,
	};
	const delta = {
		role: 'assistant',
		tool_calls: [
			{
				index: 0,
				id: malformedReadId,
				type: 'function',
				function: {name: 'read_file', arguments: '{"path":"depot.txt"'},
			},
		],
	};
	return (
		[
			{...base, choices: [{index: 0, delta, finish_reason: null}]},
			{...base, choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}]},
		]
			.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`)
			.join('') + 'data: [DONE]\n\n'
	);
}

export async function startOllamaRelay(
	settings: NonNullable<RunnerOptions['ollama']>,
	model: string,
	signal: AbortSignal,
) {
	const endpoint = new URL(settings.url);
	if (
		endpoint.protocol !== 'http:' ||
		!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
		endpoint.username ||
		endpoint.password ||
		endpoint.pathname !== '/' ||
		endpoint.search ||
		endpoint.hash
	) {
		throw new Error('Ollama must be a loopback HTTP endpoint');
	}
	const inspect = async (route: string) => {
		const response = await fetch(new URL(route, endpoint), {
			redirect: 'error',
			signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
		});
		if (!response.ok)
			throw new Error(`Ollama ${route} returned ${response.status}`);
		return response.json();
	};
	const version = (await inspect('/api/version')) as {version: string};
	if (version.version !== settings.version) {
		throw new Error(
			`Expected Ollama ${settings.version}, got ${version.version}`,
		);
	}
	const tags = (await inspect('/api/tags')) as {
		models: {name: string; digest: string}[];
	};
	const installed = tags.models.find(item => item.name === model);
	if (installed?.digest !== settings.modelDigest) {
		throw new Error(
			`Installed model ${model} does not have the requested digest`,
		);
	}

	let verifiedRequests = 0;
	let requestError: Error | undefined;
	let measuredContextLength: number | undefined;
	let parseFailure: 'pending' | 'sent' | 'confirmed' | undefined;
	const server = createServer(async (request, response) => {
		try {
			if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
				response.writeHead(404).end();
				return;
			}
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of request) {
				size += chunk.length;
				if (size > 64 * 1024 * 1024)
					throw new Error('Ollama request exceeded 64 MiB');
				chunks.push(chunk);
			}
			const body = Buffer.concat(chunks).toString('utf8');
			const sent = JSON.parse(body) as Record<string, unknown>;
			if (
				sent.model !== model ||
				sent.seed !== settings.seed ||
				sent.temperature !== settings.temperature
			) {
				throw new Error(
					'Outgoing Ollama request did not match the recorded model, seed and temperature',
				);
			}
			if (parseFailure === 'pending') {
				if (sent.stream !== true)
					throw new Error(
						'The malformed tool-call fixture requires a streaming request',
					);
				parseFailure = 'sent';
				response
					.writeHead(200, {'content-type': 'text/event-stream'})
					.end(malformedReadStream(model));
				return;
			}
			if (parseFailure === 'sent' && Array.isArray(sent.messages)) {
				const sawParseError = sent.messages.some(
					message =>
						message?.role === 'tool' &&
						message.tool_call_id === malformedReadId &&
						typeof message.content === 'string' &&
						message.content.startsWith(
							'Invalid arguments for tool "read_file": not valid JSON: ',
						),
				);
				if (sawParseError) parseFailure = 'confirmed';
			}
			const upstream = await fetch(new URL('/v1/chat/completions', endpoint), {
				method: 'POST',
				headers: {'content-type': 'application/json'},
				body,
				redirect: 'error',
				signal,
			});
			if (!upstream.ok)
				throw new Error(`Ollama completion returned ${upstream.status}`);
			verifiedRequests++;
			response.writeHead(upstream.status, {
				'content-type':
					upstream.headers.get('content-type') ?? 'application/json',
			});
			if (upstream.body)
				await pipeline(
					Readable.fromWeb(upstream.body as ReadableStream),
					response,
				);
			else response.end();
		} catch (error) {
			requestError ??=
				error instanceof Error ? error : new Error(String(error));
			if (!response.headersSent)
				response.writeHead(502).end(requestError.message);
			else response.destroy();
		}
	});
	server.listen(0, '127.0.0.1');
	try {
		await once(server, 'listening', {signal});
	} catch (error) {
		server.close();
		throw error;
	}
	const address = server.address();
	if (!address || typeof address === 'string')
		throw new Error('Cannot determine the evaluation relay port');
	const provider: NonNullable<RunOptions['isolatedProvider']> = {
		name: 'ollama',
		models: [model],
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		extraBody: {temperature: settings.temperature, seed: settings.seed},
	};
	return {
		provider,
		beginRun(injectMalformedToolCall = false) {
			parseFailure = injectMalformedToolCall ? 'pending' : undefined;
			return verifiedRequests;
		},
		async verifyRun(previousCount: number) {
			if (requestError) throw requestError;
			if (previousCount === verifiedRequests)
				throw new Error('No verified model requests during the run');
			const running = (await inspect('/api/ps')) as {
				models: {name: string; digest: string; context_length: number}[];
			};
			const contextLength = running.models.find(
				active =>
					active.name === model && active.digest === settings.modelDigest,
			)?.context_length;
			if (
				contextLength === undefined ||
				!Number.isSafeInteger(contextLength) ||
				contextLength < 1
			)
				throw new Error(
					`Unable to verify the active Ollama context length for ${model}`,
				);
			if (
				measuredContextLength !== undefined &&
				measuredContextLength !== contextLength
			)
				throw new Error(
					`Ollama context length changed from ${measuredContextLength} to ${contextLength}`,
				);
			measuredContextLength = contextLength;
			return {contextLength, sawParseError: parseFailure === 'confirmed'};
		},
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close(error => (error ? reject(error) : resolve()));
			});
		},
	};
}
