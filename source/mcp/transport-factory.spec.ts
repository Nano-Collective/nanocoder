import test from 'ava';
import {WebSocketServer} from 'ws';
import type {MCPServer, MCPTransportType} from '../types/mcp';
import {TransportFactory} from './transport-factory';

console.log(`\ntransport-factory.spec.ts`);

// ============================================================================
// Tests for TransportFactory
// ============================================================================

test('TransportFactory.createTransport: creates stdio transport', t => {
	const server: MCPServer = {
		name: 'test-stdio',
		transport: 'stdio',
		command: 'node',
		args: ['server.js'],
		env: {NODE_ENV: 'test'},
	};

	const transport = TransportFactory.createTransport(server);

	t.truthy(transport);
});

test('TransportFactory.createTransport: creates websocket transport', t => {
	const server: MCPServer = {
		name: 'test-websocket',
		transport: 'websocket',
		url: 'ws://localhost:3000/mcp',
	};

	const transport = TransportFactory.createTransport(server);

	t.truthy(transport);
});

test('TransportFactory.createTransport: creates http transport', t => {
	const server: MCPServer = {
		name: 'test-http',
		transport: 'http',
		url: 'https://example.com/mcp',
	};

	const transport = TransportFactory.createTransport(server);

	t.truthy(transport);
});

test('TransportFactory.createTransport: http transport accepts an OAuth provider', t => {
	const server: MCPServer = {
		name: 'test-http-oauth',
		transport: 'http',
		url: 'https://example.com/mcp',
		headers: {'X-Custom': 'yes'},
	};
	const authProvider = {
		redirectUrl: undefined,
		clientMetadata: {redirect_uris: []},
		clientInformation: () => undefined,
		tokens: () => undefined,
		saveTokens: () => {},
		redirectToAuthorization: () => {},
		saveCodeVerifier: () => {},
		codeVerifier: () => 'v',
	};

	const transport = TransportFactory.createTransport(server, {authProvider});

	t.truthy(transport);
	// Non-http transports ignore the option rather than failing.
	t.truthy(
		TransportFactory.createTransport(
			{name: 'ws', transport: 'websocket', url: 'ws://localhost:3000/mcp'},
			{authProvider},
		),
	);
});

test('TransportFactory.getTransportTips: http tips mention /mcp login', t => {
	t.true(
		TransportFactory.getTransportTips('http').some(tip =>
			tip.includes('/mcp login'),
		),
	);
});

test('TransportFactory.createTransport: throws error for unsupported transport', t => {
	const server = {
		name: 'test-unsupported',
		transport: 'unsupported' as MCPTransportType,
	};

	t.throws(
		() => {
			TransportFactory.createTransport(server);
		},
		{
			message: /Unsupported transport type: unsupported/,
		},
	);
});

test('TransportFactory.createTransport: throws error for stdio missing command', t => {
	const server: MCPServer = {
		name: 'test-stdio-no-command',
		transport: 'stdio',
	};

	t.throws(
		() => {
			TransportFactory.createTransport(server);
		},
		{
			message: /missing command for stdio transport/,
		},
	);
});

test('TransportFactory.createTransport: throws error for websocket missing URL', t => {
	const server: MCPServer = {
		name: 'test-websocket-no-url',
		transport: 'websocket',
	};

	t.throws(
		() => {
			TransportFactory.createTransport(server);
		},
		{
			message: /missing URL for websocket transport/,
		},
	);
});

test('TransportFactory.createTransport: throws error for http missing URL', t => {
	const server: MCPServer = {
		name: 'test-http-no-url',
		transport: 'http',
	};

	t.throws(
		() => {
			TransportFactory.createTransport(server);
		},
		{
			message: /missing URL for http transport/,
		},
	);
});

test('TransportFactory.createTransport: throws error for invalid websocket URL', t => {
	const server: MCPServer = {
		name: 'test-websocket-invalid-url',
		transport: 'websocket',
		url: 'http://example.com/mcp', // Should be ws:// or wss://
	};

	t.throws(
		() => {
			TransportFactory.createTransport(server);
		},
		{
			message: /Invalid WebSocket URL protocol/,
		},
	);
});

