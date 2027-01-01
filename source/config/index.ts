import {existsSync, realpathSync} from 'fs';
import {isAbsolute, join, resolve} from 'path';
import {type CliMode, VALID_MODES} from '@/app/types';
import {
	clearConfigFileCache,
	readCachedConfigFile,
} from '@/config/cached-reader';
import {substituteEnvVars} from '@/config/env-substitution';
import {
	loadAllMCPConfigs,
	loadAllProviderConfigs,
} from '@/config/mcp-config-loader';
import {getConfigPath} from '@/config/paths';
import {
	getCiWatchPreference,
	getNotificationsPreference,
	loadPreferences,
} from '@/config/preferences';
import {
	clearProfileCache,
	getActiveProfile,
	getActiveProfileName,
	getCliProfile,
	loadAvailableProfiles,
	loadDefaultProfileName,
	resolveActiveProfile,
	setActiveProfile,
	setCliProfile,
} from '@/config/profile';
import {
	DEFAULT_SESSION_CONFIG,
	normalizeSessionConfig,
} from '@/config/session-config';
import {defaultTheme, getThemeColors} from '@/config/themes';
import {
	DEFAULT_SINGLE_LINE_PASTE_THRESHOLD,
	MAX_CYCLE_TURNS,
	MAX_EMPTY_TURNS,
	MAX_FAILURES_PER_TARGET,
	MAX_MALFORMED_RETRIES,
	MAX_REPEATED_TOOL_CALLS,
	MAX_TRUNCATED_TURNS,
} from '@/constants';
import {clampThreshold} from '@/conversation/compaction/message-compression';
import {
	getActiveSessionContext,
	getConfigRoot,
} from '@/services/session-context';
import type {DiskProfileConfig} from '@/types/config';
import {HOOK_EVENTS} from '@/types/config';
import type {FirewallConfig} from '@/types/firewall';
import type {
	AppConfig,
	AutoCompactConfig,
	CiWatchConfig,
	Colors,
	CompressionMode,
	CompressionStrategy,
	DevelopmentMode,
	FormatterDefinition,
	HookDefinition,
	HookEvent,
	HooksConfig,
	ModeProviderConfig,
	NotificationsConfig,
	PasteConfig,
	ProviderConfig,
	RetryLimitsConfig,
	SystemPromptConfig,
	TuneConfig,
	VerifyConfig,
} from '@/types/index';
import type {DenyReadRules} from '@/utils/fs/deny-read';
import {notifyError, notifyWarning} from '@/utils/message-queue-core';
import {isTrustLevel} from '@/verify/trust-level';

export {confDirMap, getClosestConfigFile} from '@/config/paths';
export {DEFAULT_SESSION_CONFIG} from '@/config/session-config';
export {
	clearProfileCache,
	getActiveProfile,
	getActiveProfileName,
	getCliProfile,
	loadAvailableProfiles,
	loadDefaultProfileName,
	resolveActiveProfile,
	setActiveProfile,
	setCliProfile,
};

/**
 * Read a JSON config file and hand the parsed contents to `extract`. Returns
 * null when the file is missing, unparseable, or `extract` rejects it. The
 * `label` only flavours the error log.
 */
function tryLoadConfig<T>(
	configPath: string,
	label: string,
	// biome-ignore lint/suspicious/noExplicitAny: parsed JSON is dynamically shaped
	extract: (config: any) => T | null,
): T | null {
	if (!existsSync(configPath)) {
		return null;
	}

	try {
		const config = readCachedConfigFile(configPath);
		if (config === null) {
			return null;
		}
		return extract(config);
	} catch (error) {
		notifyError(
			`Failed to load ${label} config from ${configPath}: ${String(error)}`,
		);
	}

	return null;
}

/**
 * Resolve a config value with project-over-global precedence: try
 * `<cwd>/<fileName>` first, then `<configDir>/<fileName>`. Returns null when
 * neither file yields a value.
 */
function loadHierarchicalConfig<T>(
	cwd: string,
	fileName: string,
	label: string,
	// biome-ignore lint/suspicious/noExplicitAny: parsed JSON is dynamically shaped
	extract: (config: any) => T | null,
): T | null {
	if (fileName === 'agents.config.json') {
		// The active profile may have been removed (or renamed) after the
		// session started: fall back to the files instead of throwing, the
		// same way loadAllProviderConfigs already guards this call.
		let activeProfile: DiskProfileConfig | undefined;
		try {
			activeProfile = getActiveProfile(cwd);
		} catch {
			activeProfile = undefined;
		}
		if (activeProfile) {
			const synthetic = {
				nanocoder: {
					...activeProfile,
					defaultMode: activeProfile.mode ?? activeProfile.defaultMode,
				},
			};
			const profileResult = extract(synthetic);
			if (profileResult !== null && profileResult !== undefined) {
				return profileResult;
			}
		}
	}

	const projectResult = tryLoadConfig(
		join(cwd, fileName), // nosemgrep
		label,
		extract,
	);
	if (projectResult !== null) {
		return projectResult;
	}

	return tryLoadConfig(join(getConfigPath(), fileName), label, extract); // nosemgrep
}

/**
 * Built-in auto-compact defaults. Exported so the effective-config resolver
 * (`config/effective-config.ts`) can label a value as coming from the
 * `default` layer without re-declaring the numbers.
 *
 * Loaders must return a **copy** of this and of the sibling DEFAULT_* objects,
 * never the object itself: callers mutate the result of `getAppConfig()` (see
 * `subagents/subagent-executor.spec.ts`), and handing out the shared constant
 * lets one such write redefine the built-in default for the whole process —
 * it even survives `reloadAppConfig()`.
 * @public
 */
