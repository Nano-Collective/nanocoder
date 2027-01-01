import type {WorkingDirectory} from '@/services/working-directories';
import type {DevelopmentMode} from '@/types/core';
import type {FirewallConfig} from '@/types/firewall';
import type {NanocoderShape, ThemePreset, TitleShape} from '@/types/ui';
import type {DenyReadRules} from '@/utils/fs/deny-read';
import type {TrustLevel} from '@/verify/trust-level';

// Supported AI SDK provider packages
export type SdkProvider =
	| 'openai-compatible'
	| 'google'
	| 'anthropic'
	| 'chatgpt-codex'
	| 'github-copilot';

/** Prices per million tokens, in USD. */
export interface ModelPricingConfig {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	currency?: 'USD';
}

// AI provider configurations (OpenAI-compatible)
export interface AIProviderConfig {
	name: string;
	type: string;
	models: string[];
	pricing?: Record<string, ModelPricingConfig>;
	contextWindow?: number;
	contextWindows?: Record<string, number>;
	// Cap on tokens the model may generate in one response. Applies to every
	// model in this entry; split the entry if they differ. See the note on
	// ProviderConfig.maxOutputTokens for why this is worth setting.
	maxOutputTokens?: number;
	requestTimeout?: number;
	socketTimeout?: number;
	maxRetries?: number; // Maximum number of retries for failed requests (default: 2)
	connectionPool?: {
		idleTimeout?: number;
		cumulativeMaxIdleTimeout?: number;
	};
	// Tool configuration
	disableTools?: boolean; // Disable tools for entire provider
	disableToolModels?: string[]; // List of model names to disable tools for
	// SDK provider package to use (default: 'openai-compatible')
	sdkProvider?: SdkProvider;
	// Arbitrary request body fields for OpenAI-compatible chat endpoints.
	extraBody?: Record<string, unknown>;
	// Forces the reasoning effort option on or off for this provider's models,
	// for servers models.dev does not know (local or self-hosted models).
	supportsReasoningEffort?: boolean;
	// Opt out of Anthropic prompt caching (enabled by default on that SDK).
	// Read only when sdkProvider is 'anthropic'; setting it on any other SDK
	// provider has no effect, since those either prefix-cache automatically
	// (OpenAI, OpenRouter) or have no cache to address (local models).
	promptCaching?: boolean;
	// Model mode defaults for this provider
	tune?: Partial<TuneConfig>;
	// OpenRouter-specific request body fields (provider routing, plugins,
	// service tier, fallback models, reasoning). Active whenever the provider
	// is OpenRouter — not gated by tune.
	openrouter?: OpenRouterParameters;
	config: {
		baseURL?: string;
		apiKey?: string;
		caCertPath?: string;
		headers?: Record<string, string>;
		// Request streaming usage from OpenAI-compatible providers (defaults to true)
		includeUsage?: boolean;
		[key: string]: unknown;
	};
}

// Provider configuration type for wizard and config building
export interface ProviderConfig {
	name: string;
	baseUrl?: string;
	apiKey?: string;
	caCertPath?: string;
	models: string[];
	/** Optional per-model USD price overrides, in USD per million tokens. */
	pricing?: Record<string, ModelPricingConfig>;
	contextWindow?: number;
	contextWindows?: Record<string, number>;
	// Cap on tokens the model may generate in one response, applied to every
	// model in this entry (split the entry if they differ).
	//
	// Worth setting explicitly on any provider the AI SDK does not recognise.
	// @ai-sdk/anthropic, for instance, derives the ceiling from the model id
	// and falls back to 4096 for anything that is not a known Claude model —
	// so an Anthropic-compatible endpoint serving some other model is capped
	// at 4096 unless this says otherwise, and long replies are silently
	// truncated mid-sentence.
	maxOutputTokens?: number;
	requestTimeout?: number;
	socketTimeout?: number;
	maxRetries?: number; // Maximum number of retries for failed requests (default: 2)
	// Sent as the OpenAI-Organization header.
	organizationId?: string;
	// Legacy: older Custom Provider wizard runs wrote this, but it was never
	// read. Use requestTimeout instead.
	timeout?: number;
	connectionPool?: {
		idleTimeout?: number;
		cumulativeMaxIdleTimeout?: number;
	};
	// Tool configuration
	disableTools?: boolean; // Disable tools for entire provider
	disableToolModels?: string[]; // List of model names to disable tools for
	headers?: Record<string, string>;
	// Whether to request streaming usage from OpenAI-compatible endpoints (defaults to true)
	includeUsage?: boolean;
	// SDK provider package to use (default: 'openai-compatible')
	sdkProvider?: SdkProvider;
	// Arbitrary request body fields for OpenAI-compatible chat endpoints.
	extraBody?: Record<string, unknown>;
	supportsReasoningEffort?: boolean;
	// OpenRouter-specific request body fields. Only applied when the provider
	// is OpenRouter (name match, case-insensitive).
	openrouter?: OpenRouterParameters;
	// Tune defaults applied while this provider is active.
	tune?: Partial<TuneConfig>;
	[key: string]: unknown; // Allow additional provider-specific config
}

// Auto-compact configuration
export type CompressionMode = 'default' | 'aggressive' | 'conservative';