test('TransportFactory.createTransport: throws error for invalid http URL', t => {
	const server: MCPServer = {
		name: 'test-http-invalid-url',
		transport: 'http',
		url: 'ws://example.com/mcp', // Should be http:// or https://
	};

	t.throws(
		() => {
			TransportFactory.createTransport(server);
		},
		{
			message: /Invalid HTTP URL protocol/,
		},
	);
});

// ============================================================================
// Tests for TransportFactory.validateServerConfig
// ============================================================================

test('TransportFactory.validateServerConfig: validates stdio config', t => {
	const server: MCPServer = {
		name: 'test-stdio',
		transport: 'stdio',
		command: 'node',
		args: ['server.js'],
	};

	const result = TransportFactory.validateServerConfig(server);

	t.true(result.valid);
	t.is(result.errors.length, 0);
});

test('TransportFactory.validateServerConfig: validates websocket config', t => {
	const server: MCPServer = {
		name: 'test-websocket',
		transport: 'websocket',
		url: 'wss://example.com/mcp',
	};

	const result = TransportFactory.validateServerConfig(server);

	t.true(result.valid);
	t.is(result.errors.length, 0);
});

test('TransportFactory.validateServerConfig: validates http config', t => {
	const server: MCPServer = {
		name: 'test-http',
		transport: 'http',
		url: 'https://example.com/mcp',
	};

	const result = TransportFactory.validateServerConfig(server);

	t.true(result.valid);
	t.is(result.errors.length, 0);
});

test('TransportFactory.validateServerConfig: rejects an invalid health interval', t => {
	const result = TransportFactory.validateServerConfig({
		name: 'invalid-health',
		transport: 'http',
		url: 'http://localhost:3000/mcp',
		healthCheckInterval: -1,
	});

	t.false(result.valid);
	t.true(result.errors.some(error => error.includes('healthCheckInterval')));
});

test('TransportFactory.validateServerConfig: checks the tool-call timeout settings', t => {
	const server = {name: 'tools', transport: 'http' as const, url: 'http://localhost:3000/mcp'};

	t.true(TransportFactory.validateServerConfig({...server, toolTimeout: 0}).valid);
	t.true(
		TransportFactory.validateServerConfig({
			...server,
			toolTimeout: 300_000,
			resetTimeoutOnProgress: false,
		}).valid,
	);

	const negative = TransportFactory.validateServerConfig({...server, toolTimeout: -1});
	t.false(negative.valid);
	t.true(negative.errors.some(error => error.includes('toolTimeout')));

	const notBoolean = TransportFactory.validateServerConfig({
		...server,
		resetTimeoutOnProgress: 'yes' as unknown as boolean,
	});
	t.false(notBoolean.valid);
	t.true(notBoolean.errors.some(error => error.includes('resetTimeoutOnProgress')));
});

test('TransportFactory.validateServerConfig: detects invalid stdio config', t => {
	const server: MCPServer = {
		name: 'test-stdio-invalid',
		transport: 'stdio',
		// Missing command
	};

	const result = TransportFactory.validateServerConfig(server);

	t.false(result.valid);
	t.true(
		result.errors.some((error: string) =>
			error.includes('stdio transport requires a command'),
		),
	);
});

test('TransportFactory.validateServerConfig: detects invalid websocket config', t => {
	const server: MCPServer = {
		name: 'test-websocket-invalid',
		transport: 'websocket',
		url: 'http://example.com/mcp', // Invalid protocol
	};

	const result = TransportFactory.validateServerConfig(server);

	t.false(result.valid);
	t.true(
		result.errors.some((error: string) =>
			error.includes('websocket URL must use ws:// or wss:// protocol'),
		),
	);
});

