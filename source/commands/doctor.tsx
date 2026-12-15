import {execFile} from 'node:child_process';
import net from 'node:net';
import {promisify} from 'node:util';
import {Box, Text} from 'ink';
import React from 'react';
import type {Dispatcher} from 'undici';
import {fetch as undiciFetch} from 'undici';
import {getTlsConnectOptions} from '@/ai-sdk-client/tls-config';
import {loadProviderConfigs} from '@/client-factory';
import {TitledBoxWithPreferences} from '@/components/ui/titled-box';
import {findProjectInstructionFile} from '@/conversation/instruction-files';
import {
	type DaemonLock,
	readLiveLockfile,
	readLockfile,
} from '@/daemon/lockfile';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {getLSPManager} from '@/lsp/lsp-manager';
import {getToolManager} from '@/message-handler';
import {getConfiguredFormatters} from '@/services/formatters';
import {getConfiguredHooks} from '@/services/lifecycle-hooks';
import {getProjectRoot} from '@/services/session-cwd';
import type {ToolManager} from '@/tools/tool-manager';
import {HOOK_EVENTS, type HookEvent} from '@/types/config';
import type {AIProviderConfig, Command} from '@/types/index';
import {formatError} from '@/utils/error-formatter';
import {resolveRipgrepPath} from '@/utils/fs/ripgrep-path';
import {generateKey} from '@/utils/key-generator';
import {
	getPackageNodeMajorFloor,
	getPackageVersion,
} from '@/utils/package-version';
import {createDispatcher} from '@/utils/proxy-dispatcher';
import {isLocalURL, redactUrlSecrets} from '@/utils/url-utils';
import {
	type ApiCompatibility,
	type FetchModelsResult,
	fetchModels,
} from '@/wizards/utils/fetch-models';

const LOCAL_PROBE_TIMEOUT_MS = 500;
const API_PROBE_TIMEOUT_MS = 3000;
const executeFile = promisify(execFile);

type Section<T> = {status: 'ok'; data: T} | {status: 'error'; error: string};

export interface DoctorProvider {
	name: string;
	modelCount: number;
	baseURL: string | null;
	location: 'local' | 'hosted' | 'unknown';
	reachability: 'reachable' | 'unreachable' | 'skipped' | 'not-local';
	apiProbe?: DoctorApiProbe;
}

export interface DoctorApiProbe {
	status: 'response' | 'http-error' | 'unreachable' | 'unsupported';
	httpStatus?: number;
	hint?: string;
	models: Array<{
		id: string;
		status: 'available' | 'not-listed' | 'unknown';
	}>;
}

export interface DoctorLspServer {
	name: string;
	ready: boolean;
	languages: string[];
}

export interface DoctorMcpServer {
	name: string;
	transport: string;
	toolCount: number;
	resourceCount: number;
	promptCount: number;
	url?: string;
	/** Set when the server is configured but not connected. */
	error?: string;
}

export interface DoctorHook {
	event: HookEvent;
	label: string;
	matchTools?: string[];
}

export interface DoctorFormatter {
	label: string;
	match: string[];
}

export interface DoctorReport {
	system: {
		nodeVersion: string;
		platform: NodeJS.Platform;
		arch: string;
	};
	nanocoder: Section<{version: string}>;
	instructions: Section<{name: string; path: string} | null>;
	providers: Section<DoctorProvider[]>;
	lsp: Section<{
		initialized: boolean;
		servers: DoctorLspServer[];
	}>;
	mcp: Section<DoctorMcpServer[]>;
	hooks: Section<DoctorHook[]>;
	formatters: Section<DoctorFormatter[]>;
	deepChecks?: {
		nodeSupported: boolean | undefined;
		minimumNodeMajor: number | undefined;
		tools: Array<{name: string; available: boolean}>;
	};
	daemon: Section<
		| {state: 'running'; lock: DaemonLock; uptimeMs: number}
		| {state: 'not-running'}
		| {state: 'stale-cleaned'}
	>;
}

export interface DoctorDependencies {
	now: () => number;
	getVersion: () => Promise<string>;
	getProviders: () => AIProviderConfig[];
	getLspStatus: () => Promise<{
		initialized: boolean;
		servers: Array<{name: string; ready: boolean; languages: string[]}>;
	}>;
	getToolManager: () => ToolManager | null;
	getDaemonLock: () => Promise<DaemonLock | null>;
	probeLocalProvider: (
		baseURL: string,
	) => Promise<'reachable' | 'unreachable' | 'skipped'>;
	getProviderModels: typeof fetchModels;
	probeExecutable: (command: string) => Promise<boolean>;
}