// How compaction is performed:
// - 'llm': call the active model to write a structured summary of the
//   compressible segment, replacing it with a single synthetic message.
//   Higher fidelity, costs one extra round-trip.
// - 'mechanical': hard-truncate each message individually with regex
//   heuristics. No network call, lower fidelity.
export type CompressionStrategy = 'llm' | 'mechanical';

export interface AutoCompactConfig {
	enabled: boolean;
	threshold: number;
	mode: CompressionMode;
	strategy: CompressionStrategy;
	notifyUser: boolean;
	/**
	 * Before summarising, replace old tool-result bodies with one-line stubs,
	 * and skip the summary when that frees enough context. Default true.
	 */
	clearToolResults?: boolean;
}

// Paste handling configuration
export interface PasteConfig {
	singleLineThreshold: number;
}

// Agent-loop retry limits: caps on how many times the conversation loop
// auto-retries a failing pattern without user intervention. Distinct from the
// per-provider `maxRetries` setting, which governs network request retries.
export interface RetryLimitsConfig {
	// Consecutive turns emitting the identical tool call(s) before the loop
	// pauses and asks the user whether to continue (interactive) or stops
	// (--plain, ACP, headless, subagent runs). The check fires before the Nth
	// repeat runs, so the default of 3 executes it twice. Unknown-tool calls
	// count toward the streak too.
	maxRepeatedToolCalls: number;
	// Consecutive empty assistant turns auto-nudged before the loop gives up.
	// The interactive loop additionally compacts the context and retries once;
	// --plain, ACP and subagent runs stop straight after the nudges.
	maxEmptyTurns: number;
	// Malformed self-correction retries allowed for text-parsed tool calls
	// before the loop gives up. Covers the XML fallback path in both runtimes,
	// plus (interactive only) native responses that emit tool-call text
	// instead of native tool calls. Subagent runs apply it too.
	maxMalformedRetries: number;
	// Consecutive content-only turns that the provider cut off at its
	// output-token limit (finishReason `length`) before the loop stops asking
	// the model to continue. Such a turn is a fragment, not an answer, but it
	// carries no tool calls — so without this cap the --plain loop treats it as
	// a finished turn and returns the fragment as a successful result.
	// 0 restores that behaviour (accept the first truncated turn as final).
	// Applies to the --plain, ACP and subagent loops.
	maxTruncatedTurns: number;
	// Turns in the sliding window used for cycle detection: when the last
	// `maxCycleTurns` turns are a repetition of a 2- or 3-call pattern
	// (A,B,A,B,… or A,B,C,A,B,C,…), the loop pauses (interactive) or stops
	// (--plain, ACP, subagents). 6 means three turns of a two-call cycle, or
	// two of a three-call one. 0 disables cycle detection.
	maxCycleTurns: number;
	// Consecutive failed results from the same tool on the same path before the
	// loop pauses or stops, even when the arguments differ each time. Keyed on
	// the error text so a tool whose result changes between runs (polling) does
	// not count. 0 disables it.
	maxFailuresPerTarget: number;
}

// Custom system prompt configuration
export interface SystemPromptConfig {
	// "replace" overrides the entire built-in prompt; "append" adds to the end.
	// Defaults to "replace" — the issue's primary use case is shrinking the prompt.
	mode?: 'replace' | 'append';
	// Inline prompt content. Takes priority over `file` when both are set.
	content?: string;
	// Path to a markdown/text file containing the prompt. Resolved relative to
	// the working directory if not absolute.
	file?: string;
}

// How a notification is delivered. `auto` uses the OS notifier locally and
// the terminal escape sequence over SSH.
export type NotificationMethod =
	| 'auto'
	| 'os'
	| 'terminal'
	| 'bell'
	| 'command';

// Desktop notification configuration
export interface NotificationsConfig {
	enabled: boolean;
	method?: NotificationMethod;
	// Shell command run by the `command` method, with the title and message in
	// NANOCODER_NOTIFICATION_TITLE and NANOCODER_NOTIFICATION_MESSAGE.
	command?: string;
	sound?: boolean;
	// Emit a terminal bell (BEL) alongside the desktop notification. Unlike the
	// native notifiers it reaches the terminal itself, so it still lands over SSH
	// or inside tmux.
	bell?: boolean;
	timeout?: number;
	events?: {
		toolConfirmation?: boolean;
		questionPrompt?: boolean;
		generationComplete?: boolean;
		triggeredRunComplete?: boolean;
		ciFailureDetected?: boolean;
		ciInvestigationComplete?: boolean;
	};
	customMessages?: {
		toolConfirmation?: {title: string; message: string};
		questionPrompt?: {title: string; message: string};
		generationComplete?: {title: string; message: string};
		triggeredRunComplete?: {title: string; message: string};
		ciFailureDetected?: {title: string; message: string};
		ciInvestigationComplete?: {title: string; message: string};
	};
}

/**
 * Background CI-watch configuration. Governs whether the per-project daemon
 * polls GitHub Actions for check-run failures on the currently checked-out
 * branch and automatically runs the `verify-ci-investigator` subagent when
 * one is found. Opt-in (`enabled` defaults to false) since this is a new
 * always-on-network, GitHub-API-rate-limit-consuming background feature,
 * unlike file-watching/cron which have no such external cost.
 */
export interface CiWatchConfig {
	enabled: boolean;
	/** Base poll interval in ms. Defaults to 30_000. */
	pollIntervalMs?: number;
	/** Backoff cap in ms for consecutive `gh` errors. Defaults to 300_000. */
	maxPollIntervalMs?: number;
}

