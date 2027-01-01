/**
 * Shared agent turn engine.
 *
 * Nanocoder runs the same agent loop from four frontends (the Ink TUI, the
 * `--plain` shell, the ACP server and the subagent executor). Each used to
 * hand-write it, and fixes landed in one copy but not the others. This module
 * is the one copy: a single `while` loop with explicit per-iteration state,
 * no recursion, and no Ink/React imports, so every frontend can run it.
 *
 * ## What the engine owns
 *
 * One iteration is one model round-trip:
 *
 *   1. abort and turn-ceiling checks (`maxTurns`; the last allowed turn strips
 *      tools and asks for a final answer instead of failing)
 *   2. the request: system message + history capped to `sessions.maxMessages`
 *   3. the model call, with the frontend's stream sinks attached
 *   4. text tool-call parsing on the XML/JSON fallback path, and the
 *      malformed-call self-correction retry
 *   5. partitioning unknown/unusable calls and recording the assistant message
 *   6. auto-compaction, gated on the capped view the next request sends
 *   7. the retry guards (`nanocoder.retries`): repeated identical calls,
 *      empty turns, malformed calls and truncated turns
 *   8. handing valid calls to the frontend to run, then feeding the results
 *      back for the next iteration
 *
 * Everything that differs between frontends goes through the adapter.
 *
 * ## Adapter interface (`TurnEngineAdapter`)
 *
 * - `history`             where the conversation lives (a local array, an ACP
 *                         session, React state). The engine reads and writes
 *                         it at each step, so a throw keeps finished work.
 * - `getSystemMessage`    read per turn; `undefined` ends the run.
 * - `prepareTurn`         the tools and mode overrides offered this turn.
 * - `beginModelCall`      stream sinks for one call (render tokens, keep
 *                         reasoning), plus `end()` once the call settles.
 * - `onModelResponse`     per-call bookkeeping: usage, stats.
 * - `partitionToolCalls`  which emitted calls are runnable.
 * - `executeTools`        approval routing, hooks/plugin gates and execution
 *                         for one turn's valid calls. May stop the run.
 * - `onFinalAnswer`       a content-only turn: finish, or append messages
 *                         (a walkthrough nudge, say) and keep going.
 * - `onAssistantTurn`     a parsed turn (text and tool calls), before
 *                         anything is recorded: render it.
 * - `onTurnRecorded`      the turn is in history and compaction has run.
 * - `emptyTurnNudge` / `onEmptyTurnsExhausted` / `onRepeatedToolCalls`
 *                         let a frontend word a nudge, recover from the
 *                         empty-turn cap, or ask whether to go past the
 *                         repeated-call cap (the interactive TUI does).
 * - `on*Retry` / ...      notifications for status lines.
 *
 * `TurnEnginePolicy` switches engine behaviour off for a frontend that
 * handles it differently. Plain, ACP and subagents run with everything on.
 *
 * The engine never renders and never formats a frontend's outcome. It returns
 * a `TurnEngineResult`, and each frontend maps that onto its own shape
 * (`PlainConversationOutcome`, an ACP `PromptResponse`, ...).
 */
import {getAppConfig} from '@/config/index';
import {maybeAutoCompact} from '@/conversation/compaction/auto-compact';
import {capMessagesForModel} from '@/conversation/message-capping';
import {
	createHeadlessRetryGuards,
	EMPTY_TURN_NUDGE,
	type LoopGuard,
	loopSteeringNudge,
	malformedToolCallNudge,
	TRUNCATED_TURN_INSTRUCTION,
} from '@/hooks/chat-handler/utils/headless-retry-guards';
import {
	buildAbandonedTurnMessages,
	type PartitionedToolCalls,
} from '@/hooks/chat-handler/utils/tool-filters';
import {
	parseNativeTurnToolCalls,
	parseToolCalls,
	stripEmbeddedToolCallText,
	stripThinkTagsOutsideToolCalls,
} from '@/tool-calling/index';
import type {ToolSchemas} from '@/tool-calling/xml-parser';
import type {ExternalContentPresence} from '@/tools/runtime/external-content';
import {
	externalContentIn,
	markSessionExternalContent,
	sessionExternalContentTouched,
	toToolMessage,
} from '@/tools/runtime/external-content';
import {getToolJsonSchema} from '@/tools/runtime/schema-validate';
import type {RetryLimitsConfig} from '@/types/config';
import type {
	AISDKCoreTool,
	LLMChatResponse,
	LLMClient,
	Message,
	ModeOverrides,
	StreamCallbacks,
	ToolCall,
	ToolResult,
} from '@/types/core';
import {appendTurnContext, restateTurnContext} from '@/utils/turn-context';