test('TransportFactory.validateServerConfig: detects invalid http config', t => {
	const server: MCPServer = {
		name: 'test-http-invalid',
		transport: 'http',
		url: 'ws://example.com/mcp', // Invalid protocol
	};

	const result = TransportFactory.validateServerConfig(server);

	t.false(result.valid);
	t.true(
		result.errors.some((error: string) =>
			error.includes('http URL must use http:// or https:// protocol'),
		),
	);
});

// ============================================================================
// Tests for TransportFactory.getTransportTips
// ============================================================================

test('TransportFactory.getTransportTips: returns stdio tips', t => {
	const tips = TransportFactory.getTransportTips('stdio');

	t.true(tips.length > 0);
	t.true(tips.some((tip: string) => tip.includes('Stdio transport')));
});

test('TransportFactory.getTransportTips: returns websocket tips', t => {
	const tips = TransportFactory.getTransportTips('websocket');

	t.true(tips.length > 0);
	t.true(tips.some((tip: string) => tip.includes('WebSocket')));
});

test('TransportFactory.getTransportTips: returns http tips', t => {
	const tips = TransportFactory.getTransportTips('http');

	t.true(tips.length > 0);
	t.true(tips.some((tip: string) => tip.includes('HTTP')));
});

test('TransportFactory.getTransportTips: handles unknown transport', t => {
	const tips = TransportFactory.getTransportTips('unknown' as MCPTransportType);

	t.is(tips.length, 1);
	t.is(tips[0], 'Unknown transport type');
});

// ============================================================================
// Tests for Header Support
// ============================================================================

test('TransportFactory.createTransport: creates http transport with headers', t => {
	const server: MCPServer = {
		name: 'test-http-with-headers',
		transport: 'http',
		url: 'https://example.com/mcp',
		headers: {
			Authorization: 'Bearer token123',
		},
	};

	const transport = TransportFactory.createTransport(server);

	t.truthy(transport);
});

test('TransportFactory.createTransport: sends configured headers over websocket transport', async t => {
	const wss = new WebSocketServer({port: 0});
	t.teardown(() => new Promise<void>(resolve => wss.close(() => resolve())));
	await new Promise<void>(resolve => wss.once('listening', () => resolve()));

	const address = wss.address();
	if (!address || typeof address === 'string') {
		t.fail('Expected numeric WebSocket server port');
		return;
	}

	const receivedHeaders: Array<Record<string, string | string[] | undefined>> =
		[];
	const receivedMessages: unknown[] = [];

	wss.on('connection', (socket, req) => {
		receivedHeaders.push(req.headers);
		socket.on('message', raw => {
			const parsed = JSON.parse(raw.toString()) as {id?: number};
			receivedMessages.push(parsed);
			socket.send(
				JSON.stringify({
					jsonrpc: '2.0',
					id: parsed.id ?? 1,
					result: {ok: true},
				}),
			);
		});
	});

	const transport = TransportFactory.createTransport({
		name: 'test-ws-with-headers',
		transport: 'websocket',
		url: `ws://127.0.0.1:${address.port}/mcp`,
		headers: {
			Authorization: 'Bearer secret-token',
			'X-Custom-Header': 'custom-value',
		},
	});

	const replies: unknown[] = [];
	transport.onmessage = msg => {
		replies.push(msg);
	};

	await transport.start();
	await transport.send({
		jsonrpc: '2.0',
		id: 1,
		method: 'ping',
	});

	await new Promise<void>(resolve => setTimeout(resolve, 30));
	await transport.close();

	t.is(receivedHeaders.length, 1);
	t.is(receivedHeaders[0]?.authorization, 'Bearer secret-token');
	t.is(receivedHeaders[0]?.['x-custom-header'], 'custom-value');
	t.is(receivedHeaders[0]?.['sec-websocket-protocol'], 'mcp');
	t.is(receivedMessages.length, 1);
	t.is(replies.length, 1);
});

