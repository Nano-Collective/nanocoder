import type {
	AgentCapabilities,
	McpServer,
	ProtocolVersion,
	SessionModeId,
} from '@agentclientprotocol/sdk';
import {PROTOCOL_VERSION, RequestError} from '@agentclientprotocol/sdk';
import type {DevelopmentMode} from '@/types/core';
import type {MCPServer} from '@/types/index';

const MODE_MAP: Record<SessionModeId, DevelopmentMode> = {
	normal: 'normal',
	'auto-accept': 'auto-accept',
	yolo: 'yolo',
	plan: 'plan',
	architect: 'architect',
};

// Own keys only, so the advertised modes and the mapping cannot drift apart.
const ACP_MODES = Object.keys(MODE_MAP) as SessionModeId[];

/**
 * What the VS Code extension sends as `clientInfo.name` in `initialize`. The
 * extension imports this, so the name it sends and the one the agent
 * recognises cannot drift apart.
 */
export const VSCODE_CLIENT_NAME = 'Nanocoder VS Code Extension';

/** Whether the client is the VS Code extension; `clientInfo` may be missing. */
export function isVsCodeClient(clientInfo?: {name: string} | null): boolean {
	return clientInfo?.name === VSCODE_CLIENT_NAME;
}

/** ACP reserves `_`-prefixed method names for custom methods. */
export const ACP_EXT_PREFIX = '_nanocoder/';

/**
 * Custom requests older clients send by their bare name. Those names still
 * work as deprecated aliases; methods added since are only answered under
 * their prefixed name.
 */
export const ACP_EXT_ALIASES = [
	'renameSession',
	'pinSession',
	'timeline/list',
	'timeline/revert',
	'retryTurn',
] as const;

/** Every custom request, advertised in `agentCapabilities._meta.nanocoder`. */
export const ACP_EXT_METHODS = [
	...ACP_EXT_ALIASES,
	'timeline/read',
	'cancelSubagent',
	'trust/status',
	'trust/grant',
	'trust/revoke',
	'models/list',
	'providers/add',
	'providers/setup',
] as const;

/**
 * JSON-RPC error code for a session refused because its `cwd` is not a
 * trusted folder: the per-session form of the server's exit code 3. The
 * error's data carries `nanocoder/trustRequired` with the folder and its
 * status, so a client can run `nanocoder trust --status --json` there and
 * retry after `nanocoder trust --grant <fingerprint>`.
 */
export const ACP_TRUST_REQUIRED_ERROR_CODE = -32003;

/** Sent when a session is titled in the background. */
export const ACP_SESSION_TITLE_NOTIFICATION = '_nanocoder/sessionTitleChanged';

/** Sent as each subagent run starts, progresses and ends. */
export const ACP_SUBAGENT_NOTIFICATION = '_nanocoder/subagent';

/** Custom notifications the agent sends, by their full names. */
const ACP_EXT_NOTIFICATIONS = [
	ACP_SESSION_TITLE_NOTIFICATION,
	ACP_SUBAGENT_NOTIFICATION,
];

export function getAgentCapabilities(): AgentCapabilities {
	return {
		loadSession: true,
		// stdio is always supported; Nanocoder has no SSE transport.
		mcpCapabilities: {http: true},
		providers: {},
		sessionCapabilities: {
			close: {},
			list: {},
			delete: {},
			resume: {},
		},
		_meta: {
			nanocoder: {
				extMethods: ACP_EXT_METHODS.map(name => `${ACP_EXT_PREFIX}${name}`),
				extNotifications: [...ACP_EXT_NOTIFICATIONS],
				// Model and provider selection belong to each session.
				perSessionModel: true,
			},
		},
	};
}

/**
 * The MCP servers a client sent, as Nanocoder's own server config. Stdio and
 * HTTP map across; the rest (SSE, MCP-over-ACP) are returned by name in
 * `skipped` so the caller can say they were left out.
 */