// On the last allowed turn we strip tools and inject this so the model
// finalizes cleanly instead of the loop bailing out with a hard error and
// discarding the work it has already done.
const FINAL_TURN_INSTRUCTION =
	'You have reached the maximum number of tool-execution turns for this run. ' +
	'Do not call any more tools. Produce your final answer now using only the ' +
	'information you already have.';

/**
 * What every frontend reports when the provider returns no choices at all:
 * an error, not a finished turn with an empty answer.
 */
export const NO_RESPONSE_MESSAGE = 'No response received from model';

function getToolSchemas(tools: Record<string, AISDKCoreTool>): ToolSchemas {
	return Object.fromEntries(
		Object.entries(tools).map(([name, tool]) => [
			name,
			getToolJsonSchema(tool),
		]),
	);
}

export interface TurnContext {
	/** Zero-based iteration index. */
	turn: number;
	/** The last allowed turn: no tools are offered and no text is parsed. */
	finalTurn: boolean;
	/**
	 * Text from outside the workspace that the model can currently read, read
	 * off the same view the request sends. Approval uses it to escalate; it is
	 * refreshed every iteration because the frame is what marks it.
	 */
	externalContent: ExternalContentPresence;
	/**
	 * Set for `executeTools` when the calls were read out of a native-tools
	 * reply that holds more than the calls. The model may only be quoting them,
	 * so they must not run without the user's approval, whatever the mode.
	 */
	mayBeQuotedCalls?: boolean;
}

export interface PreparedTurn {
	/** Every tool the turn offers. The engine sends none on the final turn. */
	tools: Record<string, AISDKCoreTool>;
	/**
	 * Names the active mode permits. This is the enforcement list: every
	 * refusal path checks it, so a call to anything outside it is refused
	 * rather than run.
	 */
	availableNames: string[];
	/**
	 * Names behind `tools` — what the model was actually shown. Defaults to
	 * `availableNames`, and is wider than it under `nanocoder.promptLanes`,
	 * where the request offers a mode-independent set so that switching mode
	 * no longer rewrites the schema array (#1574).
	 */
	offeredNames?: string[];
	modeOverrides?: ModeOverrides;
}

export interface ModelCallSink {
	callbacks: StreamCallbacks;
	/** The reasoning to keep on this turn's assistant message. */
	reasoning(): string | undefined;
	/** Called once the call settles, whether it returned or threw. */
	end?(): void;
}

/**
 * `messages` are recorded right after `results`, in the same history write
 * (a follow-up such as an auto-diagnostics note).
 */
export type ToolExecutionOutcome<S> =
	| {kind: 'continue'; results: ToolResult[]; messages?: Message[]}
	/** End the run. `results` (if any) are recorded in history first. */
	| {kind: 'stop'; payload: S; results?: ToolResult[]; messages?: Message[]};

export type FinalAnswerDecision =
	| {kind: 'finish'}
	/**
	 * Append `messages` and run another turn. `resetRetryGuards` starts every
	 * retry streak again, for a frontend that treats the nudge as a fresh
	 * start.
	 */
	| {kind: 'continue'; messages: Message[]; resetRetryGuards?: boolean};

export interface RepeatedToolCallsInfo {
	/** The stop message for a run with nobody to ask. */
	message: string;
	/** Which loop was seen. */
	guard: LoopGuard;
	/** Consecutive identical turns, across windows already granted. */
	total: number;
	/** Valid calls this turn that will not run if the answer is stop. */
	unrunToolCalls: ToolCall[];
}

export interface FinalAnswerContext extends TurnContext {
	content: string;
	prepared: PreparedTurn;
}