/**
 * Project-level (`agents.config.json`) verify policy: CI-watch trust level
 * and poll cadence, plus completion evidence. Unlike `CiWatchConfig.enabled`
 * (a personal, per-machine opt-in to background GitHub polling, kept in
 * preferences), trust level and cadence are security/policy decisions
 * appropriate to commit and review with the rest of the project, so they live
 * here instead. When set, `pollIntervalMs`/`maxPollIntervalMs` here override
 * the preferences-backed `CiWatchConfig` values of the same name — see
 * `loadCiWatchConfig` in `source/config/index.ts`.
 */
export interface VerifyConfig {
	/** Trust level for daemon-triggered CI investigation/auto-fix. Undefined
	 * defers to the `--trust` CLI flag, then 'comment-only'. */
	trustLevel?: TrustLevel;
	pollIntervalMs?: number;
	maxPollIntervalMs?: number;
	/**
	 * Completion evidence: commands that must have exited 0 after the agent's
	 * last file edit before a turn can end, or "auto" to detect the `test`,
	 * `typecheck` and `lint` scripts in package.json. Off unless set.
	 */
	required?: string[] | 'auto';
}

/**
 * Points in the agent lifecycle a user-defined shell command can be attached
 * to. `pre-tool-use` and `user-prompt-submit` are the vetoing points: a
 * non-zero exit denies the tool call (or the prompt) and its stdout is handed
 * back to the model as the reason. `turn-end` is not a veto, but a non-zero
 * exit hands the hook output back to the model as a new user turn so it can
 * address the failure; the loop caps how many times that can happen. The rest
 * are observe-only — a non-zero exit there is logged, and the remaining hooks
 * still run.
 */
