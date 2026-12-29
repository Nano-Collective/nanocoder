/**
 * Centralized constants for the nanocoder codebase.
 * Naming convention: CATEGORY_DESCRIPTOR_UNIT (e.g., TIMEOUT_PROVIDER_MS)
 * MAX/MIN/DEFAULT always as prefix: MAX_CATEGORY_DESCRIPTOR
 */

// === TIMEOUTS (milliseconds) ===
export const TIMEOUT_PROVIDER_CONNECTION_MS = 5000;
export const TIMEOUT_LSP_VERIFICATION_MS = 5000;
export const TIMEOUT_LSP_SPAWN_VERIFICATION_MS = 2000;
export const TIMEOUT_OUTPUT_FLUSH_MS = 1000;
export const TIMEOUT_EXECUTION_MAX_MS = 300_000; // 5 minutes
export const TIMEOUT_WEB_SEARCH_MS = 10_000;
export const TIMEOUT_VSCODE_EXTENSION_SKIP_MS = 3000;
export const TIMEOUT_HTTP_HEADERS_MS = 10_000;
export const TIMEOUT_HTTP_BODY_MS = 30_000;
export const TIMEOUT_UPDATE_CHECK_MS = 10_000;
export const TIMEOUT_SOCKET_DEFAULT_MS = 120_000;
export const TIMEOUT_SOCKET_LOCAL_DEFAULT_MS = 600_000; // 10 minutes for local models (Ollama, etc.)
export const TIMEOUT_LSP_DIAGNOSTICS_MS = 5000;
// gh run view --log/--log-failed can be slow and the log itself huge; bound
// the fetch so a hung request doesn't hang the tool call indefinitely.
export const TIMEOUT_GH_LOG_MS = 60_000;
// Bound for quick `gh pr view`/`gh pr diff --name-only` metadata calls (used
// by `nanocoder verify`, a headless/unattended command) — shorter than
// TIMEOUT_GH_LOG_MS since these return small JSON/text payloads and should
// never legitimately take long; a hang here (auth prompt, network stall)
// should fail fast rather than block an unattended caller indefinitely.
export const TIMEOUT_GH_METADATA_MS = 30_000;
// Bound for `git push` (daemon auto-fix/full-commit): a network op that
// should never legitimately hang for an unattended background caller.
export const TIMEOUT_GIT_PUSH_MS = 60_000;
// `semgrep scan --config auto` can fetch/update its rule registry on first
// run, which is slower than a typical local scan.
export const TIMEOUT_SEMGREP_MS = 120_000;
// Ceiling for the daemon's auto-fix/full-commit one-shot fix subprocess
// (investigate + edit files + run tests/build + commit). Generous since it
// covers a full LLM-driven edit-and-verify loop, but bounded because
// BackpressureDispatcher's per-subscription in-flight cap would otherwise
// let one runaway attempt block all future ci.job.failed triggers for the
// builtin CI investigator.
export const TIMEOUT_CI_FIX_RUNNER_MS = 900_000; // 15 minutes
// Ceiling on the pricing lookup for the per-response usage footer: past
// this the message renders with token counts only rather than holding the
// streaming-to-static swap hostage to a cold models.dev fetch.
export const TIMEOUT_COST_LOOKUP_MS = 250;

// === PASTE DETECTION ===
export const PASTE_CHUNK_BASE_WINDOW_MS = 500;
export const PASTE_CHUNK_MAX_WINDOW_MS = 2000;
export const PASTE_RAPID_DETECTION_MS = 50;
export const PASTE_LARGE_CONTENT_THRESHOLD_CHARS = 150;
/**
 * Default threshold for single-line paste handling.
 * Pastes <= this character limit are inserted directly without placeholders.
 */
export const DEFAULT_SINGLE_LINE_PASTE_THRESHOLD = 800;

// === CACHE CONFIGURATION ===
export const CACHE_FILE_TTL_MS = 5000;
export const CACHE_MODELS_EXPIRATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const MAX_FILE_READ_RETRIES = 3;
export const MAX_FILE_CACHE_BYTES = 32 * 1024 * 1024; // 32 MB total cache budget
export const MAX_CACHEABLE_FILE_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB max size for an individual cached file