export interface TurnEngineAdapter<S> {
	history: {get(): Message[]; set(messages: Message[]): void};
	getSystemMessage(): Message | undefined;
	/**
	 * Context discovered mid-turn (nested AGENTS.md, for example), carried in
	 * a user message after the capped history instead of in the system prompt.
	 * That keeps the system block byte-identical across requests, which is
	 * what local prompt caches key on (#1957/#1972).
	 */
	getTurnContextSections?(): readonly (string | undefined)[];
	prepareTurn(context: TurnContext): PreparedTurn | Promise<PreparedTurn>;
	beginModelCall(context: TurnContext): ModelCallSink;
	onModelResponse?(response: LLMChatResponse): Promise<void> | void;
	partitionToolCalls(
		toolCalls: ToolCall[],
		prepared: PreparedTurn,
	): PartitionedToolCalls;
	/** Options for auto-compaction the engine does not set, read each turn. */
	compactOptions?(): Omit<
		NonNullable<Parameters<typeof maybeAutoCompact>[4]>,
		'signal' | 'countOnlyMessages' | 'fullHistory' | 'onSummaryCall'
	>;
	/**
	 * Auto-compaction asked the model for a summary. Not a turn, but a billed
	 * request, so a frontend adds it to its usage.
	 */
	onSummaryResponse?(response: LLMChatResponse): Promise<void> | void;
	/**
	 * A turn-context section to re-state when a compaction rewrote history.
	 *
	 * Compaction strips the per-turn context blocks, which is right for
	 * per-request context but wrong for live state. Under
	 * `nanocoder.promptLanes` the active mode, its guidance and the active plan
	 * travel in that lane instead of the system prompt, so a frontend returns
	 * them here or the model finishes the turn with no statement of the mode it
	 * is in and no plan to work from.
	 *
	 * May be async: the plan block is read from disk.
	 */
	postCompactionContext?():
		| Promise<readonly (string | undefined)[]>
		| readonly (string | undefined)[];
	executeTools(
		toolCalls: ToolCall[],
		context: TurnContext,
	): Promise<ToolExecutionOutcome<S>>;
	onFinalAnswer?(
		context: FinalAnswerContext,
	): Promise<FinalAnswerDecision> | FinalAnswerDecision;
	/** Called before a malformed turn is retried. */
	onMalformedRetry?(info: {
		error: string;
		examples: string;
		attempt: number;
	}): void;
	/**
	 * A parsed turn: its text (tool-call markup removed) and every call the
	 * model emitted, before anything is recorded.
	 */
	onAssistantTurn?(turn: {
		content: string;
		toolCalls: ToolCall[];
	}): void | Promise<void>;
	/**
	 * The turn's assistant message (if one was recorded) is in history and
	 * compaction has run, before the abort check and before any tool runs.
	 */
	onTurnRecorded?(turn: {assistantMessage?: Message; compacted: boolean}): void;
	/** Calls rejected as unknown or unusable, before anything else is done. */
	onRejectedToolCalls?(partition: PartitionedToolCalls): void;
	/** The nudge sent after an empty turn. Defaults to `EMPTY_TURN_NUDGE`. */
	emptyTurnNudge?(history: Message[]): string;
	onEmptyRetry?(attempt: number, nudge: string): void | Promise<void>;
	/**
	 * How tool results are written to history. Defaults to the results as they
	 * are, framed by `toToolMessage`; the TUI writes them through its
	 * MessageBuilder (truncation, structured content), which frames too.
	 */
	toolResultMessages?(results: ToolResult[]): Message[];
	/**
	 * The empty-turn cap was hit. Return a replacement history (compacted,
	 * with its own nudge) to reset the retry guards and try again, or nothing
	 * to stop.
	 */
	onEmptyTurnsExhausted?(): Promise<Message[] | undefined>;
	/**
	 * The repeated-call cap was hit. `continue` grants another window of
	 * `maxRepeatedToolCalls` and carries on; without this hook the run stops.
	 */
	onRepeatedToolCalls?(
		info: RepeatedToolCallsInfo,
	): Promise<'continue' | 'stop'>;
	/**
	 * A loop guard tripped for the first time and the model has been told, in
	 * its history, what it is doing wrong. The run only pauses or stops if it
	 * keeps going, so a frontend can say so without asking anything.
	 */
	onLoopNudge?(guard: LoopGuard): void;
	onTruncatedRetry?(attempt: number): void;
	/** The truncated-turn cap was hit; the fragment stands as the answer. */
	onTruncatedGiveUp?(message: string): void;
}