interface DoctorOptions {
	probe?: boolean;
}

function apiCompatibility(provider: AIProviderConfig): ApiCompatibility {
	if (provider.sdkProvider === 'anthropic') return 'anthropic';
	if (provider.sdkProvider === 'google') return 'google';
	if (provider.name.trim().toLowerCase() === 'ollama') return 'ollama';
	return 'openai-compatible';
}

function httpErrorHint(status: number): string {
	if (status === 401 || status === 403) return 'Authentication rejected';
	if (status === 404)
		return 'Model endpoint not found; check the base URL path';
	if (status === 429) return 'Rate limited';
	if (status >= 500) return 'Provider server error';
	return 'Provider returned an HTTP error';
}

async function probeProviderApi(
	provider: AIProviderConfig,
	dependencies: DoctorDependencies,
): Promise<DoctorApiProbe> {
	const models = provider.models.map(id => ({id, status: 'unknown' as const}));
	if (
		provider.sdkProvider === 'chatgpt-codex' ||
		provider.sdkProvider === 'github-copilot'
	)
		return {
			status: 'unsupported',
			hint: 'OAuth provider model listing is not supported by this probe',
			models,
		};

	const baseURL = provider.config.baseURL;
	if (!baseURL)
		return {status: 'unsupported', hint: 'No base URL configured', models};

	let result: FetchModelsResult;
	let dispatcher: Dispatcher | undefined;
	try {
		dispatcher = createDispatcher({
			connect: {
				timeout: API_PROBE_TIMEOUT_MS,
				...getTlsConnectOptions(provider),
			},
		});
		result = await dependencies.getProviderModels(
			baseURL,
			apiCompatibility(provider),
			provider.config.apiKey,
			{
				timeoutMs: API_PROBE_TIMEOUT_MS,
				headers: provider.config.headers,
				dispatcher,
				request: undiciFetch,
			},
		);
	} catch {
		return {status: 'unreachable', hint: 'No HTTP response', models};
	} finally {
		if (dispatcher) {
			await dispatcher.close().catch(() => undefined);
		}
	}

	if (result.statusCode === undefined)
		return {status: 'unreachable', hint: 'No HTTP response', models};
	if (result.statusCode >= 400)
		return {
			status: 'http-error',
			httpStatus: result.statusCode,
			hint: httpErrorHint(result.statusCode),
			models,
		};
	if (result.models.length === 0)
		return {
			status: 'response',
			httpStatus: result.statusCode,
			hint: 'API responded without a model list',
			models,
		};

	const available = new Set(result.models.map(model => model.id));
	return {
		status: 'response',
		httpStatus: result.statusCode,
		models: provider.models.map(id => ({
			id,
			status: available.has(id) ? 'available' : 'not-listed',
		})),
	};
}

export async function probeExecutable(command: string): Promise<boolean> {
	try {
		const executable = command === 'rg' ? await resolveRipgrepPath() : command;
		await executeFile(executable, ['--version'], {timeout: 1000});
		return true;
	} catch {
		return false;
	}
}

async function probeLocalProvider(
	baseURL: string,
): Promise<'reachable' | 'unreachable' | 'skipped'> {
	if (process.env.NANOCODER_DOCTOR_PROBE === '0') {
		return 'skipped';
	}

	return new Promise(resolve => {
		try {
			const parsed = new URL(baseURL);
			const port =
				parsed.port === ''
					? parsed.protocol === 'https:'
						? 443
						: 80
					: Number.parseInt(parsed.port, 10);
			const socket = net.createConnection({host: parsed.hostname, port});

			const finish = (result: 'reachable' | 'unreachable') => {
				socket.destroy();
				resolve(result);
			};

			socket.setTimeout(LOCAL_PROBE_TIMEOUT_MS);
			socket.once('connect', () => finish('reachable'));
			socket.once('timeout', () => finish('unreachable'));
			socket.once('error', () => finish('unreachable'));
		} catch {
			resolve('unreachable');
		}
	});
}

async function getDaemonLock(): Promise<DaemonLock | null> {
	const projectRoot = process.cwd();
	const lock = await readLockfile(projectRoot);

	// readLiveLockfile validates the recorded pid and removes stale lockfiles.
	// /doctor stays diagnostic-only; it does not start, stop, or reconfigure
	// the daemon.
	const live = await readLiveLockfile(projectRoot);
	if (!live && lock) {
		return {
			...lock,
			pid: -1,
		};
	}

	return live;
}