export function acpMcpServersToConfig(servers: McpServer[] = []): {
	servers: MCPServer[];
	skipped: string[];
} {
	const toRecord = (pairs: Array<{name: string; value: string}> = []) =>
		Object.fromEntries(pairs.map(({name, value}) => [name, value]));
	const mapped: MCPServer[] = [];
	const skipped: string[] = [];

	for (const server of servers) {
		if (!('type' in server)) {
			// An empty env list maps to no env at all: passing {} would be
			// truthy downstream and make the transport inherit the whole
			// parent environment (issue #2329).
			const env =
				server.env && server.env.length > 0 ? toRecord(server.env) : undefined;
			mapped.push({
				name: server.name,
				transport: 'stdio',
				command: server.command,
				args: server.args ?? [],
				env,
			});
		} else if (server.type === 'http') {
			mapped.push({
				name: server.name,
				transport: 'http',
				url: server.url,
				headers: toRecord(server.headers),
			});
		} else {
			skipped.push(`${server.name} (${server.type})`);
		}
	}

	return {servers: mapped, skipped};
}

/**
 * `_meta` key a client sets on session/new, session/load and session/resume to
 * turn tools off for that session, and under which the response reports the
 * list in effect.
 */
export const ACP_DISABLED_TOOLS_META = 'nanocoder/disabledTools';

/**
 * `_meta` key on `session/new`: the provider and model the session should start
 * on, instead of the folder's default. A choice that cannot be used is logged
 * and left out, and the response's config options show what is in effect.
 */
const ACP_START_SELECTION_META = 'nanocoder/startWith';

export interface StartSelection {
	provider?: string;
	model?: string;
}

/** The starting provider and model a client asked for; anything but non-empty strings is ignored. */
export function parseStartSelection(meta: unknown): StartSelection {
	const requested = (meta as Record<string, unknown> | null | undefined)?.[
		ACP_START_SELECTION_META
	] as Record<string, unknown> | null | undefined;
	const text = (value: unknown) =>
		typeof value === 'string' && value.length > 0 ? value : undefined;
	return {provider: text(requested?.provider), model: text(requested?.model)};
}

/** The tool names a client asked to disable; anything but a list of strings is ignored. */
export function parseDisabledTools(meta: unknown): string[] {
	const requested = (meta as Record<string, unknown> | null | undefined)?.[
		ACP_DISABLED_TOOLS_META
	];
	return Array.isArray(requested)
		? requested.filter((name): name is string => typeof name === 'string')
		: [];
}

/** The user's own disabledTools plus the session's; the session never replaces them. */
export function mergeDisabledTools(
	userDisabled: readonly string[] = [],
	sessionDisabled: readonly string[] = [],
): string[] {
	return [...new Set([...userDisabled, ...sessionDisabled])];
}

export function getAvailableModes(): SessionModeId[] {
	return ACP_MODES;
}

/**
 * Resolve the protocol version to report back to the client. We must never
 * claim support for a newer protocol than this SDK implements, so clamp the
 * client's requested version down to ours.
 */
export function negotiateProtocolVersion(
	requested: ProtocolVersion,
): ProtocolVersion {
	if (typeof requested === 'number' && requested < PROTOCOL_VERSION) {
		return requested;
	}
	return PROTOCOL_VERSION;
}

export function acpModeToDevelopmentMode(
	modeId: SessionModeId,
): DevelopmentMode {
	// Checked against the list, not MODE_MAP, which also answers to inherited
	// keys such as "constructor".
	if (!ACP_MODES.includes(modeId)) {
		throw RequestError.invalidParams(
			{modeId},
			`Unknown session mode: ${modeId}`,
		);
	}
	return MODE_MAP[modeId];
}

export function developmentModeToAcpMode(mode: DevelopmentMode): SessionModeId {
	if (mode === 'headless') return 'auto-accept';
	return mode;
}