/** Engine behaviour a frontend can change. Defaults are the headless loop. */
export interface TurnEnginePolicy {
	/**
	 * When to parse XML/JSON tool calls out of text: `fallback` (default) only
	 * on the no-native-tools path; `whenever-no-native` also when a native
	 * turn came back with no native calls (models that regress to text), and
	 * strips echoed tool-call text from a turn that has native calls; `off`
	 * never. An ordinary answer can quote a call, so on a native turn code
	 * blocks are left alone, only offered tools count, and the calls can come
	 * with `mayBeQuotedCalls`: only for a frontend that can ask the user, or
	 * whose tools are all read-only.
	 */
	textToolCalls?: 'off' | 'fallback' | 'whenever-no-native';
	/** Drop `<think>` blocks a provider streamed as plain text. */
	stripThinkTags?: boolean;
	/** Keep only the first N tool calls of a turn (single-tool profiles). */
	maxToolCallsPerTurn?: number;
	/**
	 * Which calls the repeated-call streak is keyed on: `all` (default) every
	 * call emitted, or `emitted`, leaving out calls with no id or name that
	 * never reach history.
	 */
	repeatSignature?: 'all' | 'emitted';
	/**
	 * Check the signal before each turn and after tools run (default). Off
	 * for a frontend whose client call raises the abort itself.
	 */
	abortBetweenTurns?: boolean;
	/** Nudge, then stop, on turns with no text and no tool calls. */
	emptyTurnGuard?: boolean;
	/** Ask the model to continue a turn cut off at its output limit. */
	truncatedTurnGuard?: boolean;
	/** Stop when the same tool calls repeat `maxRepeatedToolCalls` times. */
	repeatedToolCallGuard?: boolean;
	/**
	 * Drop text-parsed tool calls that do not name an offered tool
	 * (`prepared.offeredNames`, else `availableNames`), so quoted markup (for
	 * example JSX in a review finding) is not run as a tool call. When none is
	 * offered, the raw text is left untouched. It checks what the model was
	 * shown, not what the mode permits: a call naming a tool it really was
	 * offered is one to refuse with a reason, not markup to drop in silence.
	 */
	onlyOfferedTextToolCalls?: boolean;
	/**
	 * How text-parsed tool calls and their results are recorded in history.
	 * `native` (default) writes `assistant.tool_calls` and `role: 'tool'`
	 * messages; `text` keeps the raw assistant text without `tool_calls` and
	 * writes tool results as one `user` message.
	 */
	textToolHistory?: 'native' | 'text';
	/** Auto-compact history when approaching the context limit (default true). */
	autoCompact?: boolean;
	/** Cap outgoing history to `sessions.maxMessages` (default true). */
	capHistory?: boolean;
	/** Override the user instruction sent on the tool-free final turn. */
	finalTurnInstruction?: string;
}

export interface TurnEngineOptions<S> {
	client: LLMClient;
	signal: AbortSignal;
	maxTurns: number;
	retryLimits: RetryLimitsConfig;
	adapter: TurnEngineAdapter<S>;
	policy?: TurnEnginePolicy;
	/**
	 * Start the run already marked as having read external content. A subagent
	 * inherits its parent's state: the task string it was given was written by a
	 * model looking at that content, so delegation must not clear the mark.
	 */
	initialExternalContentTouched?: boolean;
	/** Session whose mark survives compaction and later user turns. */
	sessionId?: string;
}

export type TurnEngineStop<S> =
	| {kind: 'completed'}
	/**
	 * Aborted between turns or during the model call. `error` is what the
	 * model call threw, when the abort surfaced that way.
	 */
	| {kind: 'aborted'; error?: unknown}
	/** The model call threw while the signal was not aborted. */
	| {kind: 'model-error'; error: unknown}
	| {kind: 'no-response'}
	| {kind: 'no-system-message'}
	| {
			kind: 'guard-stop';
			guard: LoopGuard | 'malformed' | 'empty';
			message: string;
			/** Valid calls recorded in history that were never run. */
			unrunToolCalls: ToolCall[];
	  }
	| {kind: 'max-turns'; maxTurns: number}
	| {kind: 'adapter-stop'; payload: S};

/** `modelCalls` counts every request, including one that threw. */
export type TurnEngineResult<S> = TurnEngineStop<S> & {modelCalls: number};