// === SESSION NAMES ===
export const MAX_SESSION_NAME_LENGTH = 100;

/**
 * Opening of the synthetic `role: 'user'` turn that carries `!bash` output to
 * the model. It is protocol, not a request, so title derivation skips it -
 * shared with the builder so the two cannot drift.
 */
export const BASH_OUTPUT_PREFIX = 'Bash command output:';
export const ARCHITECT_REVERT_NOTICE_PREFIX =
	'[The changes from your previous turn were reverted and are no longer on disk.';
export const COMPACTION_RETRY_NOTICE =
	'Context has been compacted. Please continue with the task.';

// === LIMITS ===
export const MAX_CHECKPOINT_FILES = 50;
// Bounds for opaque workspace snapshots around execute_bash (and other tools
// whose file changes are discovered by diffing the workspace). A workspace
// past any of these is skipped with a visible notice instead of slowing every
// command down.
export const MAX_OPAQUE_SNAPSHOT_FILES = 5000;
export const MAX_OPAQUE_SNAPSHOT_BYTES = 32 * 1024 * 1024;
export const OPAQUE_SNAPSHOT_TIMEOUT_MS = 5000;
// The daemon saves a checkpoint before every triggered run; only the newest
// ones are kept.
export const MAX_TRIGGER_CHECKPOINTS = 20;
export const MAX_TIMELINE_ENTRIES = 50;
export const MAX_TIMELINE_SESSIONS = 20;
export const MAX_TIMELINE_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_FIND_FILES_RESULTS = 100;
export const MAX_SEARCH_RESULTS = 100;
export const MAX_PROMPT_HISTORY_SIZE = 100;
export const MAX_WEB_SEARCH_RESULTS = 20;
export const MAX_WEB_SEARCH_QUERY_LENGTH = 500;

// === DEFAULTS ===
export const DEFAULT_FIND_FILES_RESULTS = 50;
export const DEFAULT_SEARCH_RESULTS = 30;
export const DEFAULT_WEB_SEARCH_RESULTS = 10;
export const DEFAULT_TERMINAL_WIDTH = 200;
export const DEFAULT_TERMINAL_COLUMNS = 80;

// === FILE READING ===
// Files at or below this size are returned in full. Larger files get a bounded
// preview so the first read still gives the model useful context.
export const FILE_READ_PREVIEW_THRESHOLD_LINES = 1500;
export const FILE_READ_PREVIEW_LINES = 250;

// === @-FILE MENTION INLINING (prompt-processor) ===
// Files at or under this many lines are inlined in full when @-mentioned.
// Larger files inline only a head preview plus a read_file hint, so a single
// mention can't flood the conversation (the contents otherwise persist in
// context on every subsequent turn).
export const FILE_MENTION_INLINE_MAX_LINES = 250;
export const FILE_MENTION_PREVIEW_LINES = 40;
export const MAX_DIRECTORY_ENTRIES = 200;
export const MAX_DIRECTORY_MENTION_DEPTH = 3;

export const CHARS_PER_TOKEN_ESTIMATE = 4;
export const MAX_LINE_LENGTH_CHARS = 10_000; // Lines longer than this are likely minified/binary
export const BINARY_DETECTION_CHUNK_CHARS = 8_000; // A NUL byte in this leading chunk marks a file as binary (git scans the first 8,000 bytes; this scans decoded characters)
export const EMPTY_CONTENT_MARKER = '[file is empty]';

// === TERMINAL AND UI ===
export const PATH_LENGTH_NARROW_TERMINAL = 30;
export const PATH_LENGTH_NORMAL_TERMINAL = 60;
export const WIZARD_ROW_CHROME_CHARS = 10;
export const MIN_PATH_BUDGET_CHARS = 10;