export const HOOK_EVENTS = [
	'session-start',
	'session-end',
	'user-prompt-submit',
	'pre-tool-use',
	'post-tool-use',
	'pre-compact',
	'turn-end',
	'subagent-end',
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * A single lifecycle hook: one shell command, optionally scoped to a set of
 * tools and/or the file they acted on (tool events only), with its own timeout.
 */
export interface HookDefinition {
	/** Shell command to run. Receives hook context via NANOCODER_* env vars. */
	command: string;
	/**
	 * Tool names this hook applies to. Omitted means "every tool".
	 * Ignored by non-tool events.
	 */
	matchTools?: string[];
	/**
	 * Globs the acted-on file must match for this hook to run, so a formatter
	 * or linter can be bound to a language without shell dispatch inside the
	 * command. Omitted means "every file". Same dialect as skill subscriptions
	 * (`**`, `*`, `?`, `{a,b}`) — e.g. `["**\/*.{ts,tsx}"]`.
	 *
	 * Unlike `matchTools`, this excludes tools with no file to match: a hook
	 * scoped to `**\/*.ts` is asking about files, so it must not fire for
	 * `execute_bash`. Ignored by non-tool events, which have no file either.
	 */
	matchPaths?: string[];
	/**
	 * Milliseconds before the hook is killed. Defaults to 30s, except
	 * `session-end`, which defaults to 2s so it fits inside the shutdown budget.
	 * A timed-out hook never blocks — only a deliberate non-zero exit does.
	 */
	timeout?: number;
	/** Optional label used in transcripts and /doctor instead of the command. */
	name?: string;
}

/** Lifecycle hooks keyed by event. Every event is optional. */
export type HooksConfig = Partial<Record<HookEvent, HookDefinition[]>>;

/**
 * A code formatter run on every file the agent writes whose path matches
 * `match`, after the edit succeeds and before the `post-tool-use` hooks.
 */
export interface FormatterConfig {
	/**
	 * Globs the written file must match, relative to the project root. Same
	 * dialect as `matchPaths` on hooks — e.g. `["**\/*.{ts,tsx}"]`.
	 */
	match: string | string[];
	/**
	 * Shell command to run from the project root. The written file's absolute
	 * path is in `$FILE` (also `$NANOCODER_FILE`) — quote it: `"$FILE"`.
	 */
	command: string;
	/** Milliseconds before the formatter is killed. Defaults to 30s. */
	timeout?: number;
	/** Optional label used in messages instead of the command. */
	name?: string;
}

/** Runtime form: single globs from disk are normalized to arrays. */
export interface FormatterDefinition extends Omit<FormatterConfig, 'match'> {
	match: string[];
}

// Note: temperature is intentionally excluded from this interface.
// It cannot be applied during a mode switch without proper integration into
// the tune/ModelParameters pipeline (tune.ts). Tracked as a follow-up.
export interface ModeProviderConfig {
	provider: string;
	model: string;
}

// ---------------------------------------------------------------------------
// On-disk shape of agents.config.json
//
// This is the schema source of truth. It differs from the runtime AppConfig:
//   • includes $schema (editor-only, ignored by the loader)
//   • includes defaultMode (read by loadDefaultMode(), not on AppConfig)
//   • uses ProviderConfig for providers (superset of the AppConfig inline type)
//   • autoCompact is Partial (the loader defaults each field)
//   • excludes notifications, sessions, paste (read from nanocoder-preferences.json)
//
// The JSON schema generator (`pnpm run generate:schema`) targets this type.
// These types are consumed exclusively by that tooling and are not part of
// the runtime surface, hence @internal.
// ---------------------------------------------------------------------------

/** Valid default mode values for agents.config.json. */
export type DiskDefaultMode =
	| 'normal'
	| 'auto-accept'
	| 'yolo'
	| 'plan'
	| 'architect';

/**
 * Per-mode provider/model overrides keyed by mode name (e.g. use a fast
 * model for plan mode). Keys are constrained to the user-selectable modes so
 * the schema rejects typos and unsupported modes at edit time.
 * @internal
 */
export type DiskModeProviders = Partial<
	Record<DiskDefaultMode, ModeProviderConfig>
>;

/**
 * On-disk representation of the `nanocoder` namespace in agents.config.json.
 *
 * Every field is optional — the loader applies sensible defaults for each one.
 * Fields that live in nanocoder-preferences.json (notifications, sessions,
 * paste) are intentionally absent: the schema should not advertise keys the
 * loader silently ignores.
 * @internal
 */
export interface DiskNanocoderConfig {
	/** Additional file-access roots. Relative paths resolve against the primary project. */
	additionalDirectories?: (string | WorkingDirectory)[];
	/** AI provider configurations (all OpenAI-compatible). */
	providers?: ProviderConfig[];
	/** Default conversation mode when none is specified. */
	defaultMode?: DiskDefaultMode;
	/**
	 * Mirror the project and state into the terminal tab title while the
	 * interactive TUI runs (`nanocoder: my-app (working)`). Default true;
	 * `false` keeps the shell's title. `--no-title` and the
	 * `NANOCODER_TERMINAL_TITLE` environment variable override it.
	 */
	terminalTitle?: boolean;
	/** Automatic context compression when usage exceeds threshold. All fields have defaults. */
	autoCompact?: Partial<AutoCompactConfig>;
	/** Model mode defaults (tool profile, tool mode, model parameters). */
	tune?: Partial<TuneConfig>;
	/** Maximum LLM turns for headless runs (--plain, ACP and subagent loops). */
	headless?: {
		/** Maximum LLM turns before the loop forces a final, tool-free answer. */
		maxTurns?: number;
		/** Turn ceiling for a delegated subagent run. Defaults to `maxTurns`. */
		subagentMaxTurns?: number;
	};
	/** Language server behavior. Auto-discovery is enabled by default. */
	lsp?: {
		/** Disable scanning PATH for installed language servers at startup. */
		autoDiscover?: boolean;
	};
	/** LSP server configurations (optional — auto-discovery enabled by default). */
	lspServers?: {
		name: string;
		command: string;
		args?: string[];
		/** File extensions this server handles. */
		languages: string[];
		env?: Record<string, string>;
	}[];
	/** Tools that run automatically without confirmation in non-interactive mode. */
	alwaysAllow?: string[];
	/** Tools unavailable to the model — filtered out of chat, subagents, and tune profiles. */
	disabledTools?: string[];
	/** Custom system prompt — replaces or extends the built-in prompt. */
	systemPrompt?: SystemPromptConfig;
	/**
	 * Project instruction filenames tried after AGENTS.md, in priority order.
	 * Read only from the user-level config so a cloned project cannot redirect
	 * which of its files are included in the system prompt.
	 */
	instructionFiles?: string[];
	/**
	 * Shell commands run at fixed points in the agent loop, keyed by lifecycle
	 * event. A project-local file can set these, so they carry the same
	 * code-execution weight as project MCP servers (`.mcp.json`) and are
	 * gated behind directory trust.
	 */
	hooks?: HooksConfig;
	/**
	 * Code formatters run on files the agent writes (write_file,
	 * string_replace, diff_edit), before the `post-tool-use` hooks fire.
	 */
	formatters?: FormatterConfig[];
	/** Nanocoder-specific tool configurations. */
	nanocoderTools?: {
		webSearch?: {
			apiKey?: string;
		};
	};
	/** Per-mode provider/model overrides (e.g. use a fast model for plan mode). */
	modeProviders?: DiskModeProviders;
	/**
	 * Agent-loop retry limits. Each field has its own sensible default — you
	 * can set any combination (e.g. just `maxRepeatedToolCalls`).
	 */
	retries?: Partial<RetryLimitsConfig>;
	/** Confine execute_bash / !cmd with an OS jail. Off by default. */
	sandbox?: boolean;
	/** Commit each successful agent file edit (only that file) with a generated Conventional Commit message. Off by default. */
	autoCommit?: boolean;
	/** Add a snapshot of the git repository (branch, upstream, status, recent commits) to the system prompt at session start. On by default; never added under the nano tool profile. */
	gitContext?: boolean;
	/**
	 * Hold the system prompt and the tool schemas byte-identical for a whole
	 * session, so a local backend keeps its KV cache (#1574). AGENTS.md, the
	 * system information block and a `systemPrompt` file are read once per
	 * session instead of per turn, and switching mode no longer rewrites the
	 * prompt or the tool list — the mode travels with each message and is
	 * enforced when a tool runs. On by default; set it to `false` to have
	 * each mode offer only the tools it permits, at the cost of the cache.
	 */
	promptLanes?: boolean;
	/** Negative-space mutation firewall. Off by default. */
	firewall?: Partial<FirewallConfig>;
	/** Permission rules that hold in every mode. */
	permissions?: DiskPermissionsConfig;
	/**
	 * Untrusted external content (web, browser, MCP). The frame those results
	 * carry is always on; this block only controls what happens to approvals.
	 */
	untrustedContent?: {
		/**
		 * Confirm file writes, commands and network calls while external content
		 * is in the model's view, in auto-accept and architect. On by default;
		 * set to false to opt out.
		 */
		escalate?: boolean;
	};
	/**
	 * Project-level verify policy: CI-watch trust level and poll cadence, and
	 * `required` completion evidence (commands that must exit 0 after the last
	 * edit, or "auto"). Read by `loadVerifyConfig()`.
	 */
	verify?: VerifyConfig;
	/** Name of the default profile to use when none is explicitly specified. */
	defaultProfile?: string;
	/** Named configuration profiles that bundle provider, model, mode, and section overrides. */
	profiles?: DiskProfilesConfig;
}

/**
 * `nanocoder.permissions` in agents.config.json.
 */
export interface DiskPermissionsConfig {
	/**
	 * Gitignore-style globs for files the file tools must never read, added to
	 * the built-in defaults (`.env*`, `*.pem`, `id_rsa*`, `.aws/credentials`,
	 * `.npmrc`, `.netrc`, `~/.kube/config`). A `~/` pattern is anchored at the
	 * home directory; others match relative to the project root and to `~`.
	 * `!pattern` re-allows a path, but in a project config it only undoes the
	 * project's own entries, never the defaults or the user's.
	 */
	denyRead?: string[];
}

/**
 * Map of profile name to profile configuration.
 */
export interface DiskProfilesConfig {
	[profileName: string]: DiskProfileConfig;
}

/**
 * Configuration overrides applied by a named profile.
 * Can override provider, model, mode, and any nanocoder.* section.
 */
export interface DiskProfileConfig
	extends Partial<
		Omit<DiskNanocoderConfig, 'profiles' | 'defaultProfile' | 'permissions'>
	> {
	/** Active provider to use for this profile. */
	provider?: string;
	/** Model name to use for this profile. */
	model?: string;
	/** Starting development mode. Takes precedence over the profile's defaultMode. */
	mode?: DiskDefaultMode;
	/** MCP servers to merge when this profile is active, keyed by server name. */
	mcpServers?: DiskMCPServersConfig;
}

interface DiskMCPServersConfig {
	[serverName: string]: DiskMCPServerConfig;
}

interface DiskMCPServerConfig
	extends Omit<
		MCPServerConfig,
		'name' | 'transport' | 'source' | 'rawEnv' | 'rawHeaders'
	> {
	/** Defaults to stdio when omitted. */
	transport?: MCPServerConfig['transport'];
}

/**
 * Root structure of agents.config.json.
 *
 * The schema wraps DiskNanocoderConfig under the `nanocoder` key to match
 * the actual on-disk layout. The optional `$schema` property enables
 * editor autocompletion without being read by the loader. A legacy top-level
 * `providers` form (without the `nanocoder` wrapper) is still accepted by the
 * project provider loader (loadProjectProviderConfigs), so it is advertised
 * here too.
 * @internal
 */
export interface DiskConfig {
	/** JSON Schema URI for editor autocompletion. Ignored by the loader. */
	$schema?: string;
	/** Top-level provider list — alternative to `nanocoder.providers`. Accepts the same format. */
	providers?: ProviderConfig[];
	nanocoder?: DiskNanocoderConfig;
}

export interface AppConfig {
	additionalDirectories?: WorkingDirectory[];
	// Providers array structure - all OpenAI compatible
	providers?: ProviderConfig[];

	modeProviders?: Partial<Record<DevelopmentMode, ModeProviderConfig>>;

	mcpServers?: MCPServerConfig[];

	// Language server behavior (auto-discovery is enabled by default).
	lsp?: {
		autoDiscover?: boolean;
	};

	// LSP server configurations (optional - auto-discovery enabled by default)
	lspServers?: {
		name: string;
		command: string;
		args?: string[];
		languages: string[]; // File extensions this server handles
		env?: Record<string, string>;
	}[];

	// Tools that can run automatically in non-interactive mode
	alwaysAllow?: string[];

	// Tools that are unavailable to the model — filtered out of every code
	// path that asks "which tools can I use?" (chat, subagents, tune profiles).
	// Names match registered tool ids (e.g. "execute_bash", "web_search",
	// "agent"). MCP tools follow the same naming as in their server config.
	disabledTools?: string[];

	// Custom system prompt — replaces or extends the built-in prompt
	systemPrompt?: SystemPromptConfig;

	// Project instruction filenames tried after AGENTS.md, in priority order.
	// User-level config only; profiles cannot redirect prompt instructions.
	instructionFiles?: string[];

	// Lifecycle hooks — shell commands run at fixed points in the agent loop.
	// Project-local config, so it carries the same code-execution weight as
	// `mcpServers`, gated by the same directory-trust prompt.
	hooks?: HooksConfig;

	// Formatters run on files the agent writes, before post-tool-use hooks.
	// Same code-execution weight and trust gating as `hooks`.
	formatters?: FormatterDefinition[];

	// Nanocoder-specific tool configurations
	nanocoderTools?: {
		webSearch?: {
			apiKey?: string;
		};
	};

	// Auto-compact configuration
	autoCompact?: AutoCompactConfig;

	// Paste handling configuration
	paste?: PasteConfig;

	// Desktop notification configuration
	notifications?: NotificationsConfig;

	// Terminal window/tab title for the interactive TUI. Default true.
	terminalTitle?: boolean;

	// Background CI-watch configuration (daemon-side)
	ciWatch?: CiWatchConfig;

	// Project-level verify/CI-watch policy: trust level, poll cadence overrides
	verify?: VerifyConfig;

	// Model mode defaults (global)
	tune?: Partial<TuneConfig>;

	// Session configuration
	sessions?: {
		autoSave?: boolean;
		saveInterval?: number;
		maxSessions?: number;
		maxMessages?: number;
		retentionDays?: number;
		directory?: string;
		/** Generate a title once per session. ACP clients only. Default true. */
		smartTitles?: boolean;
		/** Title generation model. Defaults to the session's. */
		titleModel?: string;
		/**
		 * Title generation provider. Defaults to the session's; a different one is
		 * sent the opening user turns and tool summaries, which include file paths
		 * and bash command strings.
		 */
		titleProvider?: string;
	};

	// Headless / non-interactive conversation limits (--plain, ACP and
	// subagent loops)
	headless?: {
		// Maximum LLM turns before the loop forces a final, tool-free answer.
		maxTurns?: number;
		// Turn ceiling for a delegated subagent run. Unset means `maxTurns`.
		subagentMaxTurns?: number;
	};

	// Confine execute_bash / !cmd with an OS jail (macOS sandbox-exec, Linux bwrap).
	sandbox?: boolean;

	// Commit each successful agent file edit, one commit per edited file.
	autoCommit?: boolean;

	// Git snapshot (branch, status, recent commits) in the system prompt.
	gitContext?: boolean;

	// Keep the system prompt and tool schemas byte-identical for the session,
	// masking a mode's tools instead of removing them (#1574).
	promptLanes?: boolean;

	// Agent-loop retry limits (interactive conversation loop)
	retries?: RetryLimitsConfig;

	// Negative-space mutation firewall
	firewall?: Partial<FirewallConfig>;

	// Read-deny rules, kept per layer so a project can only add to them
	// (nanocoder.permissions.denyRead). The built-in defaults are applied by
	// the matcher, not stored here.
	permissions?: {
		denyRead: DenyReadRules;
	};

	// Untrusted external content: the frame is always on, escalation is on by
	// default and an explicit `false` opts out.
	untrustedContent?: {
		escalate?: boolean;
	};
}

// MCP Server configuration with source tracking
export interface MCPServerConfig {
	name: string;
	transport: 'stdio' | 'websocket' | 'http';
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	timeout?: number;
	/**
	 * How long a tool call may wait for the server, in milliseconds. Defaults
	 * to the MCP SDK's 60 seconds; 0 means no limit.
	 */
	toolTimeout?: number;
	/**
	 * Restart the tool-call timer whenever the server reports progress, so a
	 * long call that keeps reporting is not cut off. Defaults to true.
	 */
	resetTimeoutOnProgress?: boolean;
	/** Period between MCP ping health checks, in milliseconds. */
	healthCheckInterval?: number;
	alwaysAllow?: string[];
	description?: string;
	tags?: string[];
	enabled?: boolean;
	// Optional source information for display purposes
	source?: 'project' | 'global' | 'env' | 'profile';
	// Pre-substitution credentials for validateMCPConfigSecurity. Env-var
	// references are expanded before runtime use, so the scanner must read
	// these raw copies or every $API_KEY looks hardcoded.
	rawEnv?: Record<string, string>;
	rawHeaders?: Record<string, string>;
}

// Tune configuration for runtime model tuning via /tune command.
// 'auto' resolves to one of the concrete profiles based on the active model
// (see inferToolProfile); the rest are fixed tool subsets.
export type ToolProfile = 'auto' | 'full' | 'minimal' | 'nano';

// OpenRouter reasoning options. Forwarded into the request body as
// `reasoning: { ... }`. See https://openrouter.ai/docs/use-cases/reasoning-tokens.
export interface OpenRouterReasoning {
	// OpenRouter supports `xhigh`, `high`, `medium`, `low`, `minimal`, and `none`.
	effort?: 'xhigh' | 'high' | 'medium' | 'low' | 'minimal' | 'none';
	max_tokens?: number;
	exclude?: boolean;
	enabled?: boolean;
}

// OpenRouter price/throughput/latency thresholds. Either a flat number
// (legacy form) or a per-percentile object — the live OpenRouter schema
// accepts both. See https://openrouter.ai/docs/guides/routing/provider-selection.
export interface OpenRouterPercentile {
	p50?: number;
	p75?: number;
	p90?: number;
	p99?: number;
}

// OpenRouter max_price block. All sub-fields are optional and expressed in
// USD per million tokens (prompt/completion) or per call (request/image).
export interface OpenRouterMaxPrice {
	prompt?: number;
	completion?: number;
	request?: number;
	image?: number;
}

// OpenRouter provider routing options. Forwarded as `provider: { ... }`.
// See https://openrouter.ai/docs/guides/routing/provider-selection.
export interface OpenRouterProviderRouting {
	order?: string[];
	allow_fallbacks?: boolean;
	require_parameters?: boolean;
	data_collection?: 'allow' | 'deny';
	only?: string[];
	ignore?: string[];
	quantizations?: string[];
	// Flat-string form is the common case; the object form lets you partition
	// the sort key across models for cross-model fallback scenarios.
	sort?:
		| 'price'
		| 'throughput'
		| 'latency'
		| {
				by: 'price' | 'throughput' | 'latency';
				partition?: 'model' | 'none';
		  };
	// Zero Data Retention enforcement.
	zdr?: boolean;
	// Skip providers that compress or transform the text in lossy ways.
	enforce_distillable_text?: boolean;
	max_price?: OpenRouterMaxPrice;
	preferred_min_throughput?: number | OpenRouterPercentile;
	preferred_max_latency?: number | OpenRouterPercentile;
}

// OpenRouter plugin entry. Replaces the legacy top-level `transforms` field.
// The most common use is `{ id: 'context-compression', engine: 'middle-out' }`,
// but the plugin set is open-ended so we accept any additional keys.
export interface OpenRouterPlugin {
	id: string;
	[key: string]: unknown;
}

// OpenRouter-specific request parameters. Merged into the request body via
// AI SDK providerOptions when the active provider is named "openrouter".
// Lives on `AIProviderConfig.openrouter` so the rules apply on every request
// regardless of whether the user has tune enabled.
export interface OpenRouterParameters {
	provider?: OpenRouterProviderRouting;
	reasoning?: OpenRouterReasoning;
	// Fallback model list. Tried in order if the primary model errors or is
	// unavailable. See https://openrouter.ai/docs/features/model-routing.
	models?: string[];
	// Pricing/latency tier. `flex` is cheaper / higher latency, `priority`
	// is more expensive / lower latency. There is no `auto` request value —
	// OpenRouter only reports `auto`/`default`/`standard` back in the response.
	// See https://openrouter.ai/docs/guides/features/service-tiers.
	service_tier?: 'flex' | 'priority';
	// Top-level routing toggle. Currently only `"fallback"` is documented.
	route?: 'fallback';
	// OpenRouter plugin pipeline (context compression, web, file parser, etc).
	// Replaces the deprecated top-level `transforms` field.
	plugins?: OpenRouterPlugin[];
	// Stable end-user identifier surfaced to upstream providers for abuse
	// tracking. Optional.
	user?: string;
	// Escape hatch for arbitrary OpenRouter body fields that don't have a
	// dedicated typed entry yet. Shallow-merged into the request body before
	// the typed fields above, so the typed fields win on key conflicts.
	extraBody?: Record<string, unknown>;
}

// Model parameters passed directly to AI SDK streamText/generateText
export interface ModelParameters {
	temperature?: number;
	topP?: number;
	topK?: number;
	maxTokens?: number;
	frequencyPenalty?: number;
	presencePenalty?: number;
	stop?: string[];
	// Reasoning controls. Applied as follows:
	//   chatgpt-codex (OpenAI Responses API): mapped to providerOptions.openai.
	//   openrouter: mapped to reasoning.effort in providerOptions.openrouter.
	//   anthropic: effort. google: thinkingLevel (Gemini 3) or thinkingBudget.
	//   github-copilot: providerOptions.openai. openai-compatible: sent as
	//   reasoning_effort.
	reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
	reasoningSummary?: 'auto' | 'concise' | 'detailed';
}

export type ToolMode = 'native' | 'xml' | 'json';

export interface TuneConfig {
	enabled: boolean;
	toolProfile: ToolProfile;
	aggressiveCompact: boolean;
	// 'native' uses the AI SDK's native tool calling. 'xml' and 'json' inject
	// tool definitions into the system prompt and parse them out of text.
	// Use getTuneToolMode() instead of reading this field directly so the
	// legacy `disableNativeTools` flag still works for old preference files.
	toolMode?: ToolMode;
	// @deprecated Use toolMode instead. Kept for backward compatibility with
	// preferences saved before tri-state mode existed; mapped at read time.
	disableNativeTools?: boolean;
	// When false, AGENTS.md is not appended to the system prompt. Defaults to true
	// when undefined to preserve historical behaviour.
	includeAgentsMd?: boolean;
	modelParameters?: ModelParameters;
	// On-demand MCP tool discovery to preserve context windows ('auto' | 'always' | 'disabled')
	mcpDiscovery?: 'auto' | 'always' | 'disabled';
}

/**
 * Resolves the active tool mode from a TuneConfig, applying the back-compat
 * mapping for legacy `disableNativeTools` flags.
 */
export function getTuneToolMode(tune: TuneConfig | undefined): ToolMode {
	if (!tune?.enabled) return 'native';
	if (tune.toolMode) return tune.toolMode;
	if (tune.disableNativeTools) return 'xml';
	return 'native';
}

export const TUNE_DEFAULTS: TuneConfig = {
	// Auto-profiling is on by default: large/cloud models resolve to 'full'
	// (no change), while small local models are automatically given the
	// slimmer 'minimal'/'nano' tool set. Users can override via /tune.
	enabled: true,
	toolProfile: 'auto',
	aggressiveCompact: false,
};

/**
 * Fallback project instruction filenames tried after AGENTS.md. Kept here so
 * both the prompt resolver and `config show` report the same built-in list.
 */
export const DEFAULT_INSTRUCTION_FILES: readonly string[] = [
	'CLAUDE.md',
	'GEMINI.md',
	'.github/copilot-instructions.md',
	'.cursorrules',
];

export interface VoiceConfig {
	enabled: boolean;
	activationMode: 'push-to-talk' | 'hands-free';
	voiceName?: string;
	sttBackend: 'local' | 'cloud';
	ttsBackend: 'local' | 'cloud';
}

export interface TrustedDirectoryRecord {
	path: string;
	fingerprint: string;
	/** `TRUST_FINGERPRINT_VERSION` when saved. Records without one are version 1. */
	fingerprintVersion?: number;
}

export interface UiPreferences {
	/**
	 * Maximum frames per second for Ink TUI rendering.
	 * Accepted integer values from 1 through 60. Defaults to 30.
	 */
	maxFps?: number;
}

export interface UserPreferences {
	clipboardMode?: 'auto' | 'system' | 'osc52';
	lastProvider?: string;
	lastModel?: string;
	providerModels?: {
		[key in string]?: string;
	};
	lastUpdateCheck?: number;
	/**
	 * Latest published version seen by the last successful update check, so
	 * the update banner keeps showing during the 24h throttle window.
	 */
	lastUpdateCheckLatestVersion?: string;
	selectedTheme?: ThemePreset;
	/**
	 * Theme whose palette colours syntax highlighting in code blocks, diffs, and
	 * file previews. Defaults to `selectedTheme`; set it only to give code a
	 * palette of its own. An unknown name falls back to `selectedTheme`.
	 */
	syntaxTheme?: ThemePreset;
	/**
	 * Directories the user has trusted. A string is an older entry that
	 * recorded only the path. A record also stores the fingerprint of what
	 * that folder will run (see `describeProjectTrust`).
	 */
	trustedDirectories?: Array<string | TrustedDirectoryRecord>;
	titleShape?: TitleShape;
	nanocoderShape?: NanocoderShape;
	tune?: TuneConfig;
	notifications?: NotificationsConfig;
	ciWatch?: CiWatchConfig;
	/**
	 * Namespaced settings (sessions, paste, ui) read from nanocoder-preferences.json
	 * by the loaders. Kept under `nanocoder` to match the on-disk shape the
	 * `loadSessionConfig` / `loadPasteConfig` loaders read.
	 */
	nanocoder?: {
		sessions?: {
			autoSave?: boolean;
			saveInterval?: number;
			maxSessions?: number;
			maxMessages?: number;
			retentionDays?: number;
			directory?: string;
			smartTitles?: boolean;
			titleModel?: string;
			titleProvider?: string;
		};
		paste?: PasteConfig;
		ui?: UiPreferences;
	};
	reasoningExpanded?: boolean;
	compactToolDisplay?: boolean;
	/** Show output on agent `execute_bash` cards, even in compact display. Default false. */
	showAgentBashOutput?: boolean;
	/**
	 * Show the per-response usage footer under each assistant message
	 * (provider-reported tokens + estimated cost). Defaults to true. When
	 * false the message ends after its content, with no footer line.
	 */
	showUsageFooter?: boolean;
	enablePromptScrubbing?: boolean;
	/** Whether semantic memory is active. Default true to preserve existing behavior. */
	semanticMemoryEnabled?: boolean;
	/** Max memories recalled into one prompt. Defaults and bounds live in project-context.ts. */
	semanticMemoryLimit?: number;
	/** Approximate token ceiling for the injected Project Context block. */
	semanticMemoryTokenBudget?: number;
	/**
	 * Interactive TUI screen mode. true (default): fullscreen on the
	 * alternate screen buffer with in-app scrolling (wheel / PgUp / PgDn).
	 * false: inline mode on the main screen — finished messages print into
	 * the terminal's native scrollback, so the terminal's own scrollbar,
	 * wheel, and search work, but the TUI cannot clip or re-layout old
	 * content. Also switchable per-run with the --no-alt-screen flag.
	 */
	alternateScreen?: boolean;
	/**
	 * Absolute project-root paths for which the one-time `--trust
	 * full-commit` security warning has already been shown and confirmed.
	 * Mirrors `trustedDirectories`'s shape/semantics: a list of
	 * already-confirmed targets, not a single global flag, since a user may
	 * run the daemon against several projects with different trust postures.
	 */
	fullCommitConfirmedProjects?: string[];
	/**
	 * Mouse reporting in alternate screen mode. true (default): the mouse wheel
	 * scrolls the chat viewport, and text selection needs Shift+drag (Option+drag
	 * in iTerm2). false: the terminal does not capture the mouse, so native text
	 * selection (double-click, drag) works directly and the wheel does nothing.
	 * Also switchable per-run with --mouse / --no-mouse flags.
	 */
	mouseReporting?: boolean;
	/**
	 * How the kitty keyboard protocol is negotiated at startup, which is what
	 * makes Shift+Enter distinguishable from Enter in terminals that implement
	 * it (kitty, WezTerm, Ghostty, foot, recent VS Code). 'auto' (default):
	 * query the terminal and enable the protocol only on an affirmative reply.
	 * 'enabled': switch the protocol on without asking — for a terminal that
	 * supports it but whose reply is lost across a transport (ssh, a
	 * container pty) that eats or echoes the query. 'disabled': never touch
	 * the protocol, for terminals or transports that print the query bytes
	 * instead of swallowing them.
	 */
	kittyKeyboardMode?: 'auto' | 'enabled' | 'disabled';
	/**
	 * "Boring" output mode. false (default): playful touches stay, e.g. the
	 * "Worked for a plucky 12s." completion note. true: progress text is
	 * strictly functional and the system prompt gains a section telling the
	 * model to be terse — no filler, no preamble, no celebratory wrap-ups.
	 */
	professionalTone?: boolean;
	voice?: VoiceConfig;
}