export async function runTurnEngine<S>(
	options: TurnEngineOptions<S>,
): Promise<TurnEngineResult<S>> {
	const {
		client,
		signal,
		maxTurns,
		retryLimits,
		adapter,
		initialExternalContentTouched = false,
		sessionId,
	} = options;
	const {
		textToolCalls = 'fallback',
		stripThinkTags: stripThink = false,
		maxToolCallsPerTurn,
		repeatSignature = 'all',
		abortBetweenTurns = true,
		emptyTurnGuard = true,
		truncatedTurnGuard = true,
		repeatedToolCallGuard = true,
		onlyOfferedTextToolCalls = false,
		textToolHistory = 'native',
		autoCompact = true,
		capHistory = true,
		finalTurnInstruction = FINAL_TURN_INSTRUCTION,
	} = options.policy ?? {};
	const {history} = adapter;
	const guards = createHeadlessRetryGuards(retryLimits);
	let modelCalls = 0;
	// The run's mark, pinned: once external text has been in view this run, no
	// later turn of the same run is judged differently. Auto-compaction rewrites
	// the framed tool messages, and the message cap hides them; re-deriving the
	// answer from the view alone would let either one quietly clear the mark
	// mid-run, which is precisely when a later write would run unguarded.
	let externalContentTouched =
		initialExternalContentTouched || sessionExternalContentTouched(sessionId);
	const stop = (result: TurnEngineStop<S>): TurnEngineResult<S> => ({
		...result,
		modelCalls,
	});
	const resultMessages = (results: ToolResult[], asText = false): Message[] => {
		if (results.length === 0) return [];
		if (asText && textToolHistory === 'text') {
			// Text-history models get the same frame inside the prose result, so
			// an external page is still marked as data on that path.
			return [
				{
					role: 'user',
					content: results
						.map(
							entry =>
								`Result of ${entry.name}:\n${toToolMessage(entry).content}`,
						)
						.join('\n\n'),
				},
			];
		}
		// A frontend that shapes its own tool messages owns the framing: the TUI
		// writes through `MessageBuilder`, which frames. Everything else gets the
		// default path, framed here so no frontend has to remember to.
		return adapter.toolResultMessages?.(results) ?? results.map(toToolMessage);
	};
	const append = (...messages: Message[]) => {
		if (messages.length === 0) return;
		history.set([...history.get(), ...messages]);
	};
	// Whether to go on past the repeated-call cap.
	const continuePastRepeat = async (
		message: string,
		guard: LoopGuard,
		unrunToolCalls: ToolCall[],
	): Promise<boolean> => {
		const decision = await adapter.onRepeatedToolCalls?.({
			message,
			guard,
			total: guards.repeatedToolCallTotal(),
			unrunToolCalls,
		});
		if (decision !== 'continue') return false;
		guards.grantRepeatWindow();
		return true;
	};
	// The guards that have already had their one nudge this run. A second trip
	// of the same guard means the model did not take the advice, so the run is
	// paused (interactive) or stopped instead of nudged again.
	const nudgedGuards = new Set<LoopGuard>();
	// A repeated call stops before it runs, as it always has; the cycle and the
	// failure cluster are the ones that get a steering turn first.
	const NUDGEABLE_GUARDS = new Set<LoopGuard>([
		'tool-cycle',
		'tool-failure-cluster',
	]);
	// Results for calls the guard held back: the assistant message carrying
	// them is already in history, so each one needs an answer or the provider
	// drops the turn as an unmatched tool call.
	const skippedToolResults = (calls: ToolCall[]): ToolResult[] =>
		calls
			.filter(toolCall => Boolean(toolCall.id))
			.map(toolCall => ({
				tool_call_id: toolCall.id as string,
				role: 'tool' as const,
				name: toolCall.function?.name ?? '',
				content:
					'Not run. This call repeats one that has just been made several times with the same result; read what you already have before calling it again.',
			}));
	/**
	 * What to do when a loop guard trips: `skip` carries on without the calls
	 * (they have just been nudged on), `run` carries on and runs them (the
	 * user granted another window), `stop` ends the run.
	 */
	const handleLoop = async (
		guard: LoopGuard,
		message: string,
		unrunToolCalls: ToolCall[],
		skipFromText = false,
	): Promise<'skip' | 'run' | 'stop'> => {
		// Only the two guards added for #2713 nudge first. The repeat cap keeps
		// its documented shape: the repeat that hits it is not run at all.
		if (NUDGEABLE_GUARDS.has(guard) && !nudgedGuards.has(guard)) {
			nudgedGuards.add(guard);
			if (unrunToolCalls.length > 0) {
				append(
					...resultMessages(skippedToolResults(unrunToolCalls), skipFromText),
				);
			}
			append({
				role: 'user',
				content: loopSteeringNudge(guard),
				synthetic: true,
			});
			adapter.onLoopNudge?.(guard);
			return 'skip';
		}
		return (await continuePastRepeat(message, guard, unrunToolCalls))
			? 'run'
			: 'stop';
	};

	for (let turn = 0; turn < maxTurns; turn++) {
		if (abortBetweenTurns && signal.aborted) {
			return stop({kind: 'aborted'});
		}

		const maxMessages = capHistory
			? (getAppConfig().sessions?.maxMessages ?? 1000)
			: Number.POSITIVE_INFINITY;
		// Under `nanocoder.promptLanes` the cap evicts in blocks, so the history
		// lane starts at the same message for a run of turns instead of losing
		// one more from the front on each (#1574).
		const capOptions = {stepped: getAppConfig().promptLanes === true};
		// The view this iteration sends. The request and the approval decision
		// both read it, so what the model can see and what counts as "tainted"
		// are the same thing rather than two drifting copies.
		const requestView = capHistory
			? capMessagesForModel(history.get(), maxMessages, capOptions)
			: history.get();
		const detected = externalContentIn(requestView);
		externalContentTouched = externalContentTouched || detected.inContext;
		if (detected.inContext) {
			markSessionExternalContent(sessionId);
		}
		const context: TurnContext = {
			turn,
			finalTurn: turn === maxTurns - 1,
			externalContent: externalContentTouched
				? {inContext: true, summary: detected.summary}
				: {inContext: false},
		};
		const {finalTurn} = context;
		const prepared = await adapter.prepareTurn(context);
		const tools = finalTurn ? {} : prepared.tools;
		// What the model was shown, as opposed to what its mode permits. The
		// two differ only under `nanocoder.promptLanes`; everything that asks
		// "could the model have named this?" reads this one, and everything
		// that decides "may it run?" reads `prepared.availableNames` (#1574).
		const shownToolNames = prepared.offeredNames ?? prepared.availableNames;

		const systemMessage = adapter.getSystemMessage();
		if (!systemMessage) {
			return stop({kind: 'no-system-message'});
		}

		// Read per request, not per run: a file read earlier in this turn can
		// discover a new nested AGENTS.md that the very next call must see.
		const turnContext = appendTurnContext(
			'',
			adapter.getTurnContextSections?.() ?? [],
		);
		const turnContextMessages: Message[] = turnContext
			? [{role: 'user', content: turnContext}]
			: [];
		const finalTurnNotice: Message[] = finalTurn
			? [{role: 'user', content: finalTurnInstruction}]
			: [];

		const sink = adapter.beginModelCall(context);
		let result: LLMChatResponse;
		try {
			result = await client.chat(
				[
					systemMessage,
					...requestView,
					...turnContextMessages,
					...finalTurnNotice,
				],
				tools,
				sink.callbacks,
				signal,
				prepared.modeOverrides,
			);
		} catch (error) {
			modelCalls++;
			sink.end?.();
			return stop(
				signal.aborted
					? {kind: 'aborted', error}
					: {kind: 'model-error', error},
			);
		}
		modelCalls++;
		await adapter.onModelResponse?.(result);
		sink.end?.();

		if (!result || !result.choices || result.choices.length === 0) {
			return stop({kind: 'no-response'});
		}

		const message = result.choices[0].message;
		const nativeToolCalls = message.tool_calls || [];
		// Strip through the tool-call-aware helper: a `<think>` inside a
		// `write_file` argument is file content, not reasoning, and the
		// interactive frontend turns this pre-strip on.
		const fullContent = stripThink
			? stripThinkTagsOutsideToolCalls(message.content || '', shownToolNames)
			: message.content || '';
		const unparsed = (cleanedContent: string) => ({
			success: true as const,
			toolCalls: [],
			cleanedContent,
		});
		// The offered tool names turn on the broken-call checks. A reply cut off
		// at the output limit can stop partway through a call; that is a
		// truncated turn, not a malformed one, so it is left to the truncation
		// handling below.
		const offeredNames =
			result.finishReason === 'length' ? undefined : shownToolNames;
		const toolSchemas = getToolSchemas(prepared.tools);
		let parsed: ReturnType<typeof parseToolCalls>;
		let mayBeQuotedCalls = false;
		if (textToolCalls === 'off' || finalTurn) {
			parsed = unparsed(fullContent);
		} else if (result.toolsDisabled) {
			parsed = parseToolCalls(fullContent, offeredNames, toolSchemas);
		} else if (textToolCalls === 'fallback') {
			parsed = unparsed(fullContent);
		} else if (nativeToolCalls.length > 0) {
			// Trust the native calls, but drop any tool-call text the model
			// echoed alongside them so it does not leak into history.
			parsed = unparsed(stripEmbeddedToolCallText(fullContent, shownToolNames));
		} else {
			const nativeTurn = parseNativeTurnToolCalls(
				fullContent,
				shownToolNames,
				offeredNames,
				toolSchemas,
			);
			parsed = nativeTurn;
			mayBeQuotedCalls = nativeTurn.mayBeQuoted;
		}

		if (!parsed.success) {
			const verdict = guards.malformed();
			if (verdict.action === 'stop') {
				return stop({
					kind: 'guard-stop',
					guard: 'malformed',
					message: verdict.message,
					unrunToolCalls: [],
				});
			}
			adapter.onMalformedRetry?.({
				error: parsed.error,
				examples: parsed.examples,
				attempt: verdict.attempt,
			});
			append(
				{role: 'assistant', content: fullContent},
				{
					role: 'user',
					content: malformedToolCallNudge(parsed.error, parsed.examples),
					synthetic: true,
				},
			);
			continue;
		}

		if (onlyOfferedTextToolCalls && parsed.toolCalls.length > 0) {
			const offeredCalls = parsed.toolCalls.filter(call =>
				shownToolNames.includes(call.function.name),
			);
			parsed =
				offeredCalls.length > 0
					? {...parsed, toolCalls: offeredCalls}
					: unparsed(fullContent);
		}
		const fromTextToolCalls =
			nativeToolCalls.length === 0 && parsed.toolCalls.length > 0;

		let allToolCalls: ToolCall[] = [...nativeToolCalls, ...parsed.toolCalls];
		if (
			maxToolCallsPerTurn !== undefined &&
			allToolCalls.length > maxToolCallsPerTurn
		) {
			allToolCalls = allToolCalls.slice(0, maxToolCallsPerTurn);
		}
		const content = parsed.cleanedContent;
		await adapter.onAssistantTurn?.({content, toolCalls: allToolCalls});

		const partition = adapter.partitionToolCalls(allToolCalls, prepared);
		const {validToolCalls, errorResults} = partition;
		if (partition.rejectedToolCalls.length > 0) {
			adapter.onRejectedToolCalls?.(partition);
		}
		const {emittedToolCalls, resultsForAbandonedTurn} =
			buildAbandonedTurnMessages(partition);
		const signatureCalls =
			repeatSignature === 'emitted' ? emittedToolCalls : allToolCalls;

		// A fully-empty assistant message (no text, no tool calls) is left out:
		// providers reject one, and the empty-turn nudge below re-asks without it.
		const omitAssistantToolCalls =
			fromTextToolCalls && textToolHistory === 'text';
		const assistantContent = omitAssistantToolCalls ? fullContent : content;
		let assistantMessage: Message | undefined;
		if (assistantContent.trim() || emittedToolCalls.length > 0) {
			assistantMessage = {
				role: 'assistant',
				content: assistantContent,
				tool_calls:
					!omitAssistantToolCalls && emittedToolCalls.length > 0
						? emittedToolCalls
						: undefined,
				reasoning: sink.reasoning(),
			};
			append(assistantMessage);
		}

		let compactionRan = false;
		if (autoCompact) {
			// Gate on the same view the next turn will send, so the threshold is not
			// measured against rows the cap already drops from the request. The
			// turn-context message is also in that request, but it is ephemeral:
			// compaction counts its tokens without rewriting it into history.
			const fullHistory = history.get();
			const compactGateInput = capHistory
				? capMessagesForModel(fullHistory, maxMessages, capOptions)
				: fullHistory;
			const compacted = await maybeAutoCompact(
				compactGateInput,
				systemMessage,
				client,
				result.toolsDisabled ? undefined : tools,
				{
					...adapter.compactOptions?.(),
					signal,
					countOnlyMessages: turnContextMessages,
					// What is compacted, backed up and written back: the cap only
					// hides old rows, it must not decide what gets lost.
					fullHistory,
					onSummaryCall: async response => {
						modelCalls++;
						if (response) await adapter.onSummaryResponse?.(response);
					},
				},
			);
			// Only adopt the result when compaction actually ran — otherwise
			// maybeAutoCompact returns the capped view it was handed, and taking it
			// would discard history the cap only meant to hide from one request.
			compactionRan = compacted !== compactGateInput;
			if (compactionRan) {
				// Re-state the mode before the loop continues: compaction took the
				// turn-context blocks with it, and the rest of this turn would run
				// with the write tools offered and nothing saying they are refused.
				history.set(
					restateTurnContext(
						compacted,
						(await adapter.postCompactionContext?.()) ?? [],
					),
				);
			}
		}
		adapter.onTurnRecorded?.({assistantMessage, compacted: compactionRan});
		if (signal.aborted) {
			return stop({kind: 'aborted'});
		}

		if (errorResults.length > 0) {
			// Turns with a rejected call (an unknown tool, or arguments that could
			// not be parsed) count toward the repeated-call streak, so a model
			// stuck on a bad call trips the same cap instead of draining tokens
			// until maxTurns. The signature covers every call the model emitted.
			const repeatStop = repeatedToolCallGuard
				? guards.toolCalls(signatureCalls)
				: null;
			const cycleStop =
				repeatedToolCallGuard && !repeatStop
					? guards.cycleToolCalls(signatureCalls, resultsForAbandonedTurn)
					: null;
			append(...resultMessages(resultsForAbandonedTurn, fromTextToolCalls));
			if (repeatStop || cycleStop) {
				const guard: LoopGuard = cycleStop
					? 'tool-cycle'
					: 'repeated-tool-calls';
				const decision = await handleLoop(
					guard,
					cycleStop ?? repeatStop ?? '',
					[],
				);
				if (decision === 'stop') {
					return stop({
						kind: 'guard-stop',
						guard,
						message: cycleStop ?? repeatStop ?? '',
						unrunToolCalls: [],
					});
				}
			}
			continue;
		}

		if (validToolCalls.length === 0) {
			if (emptyTurnGuard && !content.trim()) {
				const verdict = guards.empty();
				if (verdict.action === 'stop') {
					const replacement = await adapter.onEmptyTurnsExhausted?.();
					if (replacement) {
						history.set(replacement);
						guards.reset();
						continue;
					}
					return stop({
						kind: 'guard-stop',
						guard: 'empty',
						message: verdict.message,
						unrunToolCalls: [],
					});
				}
				const nudge =
					adapter.emptyTurnNudge?.(history.get()) ?? EMPTY_TURN_NUDGE;
				await adapter.onEmptyRetry?.(verdict.attempt, nudge);
				append({role: 'user', content: nudge, synthetic: true});
				continue;
			}

			// A turn cut off at the output-token limit is a fragment, not an
			// answer, but it arrives with no tool calls, which is exactly what a
			// finished turn looks like. Ask the model to carry on (its truncated
			// prose is already in history), capped so a model that truncates
			// every time cannot spin to maxTurns. Skipped on the final turn:
			// there is no turn left to continue into, so the fragment stands.
			if (
				truncatedTurnGuard &&
				result.finishReason === 'length' &&
				!finalTurn
			) {
				const verdict = guards.truncated();
				if (verdict.action === 'retry') {
					adapter.onTruncatedRetry?.(verdict.attempt);
					append({
						role: 'user',
						content: TRUNCATED_TURN_INSTRUCTION,
						synthetic: true,
					});
					continue;
				}
				adapter.onTruncatedGiveUp?.(verdict.message);
			}

			const decision = (await adapter.onFinalAnswer?.({
				...context,
				content,
				prepared,
			})) ?? {kind: 'finish'};
			if (decision.kind === 'continue') {
				if (decision.resetRetryGuards) {
					guards.reset();
				}
				append(...decision.messages);
				continue;
			}
			return stop({kind: 'completed'});
		}

		// Loop detection, checked before anything runs: the repeat that hits
		// the cap is not executed. Keyed on every emitted call, matching the
		// rejected-call branch above, so a turn mixing a valid call with an
		// unknown one does not break the streak. Cycles are checked after the
		// calls run, because they need their results to be told apart from a
		// poll that is moving along.
		const repeatStop = repeatedToolCallGuard
			? guards.toolCalls(signatureCalls)
			: null;
		if (repeatStop) {
			const decision = await handleLoop(
				'repeated-tool-calls',
				repeatStop,
				validToolCalls,
				fromTextToolCalls,
			);
			if (decision === 'stop') {
				return stop({
					kind: 'guard-stop',
					guard: 'repeated-tool-calls',
					message: repeatStop,
					unrunToolCalls: validToolCalls,
				});
			}
			if (decision === 'skip') continue;
		}

		const execution = await adapter.executeTools(
			validToolCalls,
			mayBeQuotedCalls ? {...context, mayBeQuotedCalls} : context,
		);
		append(
			...resultMessages(execution.results ?? [], fromTextToolCalls),
			...(execution.messages ?? []),
		);
		if (execution.kind === 'stop') {
			return stop({kind: 'adapter-stop', payload: execution.payload});
		}

		// The same few calls coming round again with the same results: the
		// model is not reading what it already has. Checked after the run so a
		// rotation whose output changes between rounds is left alone.
		const cycleStop = repeatedToolCallGuard
			? guards.cycleToolCalls(validToolCalls, execution.results ?? [])
			: null;
		if (cycleStop) {
			const decision = await handleLoop('tool-cycle', cycleStop, []);
			if (decision === 'stop') {
				return stop({
					kind: 'guard-stop',
					guard: 'tool-cycle',
					message: cycleStop,
					unrunToolCalls: [],
				});
			}
		}

		// Same tool, same file, same error, several turns running: the model is
		// rewriting its arguments instead of re-reading what it already has.
		const failureCluster = repeatedToolCallGuard
			? guards.failedToolResults(validToolCalls, execution.results ?? [])
			: null;
		if (failureCluster) {
			const decision = await handleLoop(
				'tool-failure-cluster',
				failureCluster,
				[],
			);
			if (decision === 'stop') {
				return stop({
					kind: 'guard-stop',
					guard: 'tool-failure-cluster',
					message: failureCluster,
					unrunToolCalls: [],
				});
			}
		}

		// End the run here when cancelled: without this the loop would issue
		// another model request before the top-of-turn check runs.
		if (abortBetweenTurns && signal.aborted) {
			return stop({kind: 'aborted'});
		}
	}

	return stop({kind: 'max-turns', maxTurns});
}
