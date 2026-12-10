import {type ChildProcess, spawn} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {isAbsolute, relative, resolve, sep} from 'node:path';
import {StringDecoder} from 'node:string_decoder';

import {getAppConfig} from '@/config/index';
import {matchGlob, toPosixPath} from '@/events/event-router';
import {runPluginHooks} from '@/plugins/host';
import {getActiveSessionContext} from '@/services/session-context';
import {getProjectRoot, getSafeSessionCwd} from '@/services/session-cwd';
import {truncateToolResult} from '@/tools/runtime/truncate-tool-result';
import type {HookDefinition, HookEvent} from '@/types/config';
import type {ToolCall} from '@/types/core';
import {getKeyGeneratorSessionId} from '@/utils/key-generator';
import {notifyError} from '@/utils/message-queue-core';
import {signalProcessTree} from '@/utils/process-tree';

/** Ceiling on a single hook's runtime. Overridable per hook via `timeout`. */
const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

/**
 * `session-end` runs inside the shutdown manager's budget
 * (NANOCODER_DEFAULT_SHUTDOWN_TIMEOUT, 5s by default), shared with the session
 * autosave flush and the UI teardown. A 30s default would be unreachable there
 * — the process exits first — so this event defaults low enough to finish and
 * still leave the rest of the shutdown room to run.
 */
const SESSION_END_HOOK_TIMEOUT_MS = 2_000;

function defaultTimeoutFor(event: HookEvent): number {
	return event === 'session-end'
		? SESSION_END_HOOK_TIMEOUT_MS
		: DEFAULT_HOOK_TIMEOUT_MS;
}

/** Cap on captured stdout/stderr so a chatty hook can't blow up context. */
const MAX_HOOK_OUTPUT_CHARS = 16 * 1024;
/**
 * Cap on a json-io hook's stdout. A decision can carry a whole rewritten
 * `updatedInput` (a `write_file` body), and cutting it at the text cap would
 * turn the decision into unparseable text. Text taken from it is still held to
 * MAX_HOOK_OUTPUT_CHARS before it reaches the model.
 */
const MAX_HOOK_JSON_OUTPUT_CHARS = 4 * 1024 * 1024;
/** Keep hook context values below per-string OS launch limits. */
const MAX_HOOK_ENV_VALUE_CHARS =
	process.platform === 'win32' ? 8_191 : 16 * 1024;

/**
 * Everything a hook can be told about the moment it fired. Each populated
 * field becomes a `NANOCODER_*` environment variable for the hook command.
 */
export interface HookContext {
	toolName?: string;
	toolArgs?: Record<string, unknown>;
	toolResult?: string;
	prompt?: string;
	messageCount?: number;
	/**
	 * Paths the turn actually mutated, in the order they were first touched,
	 * as the model passed them. Only successful file-mutation tool calls
	 * contribute, so a refused or failed write never appears here. `turn-end`
	 * only.
	 */
	filesChanged?: string[];
	/** Name of the subagent that finished. `subagent-end` only. */
	subagentName?: string;
	/** Whether the subagent's delegated run completed without error. */
	subagentSuccess?: boolean;
}

export interface HookOutcome {
	/**
	 * True when a hook exited non-zero on a vetoing event (`pre-tool-use`,
	 * `user-prompt-submit`). Always false for observe-only events.
	 */
	blocked: boolean;
	/** Label + output of the hook that blocked, for the model and the user. */
	reason?: string;
	/** Combined stdout of the hooks that ran, trimmed. Empty when none wrote. */
	output: string;
	/**
	 * Observe-only hooks that exited non-zero, in config order. They are still
	 * logged for the user; `post-tool-use` also hands them to the model, since a
	 * failing linter or test run is the output most worth acting on.
	 */
	failures: HookFailure[];
	/**
	 * `pre-tool-use` only: a json-io hook returned `decision: "ask"`, so the
	 * call must go through the approval prompt whatever the mode says.
	 */
	askApproval?: boolean;
	/**
	 * `pre-tool-use` only: the tool arguments after json-io hooks replaced them
	 * with `updatedInput`. Unset when no hook rewrote them.
	 */
	updatedInput?: Record<string, unknown>;
}

export interface HookFailure {
	/** The hook's exit code. 0 when a json-io hook returned `decision: "block"`. */
	exitCode: number;
	/** stdout and stderr, trimmed and joined. Empty when the hook wrote nothing. */
	output: string;
}

/**
 * The `<hook-output>` block handed back to the model when a `turn-end` hook
 * exits non-zero.
 *
 * Each hook's captured output is already capped, but several failing hooks in
 * one event can still add up to more than the context budget for a tool result.
 * Re-truncate the joined envelope the same way `appendPostToolUseOutput` does
 * for `post-tool-use`; the tail (where runners print their summary) survives.
 */
export function buildTurnEndFeedback(failures: HookFailure[]): string {
	return truncateToolResult(
		failures
			.map(
				failure =>
					`<hook-output event="turn-end" exit="${failure.exitCode}">\n${
						failure.output || '(no output)'
					}\n</hook-output>`,
			)
			.join('\n\n'),
	);
}

/** Events where a non-zero exit vetoes the action instead of just logging. */
const VETOING_EVENTS: ReadonlySet<HookEvent> = new Set([
	'pre-tool-use',
	'user-prompt-submit',
]);

/**
 * Context gathered by `session-start` / `user-prompt-submit` hooks that has not
 * been handed to the model yet. Drained on the next prompt submission, so a
 * `git log -5` at session start reaches the model without the user typing
 * anything.
 */
let pendingContext: string[] = [];

/**
 * Bumped by /clear. Anything a hook was still producing when the conversation
 * was cleared belongs to the conversation that went away, so a late arrival
 * compares generations and drops itself rather than grafting onto the new one.
 */
