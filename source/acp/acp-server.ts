import {AgentSideConnection, ndJsonStream} from '@agentclientprotocol/sdk';
import {AcpAgent} from '@/acp/acp-agent';
import type {AcpInitContext} from '@/acp/acp-types';
import {bootstrapProjectDotenv} from '@/config/project-dotenv';
import {directoryTrustRefusal} from '@/config/trust/directory-trust';
import {initializePlain, MissingProviderError} from '@/plain/initialize';
import {SESSION_END_HOOK_HANDLER} from '@/services/lifecycle-hooks';
import type {DevelopmentMode} from '@/types/index';
import {getLogger} from '@/utils/logging';
import {getShutdownManager} from '@/utils/shutdown';

const logger = getLogger();

/**
 * Exit code when startup is refused because the folder is not trusted, so a
 * client can show a trust prompt without matching the message. Other startup
 * failures exit 1.
 */
const ACP_TRUST_REFUSED_EXIT_CODE = 3;

export interface RunAcpServerOptions {
	cliProvider?: string;
	cliModel?: string;
	appVersion?: string;
	/** Trust the working directory for this run only (`--trust-directory`). */
	trustDirectory?: boolean;
	/** Starting mode of every session (`--mode`). */
	mode?: DevelopmentMode;
	/**
	 * In an untrusted folder, keep serving instead of exiting with code 3
	 * (`--wait-for-trust`). Nothing from the folder is loaded, including its
	 * `.env`, until it is trusted; sessions are refused with the trust-required
	 * error until then.
	 */
	waitForTrust?: boolean;
}

export async function runAcpServer(
	options: RunAcpServerOptions = {},
): Promise<void> {
	logger.info('ACP server starting...');

	// initializePlain() loads the working directory's project config
	// (providers, hooks, MCP servers), so refuse an untrusted folder first,
	// as `nanocoder run` does. stdout carries the protocol, so report on stderr.
	const refusal = directoryTrustRefusal(
		process.cwd(),
		options.trustDirectory ?? false,
	);
	if (refusal && !options.waitForTrust) {
		logger.error(`ACP not started: ${refusal}`);
		process.stderr.write(`[nanocoder] ${refusal}\n`);
		process.exit(ACP_TRUST_REFUSED_EXIT_CODE);
	}

	const launchDirectory = process.cwd();
	const initialise = async (): Promise<AcpInitContext> => {
		// With --wait-for-trust the CLI leaves the project `.env` alone until here.
		if (options.waitForTrust) bootstrapProjectDotenv();
		const context = {
			...(await initializePlain({
				cliProvider: options.cliProvider,
				cliModel: options.cliModel,
			})),
			initialMode: options.mode,
			launchDirectory,
			trustDirectory: options.trustDirectory,
		};
		logger.info(
			`ACP initialized: provider=${context.provider} model=${context.model}`,
		);
		return context;
	};

	const start = async () => {
		try {
			return await initialise();
		} catch (error) {
			if (
				error instanceof MissingProviderError &&
				!options.cliProvider &&
				!options.cliModel
			)
				return undefined;
			throw error;
		}
	};
	let initContext: AcpInitContext | undefined;
	if (refusal) {
		logger.warn(`ACP waiting for trust: ${refusal}`);
		process.stderr.write(
			`[nanocoder] ${refusal} Waiting for it to be trusted.\n`,
		);
	} else {
		try {
			initContext = await start();
		} catch (error) {
			const msg = `ACP initialization failed: ${error instanceof Error ? error.message : String(error)}`;
			logger.error(msg);
			process.stderr.write(`[nanocoder] ${msg}\n`);
			process.exit(1);
		}
	}

	// Convert Node.js streams to web streams for the SDK
	const input = new ReadableStream<Uint8Array>({
		start(controller) {
			process.stdin.on('data', (chunk: Buffer) => {
				controller.enqueue(new Uint8Array(chunk));
			});
			process.stdin.on('end', () => {
				controller.close();
			});
			process.stdin.on('error', err => {
				controller.error(err);
			});
		},
	});

	const output = new WritableStream<Uint8Array>({
		write(chunk) {
			process.stdout.write(chunk);
		},
		abort(reason) {
			logger.error(`ACP output stream aborted: ${String(reason)}`);
		},
	});

	const stream = ndJsonStream(output, input);

	let agent: AcpAgent | undefined;
	const conn = new AgentSideConnection((connection: AgentSideConnection) => {
		agent = new AcpAgent(
			initContext ?? {
				launchDirectory,
				start,
				needsProvider: !refusal,
				trustDirectory: options.trustDirectory,
			},
			connection,
			options.appVersion,
		);
		return agent;
	}, stream);

	// Register graceful shutdown
	const shutdownManager = getShutdownManager();
	// Sessions the client never closed still get their session-end hooks, on
	// every exit path. Same handler name and priority as the TUI and `run`.
	shutdownManager.register({
		name: SESSION_END_HOOK_HANDLER,
		priority: -5,
		handler: async () => {
			await agent?.endAllSessions();
		},
	});
	const connectionClosed = conn.closed;

	// Handle connection close
	connectionClosed
		.then(() => {
			logger.info('ACP connection closed');
			shutdownManager.gracefulShutdown(0);
		})
		.catch((error: unknown) => {
			logger.error(`ACP connection error: ${String(error)}`);
			shutdownManager.gracefulShutdown(1);
		});

	// Wait for connection to close
	await connectionClosed;
}