function defaultDependencies(): DoctorDependencies {
	return {
		now: () => Date.now(),
		getVersion: async () => getPackageVersion(),
		getProviders: loadProviderConfigs,
		getLspStatus: async () => {
			const manager = await getLSPManager();
			return manager.getStatus();
		},
		getToolManager,
		getDaemonLock,
		probeLocalProvider,
		getProviderModels: fetchModels,
		probeExecutable,
	};
}

async function settle<T>(load: () => Promise<T> | T): Promise<Section<T>> {
	try {
		return {status: 'ok', data: await load()};
	} catch (error) {
		return {status: 'error', error: formatError(error)};
	}
}

async function collectProviders(
	deps: DoctorDependencies,
	probe: boolean,
): Promise<DoctorProvider[]> {
	const providers = deps.getProviders();

	return Promise.all(
		providers.map(async provider => {
			const configuredBaseURL = provider.config.baseURL ?? null;
			const local = configuredBaseURL ? isLocalURL(configuredBaseURL) : false;
			const reachability =
				configuredBaseURL && local
					? await deps.probeLocalProvider(configuredBaseURL)
					: configuredBaseURL
						? 'not-local'
						: 'skipped';
			const baseURL = configuredBaseURL
				? (redactUrlSecrets(configuredBaseURL) ?? null)
				: null;

			return {
				name: provider.name,
				modelCount: provider.models.length,
				baseURL,
				location: configuredBaseURL ? (local ? 'local' : 'hosted') : 'unknown',
				reachability,
				...(probe ? {apiProbe: await probeProviderApi(provider, deps)} : {}),
			};
		}),
	);
}

async function collectDeepChecks(
	dependencies: DoctorDependencies,
): Promise<NonNullable<DoctorReport['deepChecks']>> {
	const majorVersion = Number.parseInt(process.versions.node, 10);
	const minimumNodeMajor = getPackageNodeMajorFloor();
	return {
		minimumNodeMajor,
		nodeSupported:
			minimumNodeMajor === undefined || !Number.isFinite(majorVersion)
				? undefined
				: majorVersion >= minimumNodeMajor,
		tools: await Promise.all(
			['rg', 'git'].map(async name => ({
				name,
				available: await dependencies.probeExecutable(name),
			})),
		),
	};
}

function collectMcp(toolManager: ToolManager | null): DoctorMcpServer[] {
	const serverNames =
		toolManager?.getServerNames?.() ?? toolManager?.getConnectedServers() ?? [];

	const connected = serverNames.map(serverName => {
		const serverInfo = toolManager?.getServerInfo(serverName);
		const serverTools = toolManager?.getServerTools(serverName) ?? [];
		return {
			name: serverName,
			transport: String(serverInfo?.transport ?? 'stdio'),
			toolCount: serverTools.length,
			resourceCount: serverInfo?.resourceCount ?? 0,
			promptCount: serverInfo?.promptCount ?? 0,
			url: redactUrlSecrets(serverInfo?.url),
		};
	});

	const counts = {toolCount: 0, resourceCount: 0, promptCount: 0};
	const authRequired = (toolManager?.getAuthRequiredMCPServers?.() ?? []).map(
		name => ({
			name,
			transport: 'http',
			...counts,
			error: `sign in with /mcp login ${name}`,
		}),
	);
	const failed = (toolManager?.getFailedMCPServers?.() ?? []).map(server => ({
		name: server.name,
		transport: server.transport,
		...counts,
		error: `failed to connect: ${server.error}`,
	}));

	return [...connected, ...authRequired, ...failed];
}

/**
 * Lifecycle hooks are user-supplied shell commands, so /doctor lists what is
 * wired up (never a secret — hook commands are config, not credentials).
 */
function collectHooks(): DoctorHook[] {
	return HOOK_EVENTS.flatMap(event =>
		getConfiguredHooks(event).map(hook => ({
			event,
			label: hook.name ?? hook.command,
			...(hook.matchTools ? {matchTools: hook.matchTools} : {}),
		})),
	);
}

/** Formatters are shell commands too, so they are listed the same way. */
function collectFormatters(): DoctorFormatter[] {
	return getConfiguredFormatters().map(formatter => ({
		label: formatter.name ?? formatter.command,
		match: formatter.match,
	}));
}

function normalizeDaemon(
	lock: DaemonLock | null,
	now: number,
): DoctorReport['daemon'] {
	if (!lock) {
		return {status: 'ok', data: {state: 'not-running'}};
	}

	if (lock.pid === -1) {
		return {status: 'ok', data: {state: 'stale-cleaned'}};
	}

	return {
		status: 'ok',
		data: {
			state: 'running',
			lock,
			uptimeMs: Math.max(0, now - lock.startedAt),
		},
	};
}