test('TransportFactory.createTransport: websocket transport with headers handles error states', async t => {
	const wss = new WebSocketServer({port: 0});
	await new Promise<void>(resolve => wss.once('listening', () => resolve()));

	const address = wss.address();
	if (!address || typeof address === 'string') {
		t.fail('Expected numeric WebSocket server port');
		return;
	}

	wss.on('connection', socket => {
		socket.send('not-valid-json');
	});

	const transport = TransportFactory.createTransport({
		name: 'test-ws-errors',
		transport: 'websocket',
		url: `ws://127.0.0.1:${address.port}/mcp`,
		headers: {Authorization: 'Bearer token'},
	});

	// Sending before start() must reject
	await t.throwsAsync(
		async () => {
			await transport.send({jsonrpc: '2.0', id: 1, method: 'ping'});
		},
		{message: /Not connected/},
	);

	const errors: Error[] = [];
	transport.onerror = err => {
		errors.push(err);
	};

	await transport.start();

	// Starting twice must reject
	await t.throwsAsync(
		async () => {
			await transport.start();
		},
		{message: /^HeadersWebSocketClientTransport already started!/},
	);

	await new Promise<void>(resolve => setTimeout(resolve, 30));
	t.true(errors.length >= 1);

	await transport.close();
	await new Promise<void>(resolve => wss.close(() => resolve()));

	// Connecting to a closed port must reject start()
	const unreachable = TransportFactory.createTransport({
		name: 'test-ws-closed',
		transport: 'websocket',
		url: `ws://127.0.0.1:${address.port}/mcp`,
		headers: {Authorization: 'Bearer token'},
	});
	await t.throwsAsync(async () => {
		await unreachable.start();
	});
});

test('TransportFactory.validateServerConfig: validates http config with headers', t => {
	const server: MCPServer = {
		name: 'test-http-with-headers-validation',
		transport: 'http',
		url: 'https://example.com/mcp',
		headers: {
			'Custom-Header': 'value',
		},
	};

	const result = TransportFactory.validateServerConfig(server);

	t.true(result.valid);
	t.is(result.errors.length, 0);
});

// ============================================================================
// Tests for Command Existence Validation (Issue #148 Fix)
// ============================================================================

test('TransportFactory.validateServerConfig: detects missing command', t => {
	const server: MCPServer = {
		name: 'test-stdio-missing-command',
		transport: 'stdio',
		command: 'this-command-definitely-does-not-exist-xyz123',
	};

	const result = TransportFactory.validateServerConfig(server);

	t.false(result.valid);
	t.true(
		result.errors.some((error: string) =>
			error.includes("Command 'this-command-definitely-does-not-exist-xyz123' not found"),
		),
	);
});

test('TransportFactory.validateServerConfig: returns uvx-specific installation hint', t => {
	const server: MCPServer = {
		name: 'test-stdio-uvx-hint',
		transport: 'stdio',
		command: 'uvx',
	};

	const result = TransportFactory.validateServerConfig(server);

	// Note: uvx may or may not be installed in different test environments
	// If uvx is installed and valid, the test passes
	// If uvx is not installed, check for uvx-specific installation instructions
	if (result.valid) {
		t.pass('uvx is installed in this environment');
	} else {
		t.true(result.errors.length > 0);
		t.true(result.errors.some((error: string) => error.includes("'uv' Python package manager")));
		t.true(result.errors.some((error: string) => error.includes('astral.sh/uv/install.sh')));
	}
});

test('TransportFactory.validateServerConfig: validates existing command (node)', t => {
	// node should exist since we're running tests with it
	const server: MCPServer = {
		name: 'test-stdio-node-exists',
		transport: 'stdio',
		command: 'node',
		args: ['--version'],
	};

	const result = TransportFactory.validateServerConfig(server);

	t.true(result.valid);
	t.is(result.errors.length, 0);
});

// ============================================================================
// Tests for stdio environment isolation (Issue #2329)
// ============================================================================