let contextGeneration = 0;

/** The in-flight `session-start` run, so the first prompt can wait for it. */
let sessionStartRun: Promise<void> | null = null;

/** The shutdown-manager handler name both session surfaces register under. */
export const SESSION_END_HOOK_HANDLER = 'lifecycle-hooks:session-end';

export function addPendingHookContext(text: string): void {
	const trimmed = text.trim();
	if (trimmed) pendingContext.push(trimmed);
}

/**
 * Kick off the `session-start` hooks and buffer their output.
 *
 * Returns the run so a caller can wait for it. Init deliberately does not:
 * a slow `git log` must not hold up the UI. The wait happens at the point it
 * actually matters — draining the buffer for the first prompt — via
 * takePendingHookContext(), so a fast typist still gets the context on prompt
 * one rather than prompt two.
 */
export function beginSessionStartHooks(): Promise<void> {
	if (sessionStartRun) return sessionStartRun;

	const generation = contextGeneration;
	sessionStartRun = runLifecycleHooks('session-start').then(({output}) => {
		if (output && generation === contextGeneration) {
			addPendingHookContext(output);
		}
	});
	return sessionStartRun;
}

/**
 * Drain the buffer, letting an in-flight `session-start` finish first.
 * Returns '' when nothing is pending.
 */
export async function takePendingHookContext(): Promise<string> {
	if (sessionStartRun) await sessionStartRun;
	return drainPendingHookContext();
}

/** The synchronous drain, for callers that have already awaited session-start. */
export function drainPendingHookContext(): string {
	if (pendingContext.length === 0) return '';
	const joined = pendingContext.join('\n\n');
	pendingContext = [];
	return joined;
}

/** Test seam — also used by /clear to drop stale session-start context. */
export function clearPendingHookContext(): void {
	pendingContext = [];
	contextGeneration++;
}

/** Test seam: forget the in-flight session-start run between test cases. */
export function resetSessionStartHooks(): void {
	sessionStartRun = null;
}

export function getConfiguredHooks(event: HookEvent): HookDefinition[] {
	return getAppConfig().hooks?.[event] ?? [];
}

/**
 * Tool calls whose `pre-tool-use` hooks have already run and passed.
 *
 * The gate is applied at more than one layer on purpose: the interactive TUI
 * gates before it renders a confirmation prompt (so a vetoed tool never asks
 * the user to approve something that is about to be refused), while
 * processToolUse, the streaming bash path, and the subagent loop each gate at
 * the execution boundary so no surface can reach a handler ungated. Keyed on
 * the tool-call object rather than its id, because ids are provider-supplied
 * and not guaranteed unique; a WeakSet also means nothing has to be cleaned up
 * when the turn ends.
 */
const gatedToolCalls = new WeakSet<ToolCall>();

/** Tool calls a json-io `pre-tool-use` hook sent to the approval prompt. */
const approvalRequestedToolCalls = new WeakSet<ToolCall>();

/**
 * Run the `pre-tool-use` hooks for one tool call, at most once per call
 * however many layers ask.
 *
 * Hooks have side effects — an audit-log hook must record one line per tool
 * call, not one per layer that happens to check — so the second and later
 * callers for the same tool call get a pass without re-running anything.
 *
 * When a json-io hook returns `updatedInput`, the call's arguments are
 * replaced in place. Every layer after this one (the approval decision, the
 * confirmation prompt, the handler's schema check and validator) reads the
 * rewritten arguments from the tool call, so none of them can see the
 * original input by mistake.
 */
export async function runPreToolUseGate(
	toolCall: ToolCall,
	toolArgs: Record<string, unknown>,
): Promise<HookOutcome> {
	if (gatedToolCalls.has(toolCall)) {
		return {blocked: false, output: '', failures: []};
	}

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: toolCall.function.name,
		toolArgs,
	});
	// Only a pass is recorded. A veto short-circuits the call entirely, so
	// there is no later layer left to suppress.
	if (!outcome.blocked) {
		gatedToolCalls.add(toolCall);
		if (outcome.updatedInput) {
			toolCall.function.arguments = outcome.updatedInput;
		}
		if (outcome.askApproval) approvalRequestedToolCalls.add(toolCall);
	}
	return outcome;
}

/**
 * True when a json-io `pre-tool-use` hook returned `decision: "ask"` for this
 * call. Approval sites OR this with the mode's own decision, so the prompt
 * appears even in auto-accept and yolo.
 */
export function hookRequestedApproval(toolCall: ToolCall): boolean {
	return approvalRequestedToolCalls.has(toolCall);
}

/**
 * Run the `post-tool-use` hooks for one tool call and fold their output into
 * the result the model reads, so a formatter's output (or a linter's complaint)
 * lands on the same turn instead of a turn later. A hook that fails is folded
 * in too, tagged with its exit code. Shared by every execution path so the tag
 * the model sees is identical whichever one ran the tool.
 */
export async function appendPostToolUseOutput(
	toolName: string,
	toolArgs: Record<string, unknown>,
	content: string,
): Promise<string> {
	const {output, failures} = await runLifecycleHooks('post-tool-use', {
		toolName,
		toolArgs,
		toolResult: content,
	});
	if (!output && failures.length === 0) return content;

	const blocks: string[] = [];
	if (output) {
		blocks.push(
			`<hook-output event="post-tool-use">\n${output}\n</hook-output>`,
		);
	}
	// A failing hook is still observe-only — the tool itself succeeded — but its
	// output is what the model most needs to see, so it is forwarded with the
	// exit code rather than only logged for the user.
	for (const failure of failures) {
		blocks.push(
			`<hook-output event="post-tool-use" exit="${failure.exitCode}">\n${
				failure.output || '(no output)'
			}\n</hook-output>`,
		);
	}

	// Re-truncate the joined result. The caller already capped `content`, so
	// appending here without this could push a result past the cap by up to
	// MAX_HOOK_OUTPUT_CHARS — the cap exists to protect the context window, and
	// a chatty hook must not be the thing that breaches it.
	//
	// Failure blocks go last on purpose: truncateToolResult elides the middle
	// and gives the larger share to the tail, so a long tool result or a
	// chatty passing hook is cut before a failure is. Only a failure longer
	// than the tail budget loses anything, and then it keeps its end, which
	// is where test runners and linters print their summary.
	return truncateToolResult(`${content}\n\n${blocks.join('\n\n')}`);
}