export async function collectDoctorReport(
	dependencies: DoctorDependencies = defaultDependencies(),
	options: DoctorOptions = {},
): Promise<DoctorReport> {
	const [
		nanocoder,
		instructions,
		providers,
		lsp,
		mcp,
		hooks,
		formatters,
		daemonLock,
		deepChecks,
	] = await Promise.all([
		settle(() => dependencies.getVersion().then(version => ({version}))),
		settle(() => findProjectInstructionFile(getProjectRoot())),
		settle(() => collectProviders(dependencies, options.probe === true)),
		settle(() => dependencies.getLspStatus()),
		settle(() => collectMcp(dependencies.getToolManager())),
		settle(() => collectHooks()),
		settle(() => collectFormatters()),
		settle(() => dependencies.getDaemonLock()),
		options.probe
			? collectDeepChecks(dependencies)
			: Promise.resolve(undefined),
	]);

	return {
		system: {
			nodeVersion: process.version,
			platform: process.platform,
			arch: process.arch,
		},
		nanocoder,
		instructions,
		providers,
		lsp,
		mcp,
		hooks,
		formatters,
		...(deepChecks ? {deepChecks} : {}),
		daemon:
			daemonLock.status === 'ok'
				? normalizeDaemon(daemonLock.data, dependencies.now())
				: daemonLock,
	};
}