// Short, discoverable hints shown on the welcome screen and by `/tip`.
// Keep these aligned with the documented command and keyboard behaviour.
export const TIPS = [
	'Press Ctrl+J to add a new line without sending your prompt.',
	'Press Shift+Tab to cycle between development modes.',
	'Press Ctrl+O to toggle compact tool output.',
	'Run /expand to see one tool result in full.',
	'Press Ctrl+N to toggle expanded reasoning traces.',
	'Press Ctrl+R to reverse search prompt history.',
	'Use @ followed by a file path to add that file to context.',
	'Use /explorer to browse project files and add them to context.',
	'Run /checkpoint create before a risky refactor so you can restore it later.',
	'Run /plans to see plan-graph progress and which task is ready next.',
	'Run /compact --preview to inspect a context compression before applying it.',
	'Run /copy to copy the last assistant response to your clipboard.',
	'Run /usage to see how much of the current model context is in use.',
	'Run /model to switch providers or models without restarting your session.',
	'Paste an image with Ctrl+V when your selected model supports vision.',
] as const;

// === TOKEN THRESHOLDS (percentages - useChatHandler) ===
export const TOKEN_THRESHOLD_WARNING_PERCENT = 80;
export const TOKEN_THRESHOLD_CRITICAL_PERCENT = 95;

// === TOOL APPROVAL ===
// Non-interactive runs can't prompt, so a tool needing approval ends the run.
// The notice is display-only chrome, but `isNonInteractiveModeComplete` detects
// it by content to pick exit reason "tool-approval-required" — share the prefix
// so a reword can't silently break that exit path.
export const TOOL_APPROVAL_REQUIRED_PREFIX = 'Tool approval required for: ';

// Canonical string literal for the tool-approval-required outcome/exit-reason.
// Single source of truth — use this constant instead of a bare string in both
// PlainConversationOutcome.kind and NonInteractiveExitReason so that
// comparisons and grep patterns never diverge.
export const TOOL_APPROVAL_REQUIRED_KIND = 'tool-approval-required';

// === OUTPUT TRUNCATION ===
export const TRUNCATION_OUTPUT_LIMIT = 2000;
// Keep one unusually large tool response from dominating the model context.
// The cap is intentionally higher than the Bash preview limit so normal file
// reads and search results remain useful while unbounded tools stay bounded.
export const MAX_TOOL_RESULT_CHARS = 20_000;
// Per-file cap for AGENTS.md rules loaded into a prompt. A large nested file
// can otherwise consume a small model's context the moment its folder is read.
export const MAX_AGENTS_MD_FILE_CHARS = 32_000;
// Whole nested layer cap. Discovery can span a monorepo, and that section is
// re-sent on every request, so a dozen packages must not add up to an unbounded
// prompt. The closest files are kept when the budget is exceeded.
export const MAX_AGENTS_MD_NESTED_TOTAL_CHARS = 64_000;
export const TRUNCATION_DESCRIPTION_LENGTH = 100;
// Rows of tool output shown in the transcript; `/expand <n>` prints the rest.
export const TOOL_OUTPUT_DISPLAY_LINES = 20;

// === DELAYS ===
// How long a slash command that queued output waits before completing; see
// `completeCommand` in source/app/utils/command-dispatcher.ts for why.
export const DELAY_COMMAND_COMPLETE_MS = 100;

// === BASH EXECUTION ===
export const INTERVAL_BASH_PROGRESS_MS = 500;
export const BASH_OUTPUT_PREVIEW_LENGTH = 150;
export const TIMEOUT_BASH_DEFAULT_MS = 120_000;
// Per-stream budget. Foreground commands keep this much from the start plus a
// separate tail window, so a flood still ends with its useful summary; background
// jobs keep this much of the latest output instead, read via `bash_output`.
export const BASH_MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
// Tail window kept alongside the head cap for foreground commands. Comfortably
// larger than the most any consumer of the collected output asks for
// (MAX_TOOL_RESULT_CHARS), so a command's ending survives the later cut.
export const BASH_MAX_OUTPUT_TAIL_BYTES = 256 * 1024;
// How long execute_bash waits for a background job's first output before
// returning the job id. Long enough for a server to print its startup banner,
// short enough that the model is not blocked.
export const BASH_BACKGROUND_START_DELAY_MS = 1000;
// Completed background jobs are kept so their last output can still be read.
// Past this many, the oldest completed jobs are dropped.
export const BASH_BACKGROUND_MAX_RETAINED_JOBS = 20;
// How much of a job's retained stdout/stderr `/jobs <id>` shows. The tail is
// bounded independently of the model's `bash_output` cursor so inspection
// cannot flood the TUI or consume output the model still needs.
export const BASH_JOB_PEEK_OUTPUT_LIMIT = 2000;