/** Human-readable label for transcripts and error messages. */
function hookLabel(hook: HookDefinition): string {
	return hook.name ?? hook.command;
}

/**
 * Whether a hook is in scope for the moment that fired.
 *
 * A tool-scoped hook with no `matchTools` applies to every tool; otherwise the
 * tool name must be listed. `matchPaths` then narrows by the tool's relevant
 * file paths. Non-tool events have neither a tool nor a file, so both filters
 * are ignored there — matching how `matchTools` has always behaved.
 *
 * The asymmetry between the two is deliberate: a missing `matchTools` widens
 * to every tool, but a `matchPaths` that cannot be evaluated *excludes*. A hook
 * scoped to `**\/*.ts` is asking a question about files, so firing it for
 * `execute_bash` — which has no file — would be the wrong answer, not a
 * permissive one.
 */
function copyMoveDestination(context: HookContext): string | undefined {
	const args = context.toolArgs;
	if (
		context.toolName !== 'file_op' ||
		(args?.operation !== 'copy' && args?.operation !== 'move')
	) {
		return undefined;
	}
	const {destination} = args;
	return typeof destination === 'string' && destination !== ''
		? destination
		: undefined;
}

function appliesTo(
	hook: HookDefinition,
	context: HookContext,
	event: HookEvent,
): boolean {
	const {toolName} = context;
	if (hook.matchTools && toolName && !hook.matchTools.includes(toolName)) {
		return false;
	}

	// Non-tool event: no file exists to match, so path scoping does not apply.
	const {matchPaths} = hook;
	if (!matchPaths || !toolName) return true;

	const filePath = getToolFileArg(context.toolArgs);
	const paths = filePath ? [filePath] : [];
	// Only a veto needs the destination. A post-tool-use hook still gets the
	// source in NANOCODER_FILE, so matching it on the destination would run a
	// formatter scoped to src/** on a file outside src/.
	const destination =
		event === 'pre-tool-use' ? copyMoveDestination(context) : undefined;
	if (destination) paths.push(destination);

	return paths.some(path => matchesAnyPath(matchPaths, path));
}

/**
 * Match a tool's file argument against a hook's globs.
 *
 * Globs are project-relative, but the model writes the path however it likes:
 * `src/a.ts`, `./src/a.ts`, an absolute path, or `a.ts` after a `cd src`. So
 * the path is resolved the way the file tools resolve it (against the session
 * cwd) and matched as the project-relative path, plus the absolute one for
 * patterns written that way. Matching the raw string let a path-scoped
 * pre-tool-use veto on `src/**` silently miss `./src/a.ts` and, after `cd src`,
 * `a.ts`: the same file.
 */
function matchesAnyPath(patterns: string[], filePath: string): boolean {
	const absPath = resolve(getSafeSessionCwd(), filePath);
	const candidates = [toPosixPath(absPath)];
	for (const root of projectRootSpellings()) {
		const relativePath = relative(root, absPath);
		// Skip a path that escapes the root: `../` segments cannot usefully be
		// matched against project-relative globs. On Windows another drive gives
		// back an absolute path.
		if (
			relativePath &&
			relativePath !== '..' &&
			!relativePath.startsWith(`..${sep}`) &&
			!isAbsolute(relativePath)
		) {
			candidates.push(toPosixPath(relativePath));
		}
	}

	return patterns.some(pattern =>
		candidates.some(candidate => matchGlob(pattern, candidate)),
	);
}

/**
 * The project root as configured and as the filesystem spells it. The session
 * cwd comes from `pwd -P`, so after a `cd` it is the physical path, while the
 * root may have been opened through a symlink (`/tmp` -> `/private/tmp`).
 */
function projectRootSpellings(): string[] {
	const root = getProjectRoot();
	try {
		const real = realpathSync(root);
		return real === root ? [root] : [root, real];
	} catch {
		return [root];
	}
}

/**
 * The file a tool acted on, when it has one, exactly as the model wrote it.
 * Every file tool names the argument `path`; `file_path` / `filePath` are
 * accepted because weaker models emit them and the formatters already
 * tolerate both. Not to be confused with `resolveFilePath` in
 * `@/utils/fs/path-validation`, which resolves and containment-checks a path.
 */
export function getToolFileArg(
	args?: Record<string, unknown>,
): string | undefined {
	for (const key of ['path', 'file_path', 'filePath']) {
		const value = args?.[key];
		if (typeof value === 'string' && value !== '') return value;
	}
	return undefined;
}

function truncateHookArgumentValues(
	value: unknown,
	maxValueSize: number,
): unknown {
	if (typeof value === 'string') {
		return truncateHookEnvValue(value, maxValueSize);
	}
	if (Array.isArray(value)) {
		return value
			.slice(0, maxValueSize)
			.map(item => truncateHookArgumentValues(item, maxValueSize));
	}
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				truncateHookArgumentValues(item, maxValueSize),
			]),
		);
	}
	return value;
}