export const DEFAULT_AUTO_COMPACT_CONFIG: AutoCompactConfig = {
	enabled: true,
	threshold: 60,
	mode: 'conservative',
	strategy: 'llm',
	notifyUser: true,
	clearToolResults: true,
};

// Load auto-compact configuration and Returns default config if not specified
function loadAutoCompactConfig(cwd: string): AutoCompactConfig {
	const defaults = DEFAULT_AUTO_COMPACT_CONFIG;

	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'auto-compact',
			config => {
				const autoCompact = config.nanocoder?.autoCompact;
				if (autoCompact && typeof autoCompact === 'object') {
					return {
						enabled:
							autoCompact.enabled !== undefined
								? Boolean(autoCompact.enabled)
								: defaults.enabled,
						threshold: validateThreshold(
							autoCompact.threshold ?? defaults.threshold,
						),
						mode: validateMode(autoCompact.mode ?? defaults.mode),
						strategy: validateStrategy(
							autoCompact.strategy ?? defaults.strategy,
						),
						notifyUser:
							autoCompact.notifyUser !== undefined
								? Boolean(autoCompact.notifyUser)
								: defaults.notifyUser,
						clearToolResults:
							autoCompact.clearToolResults !== undefined
								? Boolean(autoCompact.clearToolResults)
								: defaults.clearToolResults,
					};
				}
				return null;
			},
		) ?? {...defaults}
	);
}

// Load tune configuration from agents.config.json if it exists
function loadTuneConfig(cwd: string): Partial<TuneConfig> | undefined {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'tune', config => {
			const tune = config.nanocoder?.tune;
			if (tune && typeof tune === 'object') {
				return tune as Partial<TuneConfig>;
			}
			return null;
		}) ?? undefined
	);
}

// Validate and clamp threshold to the configured range
function validateThreshold(threshold: unknown): number {
	const num = typeof threshold === 'number' ? threshold : 60;
	return clampThreshold(Math.round(num));
}

// Validate compression mode
function validateMode(mode: unknown): CompressionMode {
	if (mode === 'default' || mode === 'aggressive' || mode === 'conservative') {
		return mode;
	}
	return 'conservative';
}

// Validate compression strategy
function validateStrategy(strategy: unknown): CompressionStrategy {
	if (strategy === 'llm' || strategy === 'mechanical') {
		return strategy;
	}
	return 'llm';
}

// Load session configuration from the global config directory only.
// The session store is global across all projects, so a project-level
// nanocoder-preferences.json must not override retention or store location.
function loadSessionConfig(): AppConfig['sessions'] {
	return (
		tryLoadConfig(
			join(getConfigPath(), 'nanocoder-preferences.json'), // nosemgrep
			'session',
			config => normalizeSessionConfig(config.nanocoder?.sessions),
		) ?? {...DEFAULT_SESSION_CONFIG}
	);
}

// Default ceiling on LLM turns for headless (--plain / ACP) conversations.
// High enough that legitimate long iterative jobs finish, low enough that a
// wedged model in CI can't run unbounded. Override via the NANOCODER_MAX_TURNS
// env var or `nanocoder.headless.maxTurns` in agents.config.json.
export const DEFAULT_HEADLESS_MAX_TURNS = 200;

// Load headless conversation limits. Env var wins (handy for CI), then
// agents.config.json, then the default.
export const DEFAULT_HEADLESS_CONFIG: NonNullable<AppConfig['headless']> = {
	maxTurns: DEFAULT_HEADLESS_MAX_TURNS,
};

function loadHeadlessConfig(cwd: string): AppConfig['headless'] {
	const defaults = DEFAULT_HEADLESS_CONFIG;
	const turnLimit = (value: unknown): number | undefined =>
		typeof value === 'number' && Number.isFinite(value)
			? Math.max(1, Math.round(value))
			: undefined;

	const fromFile: {maxTurns?: number; subagentMaxTurns?: number} =
		loadHierarchicalConfig(cwd, 'agents.config.json', 'headless', config => {
			const headless = config.nanocoder?.headless;
			if (headless && typeof headless === 'object') {
				return {
					maxTurns: turnLimit(headless.maxTurns),
					subagentMaxTurns: turnLimit(headless.subagentMaxTurns),
				};
			}
			return null;
		}) ?? {};

	let maxTurns = fromFile.maxTurns ?? defaults.maxTurns;
	const envValue = process.env['NANOCODER_MAX_TURNS'];
	if (envValue !== undefined && envValue.trim() !== '') {
		const parsed = Number.parseInt(envValue, 10);
		if (Number.isFinite(parsed) && parsed >= 1) {
			maxTurns = parsed;
		}
	}

	// Set only when configured: a subagent otherwise uses maxTurns.
	return fromFile.subagentMaxTurns === undefined
		? {maxTurns}
		: {maxTurns, subagentMaxTurns: fromFile.subagentMaxTurns};
}

/**
 * The turn ceiling for a delegated subagent run: `headless.subagentMaxTurns`
 * when set, otherwise the headless `maxTurns` (so `NANOCODER_MAX_TURNS`
 * applies to subagents too).
 */
export function getSubagentMaxTurns(): number {
	const headless = getAppConfig().headless;
	return (
		headless?.subagentMaxTurns ??
		headless?.maxTurns ??
		DEFAULT_HEADLESS_MAX_TURNS
	);
}