// === FILE SCANNER ===
export const MAX_FILES_TO_SCAN = 1000;
export const MAX_DIRECTORY_DEPTH = 10;

// === LANGUAGE DETECTOR ===
export const MIN_LANGUAGE_PERCENTAGE = 5;
export const MAX_SECONDARY_LANGUAGES = 3;

// === USAGE CALCULATOR ===
export const TOKENS_PER_TOOL_ESTIMATE = 150;
// Per-tool JSON envelope the provider wraps each definition in (the `name`,
// `description`, `input_schema`/`parameters` keys and surrounding braces) that
// isn't part of the serialized name/description/schema we tokenize directly.
export const TOKENS_PER_TOOL_FRAMING = 12;
export const USAGE_SUCCESS_THRESHOLD_PERCENT = 70;
export const USAGE_ERROR_THRESHOLD_PERCENT = 90;

// === FILE AUTOCOMPLETE ===
export const CACHE_FILE_LIST_TTL_MS = 5000;

// === FETCH URL ===
export const MAX_URL_CONTENT_BYTES = 100_000; // ~100 KB

// === CLI RUN ===
// Most piped stdin `nanocoder run` will read into the prompt. Matches the
// fetch_url cap: ~25k tokens, enough for a large diff or test log without
// one pipe filling a small local model's context window.
//
// Counted in characters, not bytes: ~100 KB of ASCII, more for text that is not.
export const MAX_STDIN_PROMPT_CHARS = 100_000;

// === AI SDK ===
export const MAX_TOOL_STEPS = 10;
// Default for `nanocoder.retries.maxEmptyTurns` (see source/config/index.ts):
// how many consecutive empty assistant turns we'll auto-nudge through before
// surfacing an error. Some models (notably GPT-5 reasoning models) can produce
// reasoning-only turns; one or two retries usually clears it, but unbounded
// recursion would loop forever.
export const MAX_EMPTY_TURNS = 2;
// After hitting the empty-turn cap, mechanically compact the context and
// retry. This many compact-and-retry cycles are allowed before giving up.
export const MAX_COMPACT_RETRIES = 1;
// Default for `nanocoder.retries.maxMalformedRetries` (see
// source/config/index.ts): how many consecutive malformed-tool-call
// self-correction recursions we'll attempt before surfacing an error. Without
// this, a model stuck producing bad XML loops async and appends two messages
// per iteration until Node's heap exhausts (~1.4GB).
export const MAX_MALFORMED_RETRIES = 2;
// Default for `nanocoder.retries.maxRepeatedToolCalls` (see
// source/config/index.ts): how many times the model may emit the exact same
// tool call(s) on consecutive turns. Small models can get stuck re-issuing an
// identical failing call forever. Once the same signature repeats this many
// times in a row, interactive sessions pause and ask the user whether to stop
// or allow another window; non-interactive and headless runs, which have nobody
// to ask, stop with an actionable error.
export const MAX_REPEATED_TOOL_CALLS = 3;
// Default for `nanocoder.retries.maxCycleTurns` (see source/config/index.ts):
// how many turns of a repeating 2- or 3-call pattern are tolerated. A model
// that alternates two edits, or rotates three reads, never repeats the same
// signature twice in a row, so `maxRepeatedToolCalls` cannot see it. Six turns
// is three rounds of an A,B cycle or two of an A,B,C one.
export const MAX_CYCLE_TURNS = 6;
// Default for `nanocoder.retries.maxFailuresPerTarget`: how many times in a row
// the same tool may fail on the same path before the loop intervenes. Small
// models rewrite the arguments each time instead of re-reading the file, so the
// call signature differs and the repeat guard stays quiet.
export const MAX_FAILURES_PER_TARGET = 3;
// Default for `nanocoder.retries.maxTruncatedTurns` (see
// source/config/index.ts): how many consecutive content-only turns cut off at
// the provider's output-token limit we'll ask the model to continue through
// before giving up. A truncated turn carries no tool calls, so without this the
// headless loop reads it as "the model finished talking" and returns success
// with whatever fragment arrived — the failure mode that silently produced no
// output at all in runs whose entire deliverable was a tool call.
export const MAX_TRUNCATED_TURNS = 2;