function serializeHookToolArgs(args: Record<string, unknown>): {
	serialized: string | undefined;
	truncated: boolean;
} {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(args);
	} catch {
		return {serialized: undefined, truncated: false};
	}
	if (
		serialized === undefined ||
		serialized.length <= MAX_HOOK_ENV_VALUE_CHARS
	) {
		return {serialized, truncated: false};
	}

	const parsed = JSON.parse(serialized) as unknown;
	let lower = 0;
	let upper = MAX_HOOK_ENV_VALUE_CHARS;
	let bounded: string | undefined;
	while (lower <= upper) {
		const maxValueSize = Math.floor((lower + upper) / 2);
		const candidate = JSON.stringify(
			truncateHookArgumentValues(parsed, maxValueSize),
		);
		if (
			candidate !== undefined &&
			candidate.length <= MAX_HOOK_ENV_VALUE_CHARS
		) {
			bounded = candidate;
			lower = maxValueSize + 1;
		} else {
			upper = maxValueSize - 1;
		}
	}
	// If the keys and non-string structure alone exceed the cap, omit the args.
	return {serialized: bounded, truncated: true};
}

function buildEnv(
	event: HookEvent,
	context: HookContext,
	cwd: string,
): NodeJS.ProcessEnv {
	let contextTruncated = false;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		NANOCODER_HOOK_EVENT: event,
		// Where the hook itself runs (the project root).
		NANOCODER_CWD: cwd,
		// Where the agent's shell currently is, which a `cd` in execute_bash
		// moves. Hooks that need to act on the model's location read this.
		NANOCODER_SESSION_CWD: getSafeSessionCwd(),
		// The session id — stable for the life of the session and rebased by
		// /clear and /resume, so a hook can key a log or a cache on it. In ACP
		// it is the id of the session the hook runs for.
		NANOCODER_SESSION_ID:
			getActiveSessionContext()?.sessionId ?? getKeyGeneratorSessionId(),
	};
	for (const key of [
		'NANOCODER_TOOL_NAME',
		'NANOCODER_TOOL_ARGS',
		'NANOCODER_FILE',
		'NANOCODER_DESTINATION',
		'NANOCODER_COMMAND',
		'NANOCODER_TOOL_RESULT',
		'NANOCODER_PROMPT',
		'NANOCODER_MESSAGE_COUNT',
		'NANOCODER_FILES_CHANGED',
		'NANOCODER_FILES_CHANGED_JSON',
		'NANOCODER_SUBAGENT_NAME',
		'NANOCODER_SUBAGENT_SUCCESS',
		'NANOCODER_HOOK_CONTEXT_TRUNCATED',
	] as const) {
		delete env[key];
	}

	if (context.toolName) {
		contextTruncated ||= context.toolName.length > MAX_HOOK_ENV_VALUE_CHARS;
		env.NANOCODER_TOOL_NAME = truncateHookEnvValue(context.toolName);
	}
	if (context.toolArgs) {
		const toolArgs = serializeHookToolArgs(context.toolArgs);
		if (toolArgs.serialized !== undefined) {
			env.NANOCODER_TOOL_ARGS = toolArgs.serialized;
		}
		contextTruncated = contextTruncated || toolArgs.truncated;
		const filePath = getToolFileArg(context.toolArgs);
		if (filePath) {
			contextTruncated =
				contextTruncated || filePath.length > MAX_HOOK_ENV_VALUE_CHARS;
			env.NANOCODER_FILE = truncateHookEnvValue(filePath);
		}
		const destination = copyMoveDestination(context);
		if (destination) {
			contextTruncated =
				contextTruncated || destination.length > MAX_HOOK_ENV_VALUE_CHARS;
			env.NANOCODER_DESTINATION = truncateHookEnvValue(destination);
		}
		const command = context.toolArgs.command;
		if (typeof command === 'string') {
			contextTruncated =
				contextTruncated || command.length > MAX_HOOK_ENV_VALUE_CHARS;
			env.NANOCODER_COMMAND = truncateHookEnvValue(command);
		}
	}
	if (context.toolResult !== undefined) {
		const maxToolResultChars = Math.min(
			MAX_HOOK_OUTPUT_CHARS,
			MAX_HOOK_ENV_VALUE_CHARS,
		);
		contextTruncated ||= context.toolResult.length > maxToolResultChars;
		env.NANOCODER_TOOL_RESULT = sliceWholeCharacters(
			context.toolResult,
			maxToolResultChars,
		);
	}
	if (context.prompt !== undefined) {
		contextTruncated =
			contextTruncated || context.prompt.length > MAX_HOOK_ENV_VALUE_CHARS;
		env.NANOCODER_PROMPT = truncateHookEnvValue(context.prompt);
	}
	if (context.messageCount !== undefined) {
		env.NANOCODER_MESSAGE_COUNT = String(context.messageCount);
	}
	if (context.filesChanged) {
		// Newline-separated, so a hook can `while read -r f` without a JSON
		// parser. Empty means "the turn changed no files"; the variable is
		// still set so a hook can tell that apart from "not a turn-end event".
		// A path can itself contain a newline, which makes this form ambiguous;
		// the JSON companion below is the lossless spelling for that case.
		const files = context.filesChanged.join('\n');
		contextTruncated ||= files.length > MAX_HOOK_ENV_VALUE_CHARS;
		env.NANOCODER_FILES_CHANGED = truncateHookEnvValue(files);
		const filesJson = JSON.stringify(context.filesChanged);
		if (filesJson.length <= MAX_HOOK_ENV_VALUE_CHARS) {
			env.NANOCODER_FILES_CHANGED_JSON = filesJson;
		} else {
			// Truncated JSON would no longer parse, so omit it rather than hand
			// the hook a value it cannot decode. The flag below reports the loss.
			contextTruncated = true;
		}
	}
	if (context.subagentName !== undefined) {
		contextTruncated ||= context.subagentName.length > MAX_HOOK_ENV_VALUE_CHARS;
		env.NANOCODER_SUBAGENT_NAME = truncateHookEnvValue(context.subagentName);
	}
	if (context.subagentSuccess !== undefined) {
		env.NANOCODER_SUBAGENT_SUCCESS = context.subagentSuccess ? 'true' : 'false';
	}
	if (contextTruncated) env.NANOCODER_HOOK_CONTEXT_TRUNCATED = 'true';

	return env;
}