// Load agent-loop retry limits from `nanocoder.retries` in agents.config.json.
// Defaults mirror the historical hardcoded caps in constants.ts, so behaviour
// is unchanged unless the user opts in. Distinct from the per-provider
// `maxRetries` setting, which caps network request retries.
export const DEFAULT_RETRY_LIMITS: RetryLimitsConfig = {
	maxRepeatedToolCalls: MAX_REPEATED_TOOL_CALLS,
	maxEmptyTurns: MAX_EMPTY_TURNS,
	maxMalformedRetries: MAX_MALFORMED_RETRIES,
	maxTruncatedTurns: MAX_TRUNCATED_TURNS,
	maxCycleTurns: MAX_CYCLE_TURNS,
	maxFailuresPerTarget: MAX_FAILURES_PER_TARGET,
};

function loadRetryLimitsConfig(cwd: string): RetryLimitsConfig {
	const defaults = DEFAULT_RETRY_LIMITS;

	// A fresh tool-call signature already counts as 1 repeat, so a cap below 2
	// would pause on every single tool call. The nudge/self-correction caps may
	// go to 0 (= give up on the first failing turn).
	//
	// Deliberately unbounded above: a very large value is the supported way to
	// opt out (a workflow that legitimately polls the same command). That also
	// means a typo like 1000 silently disables the guard, which is the tradeoff
	// taken over capping and second-guessing an explicit setting.
	const normalizeLimit = (
		value: unknown,
		min: number,
		fallback: number,
	): number => {
		if (typeof value === 'number' && Number.isFinite(value)) {
			return Math.max(min, Math.round(value));
		}
		return fallback;
	};

	// A cycle needs two rounds of a two-call pattern, so a window under 4 turns
	// can never show one. Read 1, 2 and 3 as 0 (off) instead of as a guard that
	// silently never fires.
	const normalizeCycleTurns = (value: unknown, fallback: number): number => {
		const limit = normalizeLimit(value, 0, fallback);
		return limit > 0 && limit < 4 ? 0 : limit;
	};

	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'retries', config => {
			const retries = config.nanocoder?.retries;
			if (retries && typeof retries === 'object') {
				return {
					maxRepeatedToolCalls: normalizeLimit(
						retries.maxRepeatedToolCalls,
						2,
						defaults.maxRepeatedToolCalls,
					),
					maxEmptyTurns: normalizeLimit(
						retries.maxEmptyTurns,
						0,
						defaults.maxEmptyTurns,
					),
					maxMalformedRetries: normalizeLimit(
						retries.maxMalformedRetries,
						0,
						defaults.maxMalformedRetries,
					),
					maxTruncatedTurns: normalizeLimit(
						retries.maxTruncatedTurns,
						0,
						defaults.maxTruncatedTurns,
					),
					maxCycleTurns: normalizeCycleTurns(
						retries.maxCycleTurns,
						defaults.maxCycleTurns,
					),
					maxFailuresPerTarget: normalizeLimit(
						retries.maxFailuresPerTarget,
						0,
						defaults.maxFailuresPerTarget,
					),
				};
			}
			return null;
		}) ?? {...defaults}
	);
}

/**
 * Built-in paste defaults. Returns a fresh object so callers can't mutate
 * the defaults shared with the loader.
 * @public
 */
export function getDefaultPasteConfig(): PasteConfig {
	return {singleLineThreshold: DEFAULT_SINGLE_LINE_PASTE_THRESHOLD};
}

// Load paste configuration and Returns default config if not specified
function loadPasteConfig(cwd: string): PasteConfig {
	const defaults = getDefaultPasteConfig();

	return (
		loadHierarchicalConfig(
			cwd,
			'nanocoder-preferences.json',
			'paste',
			config => {
				const paste = config.nanocoder?.paste;
				if (paste && typeof paste === 'object') {
					return {
						singleLineThreshold:
							typeof paste.singleLineThreshold === 'number' &&
							Number.isFinite(paste.singleLineThreshold) &&
							paste.singleLineThreshold > 0
								? Math.round(paste.singleLineThreshold)
								: defaults.singleLineThreshold,
					};
				}
				return null;
			},
		) ?? defaults
	);
}

function loadNanocoderToolsConfig(cwd: string): AppConfig['nanocoderTools'] {
	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'nanocoderTools',
			config => {
				const nanocoderTools = config.nanocoder?.nanocoderTools;
				if (nanocoderTools && typeof nanocoderTools === 'object') {
					return substituteEnvVars(nanocoderTools);
				}
				return null;
			},
		) ?? undefined
	);
}

function loadSandboxConfig(cwd: string): boolean {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'sandbox', config => {
			const value = config.nanocoder?.sandbox;
			if (value === true) return true;
			if (value === false) return false;
			if (value !== undefined) {
				notifyWarning(
					`nanocoder.sandbox must be true or false (got ${JSON.stringify(value)}); treating as off`,
				);
				return false;
			}
			return null;
		}) ?? false
	);
}

function loadAutoCommitConfig(cwd: string): boolean {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'autoCommit', config => {
			const value = config.nanocoder?.autoCommit;
			if (value === true) return true;
			if (value === false) return false;
			if (value !== undefined) {
				notifyWarning(
					`nanocoder.autoCommit must be true or false (got ${JSON.stringify(value)}); treating as off`,
				);
				return false;
			}
			return null;
		}) ?? false
	);
}

function loadGitContextConfig(cwd: string): boolean {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'gitContext', config => {
			const value = config.nanocoder?.gitContext;
			if (value === true) return true;
			if (value === false) return false;
			if (value !== undefined) {
				notifyWarning(
					`nanocoder.gitContext must be true or false (got ${JSON.stringify(value)}); treating as on`,
				);
				return true;
			}
			return null;
		}) ?? true
	);
}