// === MCP ===
export const TIMEOUT_MCP_DEFAULT_MS = 30_000;

// === CODEBASE ANALYSIS ===
export const THRESHOLD_LARGE_CODEBASE_FILES = 500;

// === COST SCORING ===
export const COST_SCORE_FREE = 9;
export const COST_SCORE_CHEAP = 7;
export const COST_SCORE_MODERATE = 5;
export const COST_SCORE_EXPENSIVE = 3;

// === FILE TAGGING ===
export const MAX_FILE_TAG_SIZE_BYTES = 512_000; // 512 KB
export const BINARY_FILE_EXTENSIONS = new Set([
	// Images
	'.gif',
	'.png',
	'.jpg',
	'.jpeg',
	'.ico',
	'.bmp',
	'.webp',
	'.svg',
	'.tiff',
	// Media
	'.mp3',
	'.mp4',
	'.mov',
	'.avi',
	'.wav',
	'.flac',
	'.ogg',
	'.webm',
	// Archives
	'.zip',
	'.tar',
	'.gz',
	'.rar',
	'.7z',
	// Executables
	'.exe',
	'.dll',
	'.so',
	'.dylib',
	'.wasm',
	// Documents
	'.pdf',
	'.doc',
	'.docx',
	'.xls',
	'.xlsx',
	'.ppt',
	'.pptx',
	// Fonts
	'.woff',
	'.woff2',
	'.ttf',
	'.otf',
	'.eot',
	// Other
	'.bin',
	'.dat',
	'.o',
	'.class',
	'.pyc',
]);

// === FILE EXPLORER ===
export const FILE_EXPLORER_VISIBLE_ITEMS = 15;
export const FILE_EXPLORER_TOKEN_WARNING_THRESHOLD = 10000;

// Map file extensions to highlight.js language names
export const FILE_EXTENSION_TO_LANGUAGE: Record<string, string> = {
	'.js': 'javascript',
	'.mjs': 'javascript',
	'.cjs': 'javascript',
	'.jsx': 'javascript',
	'.ts': 'typescript',
	'.tsx': 'typescript',
	'.mts': 'typescript',
	'.cts': 'typescript',
	'.json': 'json',
	'.md': 'markdown',
	'.py': 'python',
	'.rb': 'ruby',
	'.go': 'go',
	'.rs': 'rust',
	'.java': 'java',
	'.c': 'c',
	'.h': 'c',
	'.cpp': 'cpp',
	'.cc': 'cpp',
	'.hpp': 'cpp',
	'.cs': 'csharp',
	'.php': 'php',
	'.swift': 'swift',
	'.kt': 'kotlin',
	'.scala': 'scala',
	'.sh': 'bash',
	'.bash': 'bash',
	'.zsh': 'bash',
	'.fish': 'fish',
	'.yml': 'yaml',
	'.yaml': 'yaml',
	'.toml': 'ini',
	'.ini': 'ini',
	'.xml': 'xml',
	'.html': 'html',
	'.htm': 'html',
	'.css': 'css',
	'.scss': 'scss',
	'.sass': 'scss',
	'.less': 'less',
	'.sql': 'sql',
	'.graphql': 'graphql',
	'.gql': 'graphql',
	'.dockerfile': 'dockerfile',
	'.makefile': 'makefile',
	'.mk': 'makefile',
	'.lua': 'lua',
	'.r': 'r',
	'.pl': 'perl',
	'.ex': 'elixir',
	'.exs': 'elixir',
	'.erl': 'erlang',
	'.clj': 'clojure',
	'.hs': 'haskell',
	'.vim': 'vim',
	'.diff': 'diff',
	'.patch': 'diff',
};