function truncateHookEnvValue(
	value: string,
	maxChars = MAX_HOOK_ENV_VALUE_CHARS,
): string {
	return sliceWholeCharacters(truncateToolResult(value, maxChars), maxChars);
}

/**
 * The stdin payload for a json-io hook: the same context as the env vars, but
 * whole. Env vars are capped by OS launch limits; stdin is not, so a guard
 * script can see every byte of a large `write_file` body.
 */
function buildHookPayload(
	event: HookEvent,
	context: HookContext,
	env: NodeJS.ProcessEnv,
): string {
	const payload = {
		event,
		sessionId: env.NANOCODER_SESSION_ID,
		cwd: env.NANOCODER_CWD,
		sessionCwd: env.NANOCODER_SESSION_CWD,
		toolName: context.toolName,
		toolArgs: context.toolArgs,
		toolResult: context.toolResult,
		prompt: context.prompt,
		messageCount: context.messageCount,
		filesChanged: context.filesChanged,
		subagentName: context.subagentName,
		subagentSuccess: context.subagentSuccess,
	};
	try {
		return JSON.stringify(payload);
	} catch {
		// Unserialisable args (a cycle) cannot reach the hook as JSON. Send the
		// rest and let the hook see that `toolArgs` is missing.
		return JSON.stringify({...payload, toolArgs: undefined});
	}
}

/** What a json-io hook may print on stdout. Every field is optional. */
export interface HookDecision {
	decision?: unknown;
	reason?: unknown;
	updatedInput?: unknown;
	additionalContext?: unknown;
}

/**
 * Read a json-io hook's stdout as a decision. Returns undefined when stdout is
 * not a JSON object, so plain-text output keeps working as it does today.
 */