test('TransportFactory.createTransport: stdio server with env does not inherit the parent environment', t => {
	process.env.NC_VERIFY_SECRET_KEY = 'parent-secret-value';
	try {
		const transport = TransportFactory.createTransport({
			name: 'test-stdio-env-leak',
			transport: 'stdio',
			command: 'node',
			env: {FOO: 'bar'},
		});
		const env = (
			transport as unknown as {_serverParams: {env?: Record<string, string>}}
		)._serverParams.env;

		t.truthy(env);
		t.is(env?.FOO, 'bar');
		t.false('NC_VERIFY_SECRET_KEY' in (env ?? {}));
	} finally {
		delete process.env.NC_VERIFY_SECRET_KEY;
	}
});

test('TransportFactory.createTransport: stdio server with env still gets the safe default environment', t => {
	const transport = TransportFactory.createTransport({
		name: 'test-stdio-env-defaults',
		transport: 'stdio',
		command: 'node',
		env: {FOO: 'bar'},
	});
	const env = (
		transport as unknown as {_serverParams: {env?: Record<string, string>}}
	)._serverParams.env;

	// PATH is part of the MCP SDK's safe default environment.
	if (process.env.PATH !== undefined) {
		t.is(env?.PATH, process.env.PATH);
	}
});

test('TransportFactory.createTransport: stdio server with env passes proxy and CA variables through by default', t => {
	const passthrough = {
		HTTP_PROXY: 'http://proxy.example:8080',
		HTTPS_PROXY: 'http://proxy.example:8080',
		NO_PROXY: 'localhost,example.com',
		http_proxy: 'http://proxy.example:8080',
		https_proxy: 'http://proxy.example:8080',
		no_proxy: 'localhost',
		NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
		SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
	};
	const previous = new Map<string, string | undefined>();
	try {
		for (const [name, value] of Object.entries(passthrough)) {
			previous.set(name, process.env[name]);
			process.env[name] = value;
		}
		const transport = TransportFactory.createTransport({
			name: 'test-stdio-env-passthrough',
			transport: 'stdio',
			command: 'node',
			env: {FOO: 'bar'},
		});
		const env = (
			transport as unknown as {_serverParams: {env?: Record<string, string>}}
		)._serverParams.env;

		t.truthy(env);
		for (const [name, value] of Object.entries(passthrough)) {
			t.is(env?.[name], value);
		}
	} finally {
		for (const [name, value] of previous) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	}
});

test('TransportFactory.createTransport: a stdio server without env gets proxy variables too', t => {
	const previous = process.env.HTTPS_PROXY;
	try {
		process.env.HTTPS_PROXY = 'http://proxy.example:8080';
		process.env.NC_VERIFY_SECRET_KEY = 'secret';
		const transport = TransportFactory.createTransport({
			name: 'test-stdio-no-env',
			transport: 'stdio',
			command: 'node',
		});
		const env = (
			transport as unknown as {_serverParams: {env?: Record<string, string>}}
		)._serverParams.env;
		t.is(env?.HTTPS_PROXY, 'http://proxy.example:8080');
		t.is(env?.PATH, process.env.PATH);
		t.false('NC_VERIFY_SECRET_KEY' in (env ?? {}));
	} finally {
		delete process.env.NC_VERIFY_SECRET_KEY;
		if (previous === undefined) delete process.env.HTTPS_PROXY;
		else process.env.HTTPS_PROXY = previous;
	}
});

test('TransportFactory.createTransport: explicit server env wins over passed-through proxy variables', t => {
	const previous = process.env.HTTPS_PROXY;
	try {
		process.env.HTTPS_PROXY = 'http://proxy.example:8080';
		const transport = TransportFactory.createTransport({
			name: 'test-stdio-env-passthrough-override',
			transport: 'stdio',
			command: 'node',
			env: {HTTPS_PROXY: 'http://custom-proxy:3128'},
		});
		const env = (
			transport as unknown as {_serverParams: {env?: Record<string, string>}}
		)._serverParams.env;

		t.is(env?.HTTPS_PROXY, 'http://custom-proxy:3128');
	} finally {
		if (previous === undefined) {
			delete process.env.HTTPS_PROXY;
		} else {
			process.env.HTTPS_PROXY = previous;
		}
	}
});