function formatDuration(ms: number): string {
	const totalSeconds = Math.floor(ms / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;

	if (hours > 0) return `${hours}h ${minutes}m`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

function SectionTitle({children}: {children: React.ReactNode}) {
	const {colors} = useTheme();
	return (
		<Box marginTop={1}>
			<Text color={colors.primary} bold>
				{children}
			</Text>
		</Box>
	);
}

function SectionError({message}: {message: string}) {
	const {colors} = useTheme();
	return <Text color={colors.error}> error: {message}</Text>;
}

export function Doctor({report}: {report: DoctorReport}) {
	const boxWidth = useTerminalWidth();
	const {colors} = useTheme();

	return (
		<TitledBoxWithPreferences
			title="/doctor"
			width={boxWidth}
			borderColor={colors.primary}
			paddingX={2}
			paddingY={1}
			flexDirection="column"
			marginBottom={1}
		>
			<Text color={colors.secondary}>
				Copy this report into bug reports. Secrets are not printed.
			</Text>

			<SectionTitle>System</SectionTitle>
			<Text color={colors.text}>
				• Node {report.system.nodeVersion} • {report.system.platform}/
				{report.system.arch}
			</Text>

			<SectionTitle>Nanocoder</SectionTitle>
			{report.nanocoder.status === 'ok' ? (
				<Text color={colors.text}>
					• version {report.nanocoder.data.version}
				</Text>
			) : (
				<SectionError message={report.nanocoder.error} />
			)}

			<SectionTitle>Instructions</SectionTitle>
			{report.instructions.status === 'error' ? (
				<SectionError message={report.instructions.error} />
			) : report.instructions.data ? (
				<>
					<Text color={colors.text}>• {report.instructions.data.name}</Text>
					<Text color={colors.secondary}>
						• {report.instructions.data.path}
					</Text>
				</>
			) : (
				<Text color={colors.secondary}>
					• No project instruction file found
				</Text>
			)}

			{report.deepChecks ? (
				<>
					<SectionTitle>Deep checks</SectionTitle>
					<Text color={colors.text}>
						• Node {report.system.nodeVersion}:{' '}
						{report.deepChecks.nodeSupported === undefined
							? 'support requirement unavailable'
							: report.deepChecks.nodeSupported
								? 'supported'
								: `unsupported (requires Node ${report.deepChecks.minimumNodeMajor} or newer)`}
					</Text>
					{report.deepChecks.tools.map(tool => (
						<Text key={tool.name} color={colors.text}>
							• {tool.name}: {tool.available ? 'found' : 'not found'}
						</Text>
					))}
				</>
			) : null}

			<SectionTitle>Providers</SectionTitle>
			{report.providers.status === 'error' ? (
				<SectionError message={report.providers.error} />
			) : report.providers.data.length === 0 ? (
				<Text color={colors.secondary}>• No providers configured</Text>
			) : (
				report.providers.data.map(provider => (
					<Text key={provider.name} color={colors.text}>
						• {provider.name}: {provider.modelCount} model
						{provider.modelCount === 1 ? '' : 's'} • {provider.location}
						{provider.baseURL ? ` • ${provider.baseURL}` : ''}
						{provider.location === 'local' ? ` • ${provider.reachability}` : ''}
						{provider.apiProbe ? (
							<>
								{' • API '}
								{provider.apiProbe.status === 'response'
									? `HTTP ${provider.apiProbe.httpStatus}`
									: provider.apiProbe.status === 'http-error'
										? `HTTP ${provider.apiProbe.httpStatus} • ${provider.apiProbe.hint}`
										: (provider.apiProbe.hint ?? provider.apiProbe.status)}
								{provider.apiProbe.models.map(
									model => ` • ${model.id}: ${model.status}`,
								)}
							</>
						) : null}
					</Text>
				))
			)}

			<SectionTitle>LSP</SectionTitle>
			{report.lsp.status === 'error' ? (
				<SectionError message={report.lsp.error} />
			) : (
				<>
					<Text color={colors.text}>
						• {report.lsp.data.initialized ? 'initialized' : 'not initialized'}
					</Text>
					{report.lsp.data.servers.length === 0 ? (
						<Text color={colors.secondary}>• No LSP servers connected</Text>
					) : (
						report.lsp.data.servers.map(server => (
							<Text key={server.name} color={colors.text}>
								• {server.name}: {server.ready ? 'ready' : 'initializing'}
								{server.languages.length > 0
									? ` • ${server.languages.join(', ')}`
									: ''}
							</Text>
						))
					)}
				</>
			)}

			<SectionTitle>MCP</SectionTitle>
			{report.mcp.status === 'error' ? (
				<SectionError message={report.mcp.error} />
			) : report.mcp.data.length === 0 ? (
				<Text color={colors.secondary}>• No MCP servers connected</Text>
			) : (
				report.mcp.data.map(server =>
					server.error ? (
						<Text key={server.name} color={colors.warning}>
							• {server.name}: {server.transport} • {server.error}
						</Text>
					) : (
						<Text key={server.name} color={colors.text}>
							• {server.name}: {server.transport} • {server.toolCount} tool
							{server.toolCount === 1 ? '' : 's'}
							{server.resourceCount > 0
								? ` • ${server.resourceCount} resource${server.resourceCount === 1 ? '' : 's'}`
								: ''}
							{server.promptCount > 0
								? ` • ${server.promptCount} prompt${server.promptCount === 1 ? '' : 's'}`
								: ''}
							{server.url ? ` • ${server.url}` : ''}
						</Text>
					),
				)
			)}

			<SectionTitle>Hooks</SectionTitle>
			{report.hooks.status === 'error' ? (
				<SectionError message={report.hooks.error} />
			) : report.hooks.data.length === 0 ? (
				<Text color={colors.secondary}>• No lifecycle hooks configured</Text>
			) : (
				report.hooks.data.map(hook => (
					<Text key={`${hook.event}:${hook.label}`} color={colors.text}>
						• {hook.event}: {hook.label}
						{hook.matchTools ? ` • ${hook.matchTools.join(', ')}` : ''}
					</Text>
				))
			)}

			<SectionTitle>Formatters</SectionTitle>
			{report.formatters.status === 'error' ? (
				<SectionError message={report.formatters.error} />
			) : report.formatters.data.length === 0 ? (
				<Text color={colors.secondary}>• No formatters configured</Text>
			) : (
				report.formatters.data.map(formatter => (
					<Text key={formatter.label} color={colors.text}>
						• {formatter.label} • {formatter.match.join(', ')}
					</Text>
				))
			)}

			<SectionTitle>Daemon</SectionTitle>
			{report.daemon.status === 'error' ? (
				<SectionError message={report.daemon.error} />
			) : report.daemon.data.state === 'running' ? (
				<>
					<Text color={colors.text}>
						• running • pid {report.daemon.data.lock.pid} • uptime{' '}
						{formatDuration(report.daemon.data.uptimeMs)}
					</Text>
					<Text color={colors.secondary}>
						• socket {report.daemon.data.lock.socketPath}
					</Text>
				</>
			) : report.daemon.data.state === 'stale-cleaned' ? (
				<Text color={colors.warning}>• stale lockfile cleaned</Text>
			) : (
				<Text color={colors.secondary}>• not running</Text>
			)}
		</TitledBoxWithPreferences>
	);
}

export function createDoctorCommand(
	loadReport: typeof collectDoctorReport = collectDoctorReport,
): Command {
	return {
		name: 'doctor',
		description:
			'Show environment health report; use --probe for provider checks',
		progressLabel: 'Checking provider health',
		handler: async args => {
			const report = await loadReport(undefined, {
				probe: args.includes('--probe'),
			});
			return React.createElement(Doctor, {
				key: generateKey('doctor'),
				report,
			});
		},
	};
}

export const doctorCommand: Command = createDoctorCommand();