function loadPromptLanesConfig(cwd: string): boolean {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'promptLanes', config => {
			const value = config.nanocoder?.promptLanes;
			if (value === true) return true;
			if (value === false) return false;
			if (value !== undefined) {
				notifyWarning(
					`nanocoder.promptLanes must be true or false (got ${JSON.stringify(value)}); treating as on`,
				);
				return true;
			}
			return null;
		}) ?? true
	);
}

function loadFirewallConfig(cwd: string): Partial<FirewallConfig> | undefined {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'firewall', config => {
			const fw = config.nanocoder?.firewall;
			if (fw && typeof fw === 'object') {
				return fw;
			}
			return null;
		}) ?? undefined
	);
}

function loadUntrustedContentConfig(
	cwd: string,
): AppConfig['untrustedContent'] {
	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'untrustedContent',
			config => {
				const untrustedContent = config.nanocoder?.untrustedContent;
				if (!untrustedContent || typeof untrustedContent !== 'object') {
					return null;
				}
				const escalate = untrustedContent.escalate;
				if (escalate === undefined) return {};
				if (typeof escalate === 'boolean') return {escalate};
				notifyWarning(
					'nanocoder.untrustedContent.escalate must be true or false; ignoring it.',
				);
				return {};
			},
		) ?? undefined
	);
}

function loadAlwaysAllowConfig(cwd: string): string[] | undefined {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'alwaysAllow', config => {
			const alwaysAllow = config.nanocoder?.alwaysAllow;
			if (Array.isArray(alwaysAllow)) {
				return alwaysAllow.filter(
					(item: unknown): item is string => typeof item === 'string',
				);
			}
			return null;
		}) ?? undefined
	);
}

/**
 * `nanocoder.permissions.denyRead`, read from each layer separately rather
 * than taken whole from the highest one: the matcher needs to know which
 * entries the user wrote, because a project config may only add to them.
 *
 * Profiles cannot set it (`DiskProfileConfig` omits `permissions`): a project
 * profile is project config, and keeping the rule in one place per file keeps
 * the "project can only add" guarantee easy to reason about.
 *
 * When the project directory is the user config directory, its file is the
 * user's own and is read once, as the user layer.
 */
export function loadDenyReadConfig(cwd: string): DenyReadRules {
	const readLayer = (file: string, layer: string): string[] =>
		tryLoadConfig(file, 'permissions.denyRead', config => {
			const permissions = config.nanocoder?.permissions;
			if (permissions === undefined) return null;
			if (!permissions || typeof permissions !== 'object') {
				notifyWarning(
					`nanocoder.permissions in the ${layer} config must be an object; ignoring it.`,
				);
				return null;
			}
			const denyRead = (permissions as {denyRead?: unknown}).denyRead;
			if (denyRead === undefined) return null;
			if (!Array.isArray(denyRead)) {
				notifyWarning(
					`nanocoder.permissions.denyRead in the ${layer} config must be a list of glob patterns; ignoring it.`,
				);
				return null;
			}
			return denyRead.filter(
				(item: unknown): item is string =>
					typeof item === 'string' && item.trim() !== '',
			);
		}) ?? [];

	const userFile = join(getConfigPath(), 'agents.config.json'); // nosemgrep
	const projectFile = join(cwd, 'agents.config.json'); // nosemgrep
	const user = readLayer(userFile, 'user');
	const project =
		resolve(projectFile) === resolve(userFile) // nosemgrep
			? []
			: readLayer(projectFile, 'project');
	return {user, project};
}

/**
 * Fallback project instruction filenames. This option is deliberately read
 * only from the user-level config: a cloned `agents.config.json` (or project
 * profile) is untrusted until the folder is approved, and it must not be able
 * to name an arbitrary project file for inclusion in the system prompt. Keep
 * entries relative to the project root as defence in depth.
 */
function loadInstructionFilesConfig(): string[] | undefined {
	return (
		tryLoadConfig(
			join(getConfigPath(), 'agents.config.json'), // nosemgrep
			'instructionFiles',
			config => {
				const value = config.nanocoder?.instructionFiles;
				if (!Array.isArray(value)) return null;

				const files: string[] = [];
				const seen = new Set<string>();
				for (const item of value) {
					if (typeof item !== 'string') continue;
					const name = item.trim();
					if (!name || isAbsolute(name)) continue;
					if (name.split(/[\\/]/).includes('..')) continue;
					const key = name.toLowerCase();
					if (seen.has(key)) continue;
					seen.add(key);
					files.push(name);
				}
				return files;
			},
		) ?? undefined
	);
}

export function loadAdditionalDirectoriesConfig(
	cwd = getConfigRoot(),
): NonNullable<AppConfig['additionalDirectories']> {
	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'additionalDirectories',
			config => {
				const directories = config.nanocoder?.additionalDirectories;
				if (directories === undefined) return null;
				if (!Array.isArray(directories))
					throw new Error('additionalDirectories must be a list');
				return directories.map((entry: unknown) => {
					if (typeof entry === 'string' && entry.trim()) return {path: entry};
					if (
						entry &&
						typeof entry === 'object' &&
						'path' in entry &&
						typeof entry.path === 'string' &&
						entry.path.trim()
					) {
						const mode = 'mode' in entry ? entry.mode : 'read-write';
						if (mode === 'read-only' || mode === 'read-write')
							return {path: entry.path, mode};
					}
					throw new Error(
						'Invalid additionalDirectories entry: expected a path or {path, mode: "read-only" | "read-write"}',
					);
				});
			},
		) ?? []
	);
}