export function parseHookDecision(stdout: string): HookDecision | undefined {
	const text = stdout.trim();
	if (!text.startsWith('{')) return undefined;
	try {
		const value: unknown = JSON.parse(text);
		return isPlainObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Decision values each event accepts. Anything else blocks a vetoing event, and is logged and ignored elsewhere. */
const DECISIONS_BY_EVENT: Partial<Record<HookEvent, ReadonlySet<string>>> = {
	'pre-tool-use': new Set(['allow', 'ask', 'deny', 'block']),
	'user-prompt-submit': new Set(['allow', 'deny', 'block']),
	'turn-end': new Set(['allow', 'block']),
};

export interface HookRun {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	/** Set when the hook never produced a usable exit code (spawn error/timeout). */
	failure?: string;
	/** True when the hook process never started. */
	failedToStart?: boolean;
}

/** Grace period between a hook's SIGTERM and the SIGKILL that follows it. */
const HOOK_SIGKILL_GRACE_MS = 1_000;

/**
 * Terminate a timed-out hook, escalating if it refuses to go.
 *
 * SIGTERM alone is a request. A hook that traps it, or that blocks in an
 * uninterruptible call, simply survives its own timeout — which is exactly
 * what the detached spawn above exists to prevent. Mirrors the escalation
 * `custom-tools/handler.ts` added in #1141.
 *
 * The escalation timer is deliberately never cancelled: unlike a single
 * process, the shell exiting does not mean its group is empty, and reaping a
 * descendant that ignored SIGTERM is the whole point. Firing against a group
 * that has already gone is harmless — `signalProcessTree` swallows the ESRCH —
 * and it is unref'd so it can never hold the process open.
 */
function killHookTree(proc: ChildProcess): void {
	if (proc.pid === undefined) return;

	// Drop our end of the pipes first so a detached grandchild that inherited
	// them cannot keep them readable.
	proc.stdout?.destroy();
	proc.stderr?.destroy();

	signalProcessTree(proc, 'SIGTERM');

	if (process.platform === 'win32') return;
	setTimeout(() => {
		signalProcessTree(proc, 'SIGKILL');
	}, HOOK_SIGKILL_GRACE_MS).unref();
}

/**
 * Slice to at most `max` UTF-16 code units without splitting a surrogate
 * pair, which would leave a lone half that renders as a replacement
 * character.
 */
function sliceWholeCharacters(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const last = cut.charCodeAt(cut.length - 1);
	// A high surrogate at the end has lost its pair to the cut.
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * Accumulate one stream's text, bounded by `MAX_HOOK_OUTPUT_CHARS`.
 *
 * Chunks arrive split wherever the pipe happened to break, which can be
 * mid-character; decoding each one on its own turns both halves of a
 * multi-byte sequence into U+FFFD. A `StringDecoder` holds an incomplete
 * tail back until the rest arrives. This matters because hook output is not
 * cosmetic: `pre-tool-use` and `user-prompt-submit` stdout goes back to the
 * model as the reason an action was denied, and `post-tool-use` output is
 * folded into the tool result.
 *
 * Deliberately not `utils/stream-collector.ts`, which the bash executor and
 * custom tools share: that one budgets in bytes and appends a truncation
 * marker, where a hook budgets in characters (the cap exists to protect the
 * context window) and truncates silently. Sharing it would change both of
 * those user-visible behaviours to fix a decoding bug.
 */
function makeHookCapture(maxChars = MAX_HOOK_OUTPUT_CHARS): {
	write: (current: string, chunk: Buffer) => string;
	end: (current: string) => string;
} {
	const decoder = new StringDecoder('utf8');
	const append = (current: string, text: string): string => {
		const remaining = maxChars - current.length;
		if (remaining <= 0 || !text) return current;
		return current + sliceWholeCharacters(text, remaining);
	};
	return {
		write: (current, chunk) => append(current, decoder.write(chunk)),
		end: current => append(current, decoder.end()),
	};
}

/**
 * Variables a command may reference by POSIX name (`$FILE`, `${FILE}`) and
 * still have expanded under cmd.exe. Only path-valued variables qualify: a
 * Windows path cannot contain `"`, so once wrapped in double quotes cmd.exe
 * treats every other character in it (`&`, `|`, `^`, `%`...) as literal.
 * Free-text variables like `NANOCODER_TOOL_ARGS` or `NANOCODER_PROMPT` can
 * hold a `"` and are deliberately left out — reference them as `%VAR%` from a
 * script, never inline.
 */
const CMD_PATH_VARIABLES: ReadonlySet<string> = new Set([
	'FILE',
	'NANOCODER_FILE',
	'NANOCODER_DESTINATION',
	'NANOCODER_CWD',
	'NANOCODER_SESSION_CWD',
]);

/** True when a value would end a quoted cmd.exe argument or the command line. */
function isUnsafeCmdPath(value: string): boolean {
	return /["\r\n]/.test(value) || value.includes('\0');
}

const POSIX_VARIABLE_REFERENCE =
	/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/;

/**
 * Translate the documented `$FILE` / `$NANOCODER_FILE` references in a hook or
 * formatter command into cmd.exe's `%FILE%` form on Windows, where `cmd.exe`
 * does not expand `$VAR` and the command would otherwise receive the literal
 * text `$FILE` (#1688). Other platforms get the command back unchanged.
 *
 * This only rewrites how the config-authored command NAMES a variable; the
 * value still travels through `env` and is expanded by cmd.exe itself, so the
 * invariant in runHookCommand holds — no model-influenced value is spliced
 * into the command string. A reference outside double quotes is emitted
 * quoted (`"%FILE%"`) so a path containing `&` stays one literal argument.
 * A value that cmd.exe cannot hold literally inside quotes (a `"`, a line
 * break or a null byte) is refused rather than run.
 */
export function toPlatformHookCommand(
	command: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): {command: string} | {failure: string} {
	if (platform !== 'win32' || !command.includes('$')) return {command};

	let out = '';
	let inQuotes = false;
	for (let i = 0; i < command.length; i++) {
		const char = command[i];
		if (char === '"') {
			inQuotes = !inQuotes;
			out += char;
			continue;
		}
		// Outside quotes `^` escapes the next character, so `^"` does not open a
		// quoted region. Inside quotes cmd.exe treats `^` literally.
		if (char === '^' && !inQuotes && i + 1 < command.length) {
			out += char + command[i + 1];
			i++;
			continue;
		}
		if (char === '$') {
			const match = POSIX_VARIABLE_REFERENCE.exec(command.slice(i));
			const name = match?.[1] ?? match?.[2];
			if (match && name && CMD_PATH_VARIABLES.has(name)) {
				const value = env[name];
				if (value && isUnsafeCmdPath(value)) {
					return {
						failure: `$${name} contains a character cmd.exe cannot quote safely`,
					};
				}
				// An unset variable expands to nothing, as it does under sh; cmd.exe
				// would otherwise leave the literal `%NAME%` behind.
				if (value) {
					// A closing quote right after a trailing backslash is read by most
					// programs' argument parser as an escaped quote, so `"C:\proj\" next`
					// reaches the program as the single argument `C:\proj" next`. That
					// happens for a drive root such as `C:\`. `\.` names the same
					// directory and keeps the quote a quote.
					const closesQuote = !inQuotes || command[i + match[0].length] === '"';
					const suffix = value.endsWith('\\') && closesQuote ? '.' : '';
					out += inQuotes ? `%${name}%${suffix}` : `"%${name}%${suffix}"`;
				}
				i += match[0].length - 1;
				continue;
			}
		}
		out += char;
	}
	return {command: out};
}

/**
 * Run one hook command to completion. Never rejects: a spawn failure or a
 * timeout resolves with `failure` set and no exit code. Vetoing events fail
 * closed if the process could not start; a timeout is logged and skipped.
 */
export function runHookCommand(
	hook: HookDefinition,
	env: NodeJS.ProcessEnv,
	cwd: string,
	defaultTimeoutMs: number,
	signal?: AbortSignal,
	/** Written to the hook's stdin, then closed. Omitted means no stdin. */
	input?: string,
): Promise<HookRun> {
	const prepared = toPlatformHookCommand(hook.command, env);
	if ('failure' in prepared) {
		return Promise.resolve({
			exitCode: null,
			stdout: '',
			stderr: '',
			failure: prepared.failure,
			failedToStart: true,
		});
	}
	const command = prepared.command;
	if (signal?.aborted) {
		return Promise.resolve({
			exitCode: null,
			stdout: '',
			stderr: '',
			failure: 'cancelled',
		});
	}
	return new Promise<HookRun>(resolve => {
		let settled = false;
		const finish = (run: HookRun) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve(run);
		};
		// Escape must not leave the user staring at a hook that is still
		// sleeping off its 30s timeout. Kill the same process tree the timeout
		// kills and settle immediately; callers check the signal before acting
		// on the result, so no failure is fed back to the model.
		const onAbort = () => {
			killHookTree(proc);
			finish({
				exitCode: null,
				stdout,
				stderr,
				failure: 'cancelled',
			});
		};
		signal?.addEventListener('abort', onAbort, {once: true});

		let stdout = '';
		let stderr = '';
		// A json-io hook's stdout may hold a whole rewritten input, so it gets
		// the larger cap; see MAX_HOOK_JSON_OUTPUT_CHARS.
		const stdoutCapture = makeHookCapture(
			input === undefined ? MAX_HOOK_OUTPUT_CHARS : MAX_HOOK_JSON_OUTPUT_CHARS,
		);
		const stderrCapture = makeHookCapture();

		// `shell: true` runs the command through `sh -c` / `cmd.exe /d /s /c`
		// with the platform's own quoting rules, so a hook body with quotes in
		// it survives on Windows as well as POSIX.
		//
		// Running a shell IS the feature: a hook is defined as a shell command,
		// the same way an `mcpServers` entry is defined as a command to spawn,
		// and both are read from the same project-local `agents.config.json`
		// behind the same directory-trust prompt.
		//
		// The invariant that keeps this safe — DO NOT BREAK IT: `hook.command`
		// is the ONLY value that reaches the shell. Everything the model
		// influences (tool arguments, file paths, bash commands, tool results,
		// prompts) is handed over through `env` in buildEnv() and is never
		// interpolated into the command string, so a model-chosen path like
		// `a.ts; rm -rf /` is inert here. Adding a template literal to this
		// line would turn a config string into an injection sink.
		// `command` is `hook.command` with, on Windows only, its `$FILE`-style
		// references renamed to `%FILE%` by toPlatformHookCommand — still
		// nothing but config text.
		//
		// `detached` puts the shell in its own process group on POSIX so the
		// timeout below can signal the group rather than just `sh`. Without it a
		// compound command (`a && b`, a pipeline) leaves its grandchildren
		// running after the agent has moved on. Windows has no process groups to
		// detach into, and `detached` there spawns a new console window, so it
		// stays off and the taskkill path below does the reaping instead.
		// nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true, javascript.lang.security.detect-child-process.detect-child-process
		const proc = spawn(command, {
			cwd,
			env,
			shell: true,
			detached: process.platform !== 'win32',
			windowsHide: true,
			// Only a json-io hook gets stdin, and it is closed right after the
			// payload. Every other hook gets EOF immediately: a piped stdin that is
			// never closed makes a command that reads input (`cat`, `jq`, a
			// formatter run without a file argument) block until the timeout
			// kills it.
			stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
		});
		if (input !== undefined && proc.stdin) {
			// A hook that exits without reading its stdin closes the pipe under
			// us. That EPIPE is the hook's choice, not a failure.
			proc.stdin.on('error', () => {});
			proc.stdin.end(input);
		}

		const timeoutMs = hook.timeout ?? defaultTimeoutMs;
		const timer = setTimeout(() => {
			killHookTree(proc);
			finish({
				exitCode: null,
				stdout,
				stderr,
				failure: `timed out after ${timeoutMs}ms`,
			});
		}, timeoutMs);
		timer.unref();

		proc.stdout?.on('data', (chunk: Buffer) => {
			stdout = stdoutCapture.write(stdout, chunk);
		});
		proc.stderr?.on('data', (chunk: Buffer) => {
			stderr = stderrCapture.write(stderr, chunk);
		});

		proc.on('error', (error: Error) => {
			finish({
				exitCode: null,
				stdout,
				stderr,
				failure: error.message,
				failedToStart: true,
			});
		});
		proc.on('close', (code: number | null) => {
			// Release whatever the decoders are still holding back. Without this
			// a stream ending on an incomplete sequence silently drops its last
			// character.
			stdout = stdoutCapture.end(stdout);
			stderr = stderrCapture.end(stderr);
			finish({exitCode: code, stdout, stderr});
		});
	});
}

/**
 * Run every hook configured for `event`, in config order.
 *
 * Hooks are deterministic and model-free: they fire every time, cost no
 * tokens, and can veto pre-tool and user-prompt events. A non-zero exit or a
 * process that cannot start blocks a vetoing event. A timeout after start is
 * logged and skipped so a hung script cannot wedge the agent. The first veto
 * ends the chain; the remaining hooks for that event do not run.
 *
 * Hook commands come from project-local `agents.config.json`, the same file
 * that already configures `mcpServers`; both are gated by the directory-trust
 * prompt that guards the session as a whole.
 */
export async function runLifecycleHooks(
	event: HookEvent,
	context: HookContext = {},
	signal?: AbortSignal,
): Promise<HookOutcome> {
	const shell = await runShellHooks(event, context, signal);
	if (shell.blocked) return shell;

	// A cancelled turn must not go on to run plugin hooks either. Plugins see
	// the arguments a json-io hook rewrote, since those are what will run.
	const plugin = signal?.aborted
		? {blocked: false, output: '', failures: []}
		: await runPluginHooks(
				event,
				shell.updatedInput
					? {...context, toolArgs: shell.updatedInput}
					: context,
			);
	const output = [shell.output, plugin.output].filter(Boolean).join('\n');
	return {
		...plugin,
		output,
		failures: shell.failures,
		...(shell.askApproval ? {askApproval: true} : {}),
		...(shell.updatedInput ? {updatedInput: shell.updatedInput} : {}),
	};
}

async function runShellHooks(
	event: HookEvent,
	initialContext: HookContext,
	signal?: AbortSignal,
): Promise<HookOutcome> {
	// Replaced when a json-io pre-tool-use hook rewrites the arguments.
	let context = initialContext;
	const hooks = getConfiguredHooks(event);
	if (!hooks.some(hook => appliesTo(hook, context, event))) {
		return {blocked: false, output: '', failures: []};
	}

	// The project root, not the session cwd: a hook is defined in project
	// config, so a relative `command` like `.nanocoder/hooks/guard.sh` has to
	// keep resolving after the model has `cd`-ed the shell somewhere else.
	const cwd = getProjectRoot();
	let env = buildEnv(event, context, cwd);
	// pre-tool-use only: set by a json-io hook that rewrote the arguments or
	// asked for the approval prompt.
	let updatedInput: Record<string, unknown> | undefined;
	let askApproval = false;
	const canVeto = VETOING_EVENTS.has(event);
	const defaultTimeoutMs = defaultTimeoutFor(event);
	const collected: string[] = [];
	const failures: HookFailure[] = [];
	const block = (reason: string): HookOutcome => ({
		blocked: true,
		reason,
		output: collected.join('\n').trim(),
		failures,
	});
	for (const hook of hooks) {
		// Scope is checked per hook, against the arguments as they stand: a
		// rewrite by an earlier hook can move a call into or out of a later
		// hook's matchPaths.
		if (!appliesTo(hook, context, event)) continue;
		if (signal?.aborted) break;
		const isJson = hook.io === 'json';
		const run = await runHookCommand(
			hook,
			env,
			cwd,
			defaultTimeoutMs,
			signal,
			isJson ? buildHookPayload(event, context, env) : undefined,
		);
		if (signal?.aborted) break;
		const label = hookLabel(hook);
		// A json-io hook's stdout is captured with a larger cap so a decision
		// parses whole. As text it is held to the usual cap.
		const stdoutText = sliceWholeCharacters(
			run.stdout.trim(),
			MAX_HOOK_OUTPUT_CHARS,
		);

		if (run.failure) {
			if (canVeto && run.failedToStart) {
				const reason = `Blocked because hook "${label}" could not start: ${run.failure}.`;
				notifyError(
					`Hook "${label}" (${event}) could not safely run — blocking action.`,
				);
				return block(reason);
			}
			notifyError(`Hook "${label}" (${event}) ${run.failure} — skipping.`);
			continue;
		}

		if (run.exitCode !== 0) {
			const detail = stdoutText || run.stderr.trim();
			if (canVeto) {
				return {
					blocked: true,
					reason: detail
						? `Blocked by hook "${label}": ${detail}`
						: `Blocked by hook "${label}" (exit ${run.exitCode}).`,
					output: collected.join('\n').trim(),
					failures,
				};
			}
			notifyError(
				`Hook "${label}" (${event}) exited ${run.exitCode}${
					detail ? `: ${detail}` : ''
				}`,
			);
			// A null exit code means the hook was killed by a signal: a broken
			// hook, like a timeout, not a check that ran and failed. Log only.
			if (run.exitCode !== null) {
				// Both streams, not `detail`: test runners and linters often split
				// the summary and the failures across stdout and stderr.
				failures.push({
					exitCode: run.exitCode,
					output: [stdoutText, run.stderr.trim()].filter(Boolean).join('\n'),
				});
			}
			continue;
		}

		const decision = isJson ? parseHookDecision(run.stdout) : undefined;
		if (isJson && !decision && run.stdout.trim().startsWith('{')) {
			// It looks like a decision but does not parse. On a vetoing event
			// that may be a `deny` the hook meant to send, so fail closed.
			if (canVeto) {
				return block(
					`Blocked because hook "${label}" printed invalid JSON on stdout.`,
				);
			}
			notifyError(
				`Hook "${label}" (${event}) printed invalid JSON on stdout — treating it as text.`,
			);
		}

		if (decision) {
			const verdict = decision.decision;
			const reason =
				typeof decision.reason === 'string'
					? sliceWholeCharacters(decision.reason.trim(), MAX_HOOK_OUTPUT_CHARS)
					: '';
			if (verdict !== undefined) {
				if (
					typeof verdict !== 'string' ||
					!DECISIONS_BY_EVENT[event]?.has(verdict)
				) {
					// A typo such as "denied" must not let the action through.
					if (canVeto) {
						return block(
							`Blocked because hook "${label}" returned decision ${JSON.stringify(
								verdict,
							)}, which ${event} does not accept.`,
						);
					}
					notifyError(
						`Hook "${label}" (${event}) returned decision ${JSON.stringify(
							verdict,
						)}, which ${event} does not accept — ignoring it.`,
					);
				} else if (verdict === 'deny' || verdict === 'block') {
					if (canVeto) {
						return block(
							reason
								? `Blocked by hook "${label}": ${reason}`
								: `Blocked by hook "${label}".`,
						);
					}
					// turn-end: a block reopens the turn, exactly as a non-zero
					// exit does.
					failures.push({exitCode: 0, output: reason});
				} else if (verdict === 'ask') {
					askApproval = true;
				}
			}

			if (decision.updatedInput !== undefined && event === 'pre-tool-use') {
				if (isPlainObject(decision.updatedInput)) {
					updatedInput = decision.updatedInput;
					// Later hooks in the chain see, and are scoped by, what will
					// actually run.
					context = {...context, toolArgs: updatedInput};
					env = buildEnv(event, context, cwd);
				} else {
					notifyError(
						`Hook "${label}" (${event}) returned an updatedInput that is not a JSON object — ignoring it.`,
					);
				}
			}

			if (typeof decision.additionalContext === 'string') {
				const extra = decision.additionalContext.trim();
				if (extra) {
					collected.push(sliceWholeCharacters(extra, MAX_HOOK_OUTPUT_CHARS));
				}
			}
			continue;
		}

		// stdout only, unlike a failure above. On a passing run stderr is mostly
		// progress lines and warnings the tool chose not to fail on; forwarding
		// it would spend context on noise. On a failing run stderr is usually
		// the reason, so that path keeps both.
		if (stdoutText) collected.push(stdoutText);
	}

	return {
		blocked: false,
		output: collected.join('\n').trim(),
		failures,
		...(askApproval ? {askApproval: true} : {}),
		...(updatedInput ? {updatedInput} : {}),
	};
}