function loadDisabledToolsConfig(cwd: string): string[] | undefined {
	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'disabledTools',
			config => {
				const disabledTools = config.nanocoder?.disabledTools;
				if (Array.isArray(disabledTools)) {
					return disabledTools.filter(
						(item: unknown): item is string => typeof item === 'string',
					);
				}
				return null;
			},
		) ?? undefined
	);
}

// User-defined LSP servers. Entries without a name, command or languages list
// are dropped rather than handed to the LSP manager half-formed.
function loadLspServersConfig(cwd: string): AppConfig['lspServers'] {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'lspServers', config => {
			const lspServers = config.nanocoder?.lspServers;
			if (!Array.isArray(lspServers)) {
				return null;
			}
			const valid: NonNullable<AppConfig['lspServers']> = [];
			for (const server of lspServers) {
				if (
					!server ||
					typeof server.name !== 'string' ||
					typeof server.command !== 'string' ||
					!Array.isArray(server.languages)
				) {
					continue;
				}
				valid.push({
					name: server.name,
					command: server.command,
					args: Array.isArray(server.args)
						? server.args.filter(
								(arg: unknown): arg is string => typeof arg === 'string',
							)
						: undefined,
					languages: server.languages.filter(
						(lang: unknown): lang is string => typeof lang === 'string',
					),
					env:
						server.env && typeof server.env === 'object'
							? server.env
							: undefined,
				});
			}
			return valid;
		}) ?? undefined
	);
}

function loadLspConfig(cwd: string): AppConfig['lsp'] {
	const configured = loadHierarchicalConfig(
		cwd,
		'agents.config.json',
		'lsp',
		config => {
			const autoDiscover = config.nanocoder?.lsp?.autoDiscover;
			return typeof autoDiscover === 'boolean' ? {autoDiscover} : null;
		},
	);
	const disabledByEnvironment =
		process.env.NANOCODER_LSP?.trim().toLowerCase() === 'off';
	return {
		autoDiscover: disabledByEnvironment
			? false
			: (configured?.autoDiscover ?? true),
	};
}

function loadSystemPromptConfig(cwd: string): SystemPromptConfig | undefined {
	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'systemPrompt',
			config => {
				const systemPrompt = config.nanocoder?.systemPrompt;
				if (!systemPrompt || typeof systemPrompt !== 'object') {
					return null;
				}

				const result: SystemPromptConfig = {};
				if (systemPrompt.mode === 'replace' || systemPrompt.mode === 'append') {
					result.mode = systemPrompt.mode;
				}
				if (typeof systemPrompt.content === 'string') {
					result.content = systemPrompt.content;
				}
				if (typeof systemPrompt.file === 'string') {
					result.file = systemPrompt.file;
				}

				if (result.content === undefined && result.file === undefined) {
					return null;
				}

				return result;
			},
		) ?? undefined
	);
}

/**
 * Parse one hook entry, dropping anything that isn't a usable shell command.
 * Invalid entries are skipped rather than failing the whole config — a typo in
 * one hook must not take the session down.
 */
function parseHookDefinition(raw: unknown): HookDefinition | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

	const entry = raw as Record<string, unknown>;
	const command = entry.command;
	if (typeof command !== 'string' || command.trim() === '') return null;

	const definition: HookDefinition = {command};

	// A bare string is accepted as a one-item list. Dropping it silently would
	// widen a scoped guard to every tool.
	const rawMatchTools =
		typeof entry.matchTools === 'string'
			? [entry.matchTools]
			: entry.matchTools;
	if (Array.isArray(rawMatchTools)) {
		const matchTools = rawMatchTools.filter(
			(item: unknown): item is string =>
				typeof item === 'string' && item.trim() !== '',
		);
		if (matchTools.length > 0) {
			definition.matchTools = matchTools;
		} else {
			notifyWarning(
				`Hook "${command}" has an empty matchTools list, so it runs for every tool. Remove matchTools to make that explicit, or list the tools to scope it.`,
			);
		}
	}

	const rawMatchPaths =
		typeof entry.matchPaths === 'string'
			? [entry.matchPaths]
			: entry.matchPaths;
	if (Array.isArray(rawMatchPaths)) {
		const matchPaths = rawMatchPaths.filter(
			(item: unknown): item is string =>
				typeof item === 'string' && item.trim() !== '',
		);
		if (matchPaths.length > 0) {
			definition.matchPaths = matchPaths;
		} else {
			notifyWarning(
				`Hook "${command}" has an empty matchPaths list, so it is not scoped by path.`,
			);
		}
	}

	if (typeof entry.timeout === 'number' && Number.isFinite(entry.timeout)) {
		definition.timeout = Math.max(1, Math.round(entry.timeout));
	}

	if (typeof entry.name === 'string' && entry.name.trim() !== '') {
		definition.name = entry.name.trim();
	}

	return definition;
}

function loadHooksConfig(cwd: string): HooksConfig | undefined {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'hooks', config => {
			const hooks = config.nanocoder?.hooks;
			if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
				return null;
			}

			const result: HooksConfig = {};
			for (const [event, entries] of Object.entries(hooks)) {
				if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
					notifyError(
						`Invalid hooks config: unknown lifecycle event '${event}'.`,
					);
					continue;
				}
				if (!Array.isArray(entries)) {
					notifyError(`Invalid hooks config: '${event}' must be an array.`);
					continue;
				}

				const parsed = entries
					.map(parseHookDefinition)
					.filter((hook): hook is HookDefinition => hook !== null);
				if (parsed.length !== entries.length) {
					notifyError(
						`Invalid hooks config: '${event}' has entries without a 'command' string.`,
					);
				}
				if (parsed.length > 0) result[event as HookEvent] = parsed;
			}

			// No env substitution here: hook commands are shell strings, so
			// `$NANOCODER_FILE` and friends must survive to the shell that runs
			// them rather than being expanded (to nothing) at config-load time.
			return Object.keys(result).length > 0 ? result : null;
		}) ?? undefined
	);
}

/**
 * Parse one formatter entry. Like hooks, an invalid entry is dropped with an
 * error rather than failing the whole config.
 */
function parseFormatterDefinition(raw: unknown): FormatterDefinition | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

	const entry = raw as Record<string, unknown>;
	const command = entry.command;
	if (typeof command !== 'string' || command.trim() === '') return null;

	const rawMatch =
		typeof entry.match === 'string' ? [entry.match] : entry.match;
	const match = Array.isArray(rawMatch)
		? rawMatch.filter(
				(item: unknown): item is string =>
					typeof item === 'string' && item.trim() !== '',
			)
		: [];
	// Unlike a hook, a formatter with no `match` is not widened to every file:
	// running `prettier --write` on a Go file is never what was meant.
	if (match.length === 0) return null;

	const definition: FormatterDefinition = {match, command};
	if (typeof entry.timeout === 'number' && Number.isFinite(entry.timeout)) {
		definition.timeout = Math.max(1, Math.round(entry.timeout));
	}
	if (typeof entry.name === 'string' && entry.name.trim() !== '') {
		definition.name = entry.name.trim();
	}
	return definition;
}

function loadFormattersConfig(cwd: string): FormatterDefinition[] | undefined {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'formatters', config => {
			const formatters = config.nanocoder?.formatters;
			if (!Array.isArray(formatters)) return null;

			const parsed = formatters
				.map(parseFormatterDefinition)
				.filter(
					(formatter): formatter is FormatterDefinition => formatter !== null,
				);
			if (parsed.length !== formatters.length) {
				notifyError(
					"Invalid formatters config: entries need a 'command' string and a non-empty 'match' glob list.",
				);
			}

			// No env substitution, for the same reason as hooks: `$FILE` must
			// reach the shell rather than being expanded at config-load time.
			return parsed;
		}) ?? undefined
	);
}

function loadModeProvidersConfig(
	cwd: string,
	providers: ProviderConfig[],
): Partial<Record<DevelopmentMode, ModeProviderConfig>> | undefined {
	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'modeProviders',
			config => {
				const modeProviders = config.nanocoder?.modeProviders;
				if (
					!modeProviders ||
					typeof modeProviders !== 'object' ||
					Array.isArray(modeProviders)
				) {
					return null;
				}

				const result: Partial<Record<DevelopmentMode, ModeProviderConfig>> = {};

				for (const [mode, config] of Object.entries(modeProviders)) {
					if (!(VALID_MODES as readonly string[]).includes(mode)) {
						notifyError(
							`Invalid modeProviders config: unknown mode '${mode}'.`,
						);
						continue;
					}

					// Typecast to unknown first, then check object structure
					const typedConfig = config as Record<string, unknown>;
					if (!typedConfig || typeof typedConfig !== 'object') continue;

					const providerName =
						typeof typedConfig.provider === 'string'
							? typedConfig.provider
							: undefined;
					const modelName =
						typeof typedConfig.model === 'string'
							? typedConfig.model
							: undefined;

					if (!providerName || !modelName) {
						notifyError(
							`Invalid modeProviders config for mode '${mode}': missing provider or model string.`,
						);
						continue;
					}

					const matchedProvider = providers.find(
						p => p.name.toLowerCase() === providerName.toLowerCase(),
					);
					if (!matchedProvider) {
						notifyError(
							`Invalid modeProviders config for mode '${mode}': provider '${providerName}' not found in configured providers.`,
						);
						continue;
					}

					if (
						!matchedProvider.models ||
						!Array.isArray(matchedProvider.models)
					) {
						notifyError(
							`Provider "${matchedProvider.name}" (modeProviders.${mode}) has no "models" list. Add one wherever the provider is defined.`,
						);
						continue;
					}

					// ChatGPT/Codex discovers more models than the config lists; the
					// client checks those when it switches.
					if (
						matchedProvider.sdkProvider !== 'chatgpt-codex' &&
						matchedProvider.models.length > 0 &&
						!matchedProvider.models.includes(modelName)
					) {
						notifyError(
							`Invalid modeProviders config for mode '${mode}': model '${modelName}' not found in models for provider '${matchedProvider.name}'.`,
						);
						continue;
					}

					result[mode as DevelopmentMode] = {
						provider: matchedProvider.name,
						model: modelName,
					};
				}

				return Object.keys(result).length > 0 ? result : null;
			},
		) ?? undefined
	);
}

// Load notifications configuration from preferences
function loadNotificationsConfig(): NotificationsConfig | undefined {
	return getNotificationsPreference();
}

// Load the terminal title preference from agents.config.json. Only a real
// boolean counts; anything else is left for the default (on).
function loadTerminalTitleConfig(cwd: string): boolean | undefined {
	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'terminalTitle',
			config => {
				const value = config.nanocoder?.terminalTitle;
				return typeof value === 'boolean' ? value : null;
			},
		) ?? undefined
	);
}

// Load project-level verify policy (trust level, poll cadence overrides, and
// `required` completion evidence) from agents.config.json. Unlike
// ciWatch.enabled (a personal, per-machine opt-in kept in preferences), these
// are security/policy decisions appropriate to commit and review with the rest
// of the project.
function loadVerifyConfig(cwd: string): VerifyConfig | undefined {
	return (
		loadHierarchicalConfig(cwd, 'agents.config.json', 'verify', config => {
			const verify = config.nanocoder?.verify;
			if (!verify || typeof verify !== 'object') return null;
			const result: VerifyConfig = {};
			if (isTrustLevel(verify.trustLevel)) {
				result.trustLevel = verify.trustLevel;
			}
			if (typeof verify.pollIntervalMs === 'number') {
				result.pollIntervalMs = verify.pollIntervalMs;
			}
			if (typeof verify.maxPollIntervalMs === 'number') {
				result.maxPollIntervalMs = verify.maxPollIntervalMs;
			}
			// `required`: commands, or "auto". Anything else is ignored with a
			// warning, which leaves completion evidence off.
			const required = verify.required;
			if (required === 'auto') {
				result.required = required;
			} else if (
				Array.isArray(required) &&
				required.every(item => typeof item === 'string' && item.trim() !== '')
			) {
				result.required = required;
			} else if (required !== undefined) {
				notifyWarning(
					`nanocoder.verify.required must be "auto" or a list of commands (got ${JSON.stringify(required)}); completion evidence is off`,
				);
			}
			return Object.keys(result).length > 0 ? result : null;
		}) ?? undefined
	);
}

// Load CI-watch configuration: `enabled` always comes from preferences (a
// personal opt-in); `pollIntervalMs`/`maxPollIntervalMs` prefer the
// project-level `verify` overrides from agents.config.json when set, since
// poll cadence is more appropriately a reviewable project policy.
function loadCiWatchConfig(cwd: string): CiWatchConfig | undefined {
	const preferencesValue = getCiWatchPreference();
	const projectOverrides = loadVerifyConfig(cwd);
	if (!preferencesValue && !projectOverrides) return undefined;
	return {
		enabled: preferencesValue?.enabled ?? false,
		pollIntervalMs:
			projectOverrides?.pollIntervalMs ?? preferencesValue?.pollIntervalMs,
		maxPollIntervalMs:
			projectOverrides?.maxPollIntervalMs ??
			preferencesValue?.maxPollIntervalMs,
	};
}

export function parseDefaultMode(value: unknown): CliMode | undefined {
	if (typeof value !== 'string') return undefined;
	const mode = value.toLowerCase().trim() as CliMode;
	return VALID_MODES.includes(mode) ? mode : undefined;
}

export function loadDefaultMode(
	cwd: string = getConfigRoot(),
): CliMode | undefined {
	return (
		loadHierarchicalConfig(
			cwd,
			'agents.config.json',
			'defaultMode',
			config => parseDefaultMode(config.nanocoder?.defaultMode) ?? null,
		) ?? undefined
	);
}

// Function to load app configuration from agents.config.json if it exists
function loadAppConfig(cwd: string): AppConfig {
	// Load providers from the new hierarchical configuration system
	const providers = loadAllProviderConfigs(cwd);

	// Load MCP servers from the new hierarchical configuration system
	const mcpServersWithSource = loadAllMCPConfigs(cwd);
	// Keep provenance on the runtime objects: validateProjectConfigSecurity
	// filters on MCPServerConfig.source, which the loader only tracks on the wrapper.
	const mcpServers = mcpServersWithSource.map(item => ({
		...item.server,
		source: item.source,
	}));

	// Load auto-compact configuration
	const autoCompact = loadAutoCompactConfig(cwd);

	// Load session configuration
	const sessions = loadSessionConfig();

	// Load headless conversation limits
	const headless = loadHeadlessConfig(cwd);

	// Load agent-loop retry limits
	const retries = loadRetryLimitsConfig(cwd);

	// Load paste configuration
	const paste = loadPasteConfig(cwd);

	// Load nanocoder tools configuration
	const nanocoderTools = loadNanocoderToolsConfig(cwd);

	// Load top-level alwaysAllow (for non-interactive mode and as fallback)
	const alwaysAllow = loadAlwaysAllowConfig(cwd);

	// Load top-level disabledTools (filtered out of every tool-availability path)
	const disabledTools = loadDisabledToolsConfig(cwd);

	// Load fallback project instruction filenames from the user-level config.
	const instructionFiles = loadInstructionFilesConfig();

	// Load custom system prompt override
	const systemPrompt = loadSystemPromptConfig(cwd);

	// Load lifecycle hooks (shell commands run at fixed points in the agent loop)
	const hooks = loadHooksConfig(cwd);

	// Load formatters (run on files the agent writes, before post-tool-use)
	const formatters = loadFormattersConfig(cwd);

	// Load notifications configuration
	const notifications = loadNotificationsConfig();
	// Load the terminal title preference (default on)
	const terminalTitle = loadTerminalTitleConfig(cwd);
	// Load project-level verify policy (must load before ciWatch, which
	// layers its poll-cadence overrides on top of the preferences value)
	const verify = loadVerifyConfig(cwd);
	// Load CI-watch configuration
	const ciWatch = loadCiWatchConfig(cwd);

	// Load mode providers configuration
	const modeProviders = loadModeProvidersConfig(cwd, providers);
	// Load project-level tune defaults from agents.config.json
	const tune = loadTuneConfig(cwd);

	const sandbox = loadSandboxConfig(cwd);

	const autoCommit = loadAutoCommitConfig(cwd);

	const gitContext = loadGitContextConfig(cwd);

	const promptLanes = loadPromptLanesConfig(cwd);

	const firewall = loadFirewallConfig(cwd);

	const untrustedContent = loadUntrustedContentConfig(cwd);

	const denyRead = loadDenyReadConfig(cwd);

	// Load user-defined LSP servers (auto-discovery still runs alongside)
	const lspServers = loadLspServersConfig(cwd);
	const lsp = loadLspConfig(cwd);

	return {
		providers,
		mcpServers,
		lsp,
		lspServers,
		autoCompact,
		sessions,
		headless,
		retries,
		paste,
		nanocoderTools,
		alwaysAllow,
		disabledTools,
		instructionFiles,
		additionalDirectories: loadAdditionalDirectoriesConfig(cwd),
		systemPrompt,
		hooks,
		formatters,
		notifications,
		terminalTitle,
		ciWatch,
		verify,
		modeProviders,
		tune,
		sandbox,
		autoCommit,
		gitContext,
		promptLanes,
		firewall,
		untrustedContent,
		permissions: {denyRead},
	};
}

/**
 * The launch directory's config: what the TUI, `--plain` and anything outside a
 * session context read. `root` is the folder it came from, so a session in that
 * same folder shares this object rather than loading a copy of its own.
 */
let _appConfig: {root: string; config: AppConfig} | null = null;

/**
 * Config of the other folders ACP sessions run in, by canonical root. One
 * process serves sessions in several folders, and each reads its own
 * project's agents.config.json and .mcp.json, as nanocoder started there would.
 */
const sessionRootConfigs = new Map<string, AppConfig>();

const canonicalRoots = new Map<string, string>();

/**
 * One key per folder however it is spelled: a client may name the launch
 * directory through a symlink (macOS's /var is /private/var), and that session
 * must still share the launch directory's config.
 */
function canonicalRoot(dir: string): string {
	const resolved = resolve(dir); // nosemgrep
	let canonical = canonicalRoots.get(resolved);
	if (canonical === undefined) {
		try {
			canonical = realpathSync(resolved);
		} catch {
			canonical = resolved;
		}
		canonicalRoots.set(resolved, canonical);
	}
	return canonical;
}

function getLaunchAppConfig(): {root: string; config: AppConfig} {
	if (!_appConfig) {
		const cwd = process.cwd();
		_appConfig = {root: canonicalRoot(cwd), config: loadAppConfig(cwd)};
	}
	return _appConfig;
}

/**
 * Bumped whenever the cached config is dropped or reloaded.
 *
 * Modules that derive something expensive from config (a constructed client,
 * say) cache it against this number instead of re-deriving on every read. They
 * cannot simply be reset from here: the interesting ones sit above config in
 * the import graph, and reaching down to them would give this module - which
 * everything imports - a cycle back through client-factory.
 */
let _configGeneration = 0;

/**
 * How many times the config has been dropped or reloaded this process.
 *
 * Fold it into a cache key to have that cache follow config edits. A key built
 * only from the config values a module reads misses changes underneath them:
 * `titleProvider: "ollama"` is the same string before and after its baseURL is
 * edited, but it no longer names the same endpoint.
 * @public
 */
export function getConfigGeneration(): number {
	return _configGeneration;
}

/**
 * Lazy-loaded app config to avoid circular dependencies during module initialization.
 * Inside a session context it is the config of that session's folder.
 * @public
 */
export function getAppConfig(): AppConfig {
	const launch = getLaunchAppConfig();
	const context = getActiveSessionContext();
	if (!context) return launch.config;

	const root = canonicalRoot(context.projectRoot);
	if (root === launch.root) return launch.config;
	let config = sessionRootConfigs.get(root);
	if (!config) {
		config = loadAppConfig(context.projectRoot);
		sessionRootConfigs.set(root, config);
	}
	return config;
}

/**
 * Agent-loop retry limits, read live from the current app config so runtime
 * edits (and tests that mutate `getAppConfig().retries`) are picked up.
 *
 * The fallback is applied per field, not to the object as a whole: a `retries`
 * object missing one key would otherwise hand callers `undefined`, and every
 * `count >= limit` guard reading it evaluates false, silently disabling the
 * very cap this feature exists to enforce.
 * @public
 */
export function getRetryLimits(): RetryLimitsConfig {
	const retries = getAppConfig().retries;
	return {
		maxRepeatedToolCalls:
			retries?.maxRepeatedToolCalls ?? MAX_REPEATED_TOOL_CALLS,
		maxEmptyTurns: retries?.maxEmptyTurns ?? MAX_EMPTY_TURNS,
		maxMalformedRetries: retries?.maxMalformedRetries ?? MAX_MALFORMED_RETRIES,
		maxTruncatedTurns: retries?.maxTruncatedTurns ?? MAX_TRUNCATED_TURNS,
		maxCycleTurns: retries?.maxCycleTurns ?? MAX_CYCLE_TURNS,
		maxFailuresPerTarget:
			retries?.maxFailuresPerTarget ?? MAX_FAILURES_PER_TARGET,
	};
}

// Function to reload the app configuration (useful after config file changes)
export function reloadAppConfig(): void {
	clearConfigFileCache();
	sessionRootConfigs.clear();
	_appConfig = null;
	getAppConfig();
	_configGeneration++;
}

export function clearAppConfig(): void {
	clearConfigFileCache();
	sessionRootConfigs.clear();
	_appConfig = null;
	_configGeneration++;
}

let cachedColors: Colors | null = null;

export function getColors(): Colors {
	if (!cachedColors) {
		const preferences = loadPreferences();
		const selectedTheme = preferences.selectedTheme || defaultTheme;
		cachedColors = getThemeColors(selectedTheme);
	}
	return cachedColors;
}
