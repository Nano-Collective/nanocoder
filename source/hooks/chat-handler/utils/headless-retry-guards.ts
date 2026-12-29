import type {RetryLimitsConfig} from '@/types/config';
import type {ToolCall, ToolResult} from '@/types/core';
import {computeToolCallSignature} from './tool-signature';

// Sent after a turn the provider truncated at its output-token limit. The
// partial reply is already in the history above this, so the model can see
// where it was cut off. The explicit steer away from re-explaining exists
// because the commonest way to spend a whole output budget without finishing
// is narrating analysis that was only ever meant to end in a tool call.
export const TRUNCATED_TURN_INSTRUCTION =
	'Your previous reply was cut off at the output-token limit before it ' +
	'finished. Continue from exactly where it stopped. Do not repeat or ' +
	'summarise what you already wrote, and keep any remaining explanation ' +
	'brief. If the task requires a tool call to be complete, make that call ' +
	'now rather than describing what it would do.';

/** Sent after a turn with no text and no tool calls. */
export const EMPTY_TURN_NUDGE = 'Please continue with the task.';
export const REASONING_ONLY_NUDGE =
	'You produced reasoning but no final response. Please provide your answer based on your reasoning above.';
export const TOOL_RESULTS_NUDGE =
	'Please provide a summary or response based on the tool results above.';

const MALFORMED_TOOL_CALL_PREFIX =
	'Your previous response contained a malformed tool call. ';
const MALFORMED_TOOL_CALL_SUFFIX =
	'\n\nPlease try again using the correct format.';

// Argument names that carry a path, in the order they are tried. Used to key
// the failure cluster: three bad edits to `a.ts` are a loop even when the
// search strings differ, but three bad edits to three different files are not.
const PATH_ARG_KEYS = [
	'path',
	'file_path',
	'file',
	'target_file',
	'notebook_path',
	'directory',
];

// Parts of a failure key are joined with a NUL byte: a path may contain `|`,
// a newline or anything else printable, and a key split on `|` would cut it in
// two and make two different files look like one.
const KEY_SEP = '\u0000';

interface FailureTarget {
	tool: string;
	path: string;
	/** Tool, path and error, as one key to compare between turns. */
	key: string;
}

/** The failed target of one result, or null when the result is not a failure. */
function failureTarget(
	toolCall: ToolCall | undefined,
	content: string,
): FailureTarget | null {
	if (!toolCall) return null;
	const name = toolCall.function?.name ?? '';
	const args = toolCall.function?.arguments;
	let path = '';
	if (typeof args === 'string') {
		try {
			const parsed = JSON.parse(args) as Record<string, unknown>;
			for (const key of PATH_ARG_KEYS) {
				const value = parsed?.[key];
				if (typeof value === 'string') {
					path = value;
					break;
				}
			}
		} catch {
			// Unparsable arguments: cluster on the tool alone.
		}
	} else if (args && typeof args === 'object') {
		for (const key of PATH_ARG_KEYS) {
			const value = (args as Record<string, unknown>)[key];
			if (typeof value === 'string') {
				path = value;
				break;
			}
		}
	}
	// The error text is part of the key on purpose: a tool that keeps failing
	// with the same message is stuck, one whose message changes (a poll, a
	// build in progress) is doing its job.
	const detail = (content ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
	return {tool: name, path, key: `${name}${KEY_SEP}${path}${KEY_SEP}${detail}`};
}

/**
 * What the turn's calls returned, as one string: the pair of a call and its
 * result is what a headless cycle has to repeat to be worth stopping. Three
 * polls with the same arguments whose output moves along between rounds are
 * making progress, and stopping them leaves a headless run with no output at
 * all while the job it waits on is still running.
 */
function resultDigest(
	turnToolCalls: ToolCall[],
	results: ToolResult[],
): string {
	const byId = new Map<string, string>();
	for (const result of results) {
		const body = (result.content ?? '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 120);
		byId.set(result.tool_call_id, `${result.isError ? 'E' : 'O'}${body}`);
	}
	return turnToolCalls
		.map(toolCall => {
			const name = toolCall.function?.name ?? '';
			const id = toolCall.id ?? '';
			return `${name}=${byId.get(id) ?? '∅'}`;
		})
		.join('\u0001');
}

/** The loop guards that can pause or stop a run. */
export type LoopGuard =
	| 'repeated-tool-calls'
	| 'tool-cycle'
	| 'tool-failure-cluster';

const LOOP_NUDGE_LEADS: Record<LoopGuard, string> = {
	'repeated-tool-calls':
		'You have made the same tool call several times in a row and nothing changed.',
	'tool-cycle':
		'You are alternating between the same few tool calls and nothing changed.',
	'tool-failure-cluster':
		'Your last few attempts failed the same way on the same file.',
};

/**
 * Sent once when a loop guard first trips, before the run is paused or
 * stopped: a model that is merely stuck gets the same advice the user would
 * give (re-read it, change approach) instead of losing the run (#2713).
 */
export function loopSteeringNudge(guard: LoopGuard): string {
	return `${LOOP_NUDGE_LEADS[guard]} Re-read the file or the error you already have before trying again, and change approach if that does not explain it. Do not repeat the same call again.`;
}

export function isTurnRecoveryNotice(content: string): boolean {
	// Older sessions have no synthetic flag. The generic empty-turn nudge
	// is also a normal user prompt, so match only distinctive legacy text.
	return (
		content === REASONING_ONLY_NUDGE ||
		content === TOOL_RESULTS_NUDGE ||
		content === TRUNCATED_TURN_INSTRUCTION ||
		(content.startsWith(MALFORMED_TOOL_CALL_PREFIX) &&
			content.endsWith(MALFORMED_TOOL_CALL_SUFFIX))
	);
}

/** The correction sent back after a malformed text tool call. */
export function malformedToolCallNudge(
	error: string,
	examples: string,
): string {
	return `${MALFORMED_TOOL_CALL_PREFIX}${error}\n\n${examples}${MALFORMED_TOOL_CALL_SUFFIX}`;
}

/** What a guard decided about one failing turn. */
export type RetryGuardVerdict =
	| {action: 'retry'; attempt: number}
	| {action: 'stop'; message: string};

/**
 * The `nanocoder.retries` caps for a loop with nobody to ask (`--plain`, ACP):
 * consecutive identical tool calls, consecutive empty turns, malformed
 * tool-call retries and truncated-turn continuations. Each kind of failing
 * turn counts its own streak and resets the others, except that truncated
 * turns are counted over the whole run; hitting a cap stops the
 * run with the message to show, where the interactive loop would ask.
 */
export function createHeadlessRetryGuards(limits: RetryLimitsConfig) {
	const {
		maxRepeatedToolCalls,
		maxEmptyTurns,
		maxMalformedRetries,
		maxTruncatedTurns,
		maxCycleTurns,
		maxFailuresPerTarget,
	} = limits;
	let emptyTurnCount = 0;
	let malformedRetryCount = 0;
	let truncatedTurnCount = 0;
	let lastToolSignature = '';
	let repeatedToolCallCount = 0;
	// The whole consecutive-repeat streak, which a granted window does not
	// reset, so a message about it reports the true count.
	let repeatedToolCallTotal = 0;
	// Sliding window of the last `maxCycleTurns` turns: what the model called
	// and what those calls returned. A cycle needs both to repeat: the same
	// three polls whose output changes each round are making progress.
	// Signature of the turn before the current one, so the failure cluster can
	// leave repeats to the streak above instead of counting them twice.
	let previousTurnSignature = '';
	let cycleWindow: Array<{call: string; result: string}> = [];
	let failureStreak = 0;
	let lastFailure: FailureTarget | null = null;

	const resetToolStreak = () => {
		lastToolSignature = '';
		repeatedToolCallCount = 0;
		repeatedToolCallTotal = 0;
		cycleWindow = [];
		failureStreak = 0;
		lastFailure = null;
		previousTurnSignature = '';
	};

	return {
		/**
		 * Count a turn's tool calls against the repeated-call streak. Returns the
		 * stop message when the cap is hit, null otherwise. Call it for turns
		 * with rejected (unknown) calls too: a model stuck re-emitting the same
		 * nonexistent tool is looping just as surely.
		 */
		toolCalls(turnToolCalls: ToolCall[]): string | null {
			const signature = computeToolCallSignature(turnToolCalls);
			previousTurnSignature = lastToolSignature;
			const isRepeat = Boolean(signature) && signature === lastToolSignature;
			const repeated = isRepeat ? repeatedToolCallCount + 1 : 1;
			repeatedToolCallTotal = isRepeat ? repeatedToolCallTotal + 1 : 1;
			// The streak keeps counting past the cap: a run that was nudged or
			// granted another window must report how many turns it really made,
			// not the same number again.
			lastToolSignature = signature;
			repeatedToolCallCount = repeated;
			if (repeated >= maxRepeatedToolCalls) {
				return `Model repeated the same tool call ${repeated} times in a row without making progress — stopping to avoid a loop (nanocoder.retries.maxRepeatedToolCalls = ${maxRepeatedToolCalls}).`;
			}
			emptyTurnCount = 0;
			malformedRetryCount = 0;
			return null;
		},

		/** Consecutive identical tool-call turns so far, across granted windows. */
		repeatedToolCallTotal(): number {
			return repeatedToolCallTotal;
		},

		/**
		 * Detect a cycle rather than a repeat: the last `maxCycleTurns` turns
		 * are a 2- or 3-call pattern coming round again, with the same
		 * results. A model alternating two edits, or rotating three reads,
		 * never emits the same signature twice in a row, so `toolCalls` above
		 * never sees it. Returns the stop message, or null.
		 */
		cycleToolCalls(
			turnToolCalls: ToolCall[],
			results: ToolResult[] = [],
		): string | null {
			// Two rounds are the least that can show a pattern, so anything
			// under 4 turns of window can never see one.
			if (maxCycleTurns < 4) return null;
			const signature = computeToolCallSignature(turnToolCalls);
			if (!signature) return null;
			cycleWindow.push({
				call: signature,
				result: resultDigest(turnToolCalls, results),
			});
			if (cycleWindow.length > maxCycleTurns) cycleWindow.shift();
			// Judge only a full window, so the cap keeps meaning "this many
			// turns went by", whatever the period.
			if (cycleWindow.length < maxCycleTurns) return null;
			for (const period of [2, 3]) {
				// Whole rounds, counted from the newest turn: a window of 5 still
				// shows two rounds of an A,B pattern in its last 4 turns, where
				// checking `window % period === 0` saw nothing at all.
				const rounds = Math.floor(cycleWindow.length / period);
				if (rounds < 2) continue;
				const tail = cycleWindow.slice(-rounds * period);
				// An unbroken run of one signature is the repeat guard's
				// business, including whatever cap the user gave it. Only real
				// alternation counts here.
				if (new Set(tail.map(entry => entry.call)).size < 2) continue;
				let isCycle = true;
				for (let i = 0; i < tail.length; i++) {
					const reference = tail[i % period];
					if (
						tail[i].call !== reference.call ||
						tail[i].result !== reference.result
					) {
						isCycle = false;
						break;
					}
				}
				if (isCycle) {
					return `Model is cycling through ${period} different tool calls without making progress — re-read what you have before retrying, or change approach. Stopping to avoid a loop (nanocoder.retries.maxCycleTurns = ${maxCycleTurns}).`;
				}
			}
			return null;
		},

		/**
		 * Detect a failure cluster: the same tool failing on the same target
		 * for `maxFailuresPerTarget` turns, whatever the arguments were. Small
		 * models rewrite the search string on each attempt, so the call
		 * signature changes and the repeat guard stays quiet while the file
		 * never gets fixed. Returns the stop message, or null.
		 */
		failedToolResults(
			turnToolCalls: ToolCall[],
			results: ToolResult[],
		): string | null {
			if (maxFailuresPerTarget <= 0) return null;
			// An identical repeat is the repeat guard's business; counting it here
			// too would stop a run the user was explicitly offered to continue.
			if (computeToolCallSignature(turnToolCalls) === previousTurnSignature) {
				failureStreak = 0;
				lastFailure = null;
				return null;
			}
			const byId = new Map<string, ToolCall>();
			for (const call of turnToolCalls) {
				if (call.id) byId.set(call.id, call);
			}
			const failures: FailureTarget[] = [];
			const succeeded = new Set<string>();
			for (const result of results) {
				const call = byId.get(result.tool_call_id);
				const target = failureTarget(call, result.content ?? '');
				if (!call || !target) continue;
				const base = `${target.tool}${KEY_SEP}${target.path}`;
				if (result.isError) {
					failures.push(target);
				} else {
					succeeded.add(base);
				}
			}
			// A turn that got somewhere on this target, or that failed on
			// several, is not a stuck cluster.
			const relevant =
				failures.length === 1 &&
				!succeeded.has(`${failures[0].tool}${KEY_SEP}${failures[0].path}`)
					? failures[0]
					: null;
			if (!relevant) {
				failureStreak = 0;
				lastFailure = null;
				return null;
			}
			failureStreak = relevant.key === lastFailure?.key ? failureStreak + 1 : 1;
			lastFailure = relevant;
			if (failureStreak < maxFailuresPerTarget) return null;
			return `Model failed ${relevant.tool} on ${relevant.path || 'the same target'} ${failureStreak} times in a row without making progress — re-read the file or change approach. Stopping to avoid a loop (nanocoder.retries.maxFailuresPerTarget = ${maxFailuresPerTarget}).`;
		},

		/**
		 * Someone chose to let a repeated call through at the cap (the
		 * interactive prompt). The streak's window starts again, so the next
		 * `maxRepeatedToolCalls` identical calls are allowed before asking again;
		 * the total keeps counting.
		 */
		grantRepeatWindow(): void {
			repeatedToolCallCount = 0;
			emptyTurnCount = 0;
			malformedRetryCount = 0;
			cycleWindow = [];
			failureStreak = 0;
			lastFailure = null;
		},

		/** Start every streak again, as after a compaction or a fresh nudge. */
		reset(): void {
			emptyTurnCount = 0;
			malformedRetryCount = 0;
			truncatedTurnCount = 0;
			resetToolStreak();
		},

		/** A turn whose text tool calls could not be parsed. */
		malformed(): RetryGuardVerdict {
			if (malformedRetryCount >= maxMalformedRetries) {
				return {
					action: 'stop',
					message: `Model produced malformed tool calls ${maxMalformedRetries + 1} time${maxMalformedRetries === 0 ? '' : 's'} in a row and cannot self-correct — stopping (nanocoder.retries.maxMalformedRetries = ${maxMalformedRetries}).`,
				};
			}
			malformedRetryCount += 1;
			emptyTurnCount = 0;
			resetToolStreak();
			return {action: 'retry', attempt: malformedRetryCount};
		},

		/** A turn with no text and no tool calls. */
		empty(): RetryGuardVerdict {
			if (emptyTurnCount >= maxEmptyTurns) {
				const attempts = maxEmptyTurns + 1;
				return {
					action: 'stop',
					message: `Model produced no output after ${attempts} attempt${attempts === 1 ? '' : 's'} — stopping (nanocoder.retries.maxEmptyTurns = ${maxEmptyTurns}).`,
				};
			}
			emptyTurnCount += 1;
			malformedRetryCount = 0;
			resetToolStreak();
			return {action: 'retry', attempt: emptyTurnCount};
		},

		/**
		 * A text-only turn the provider cut off at its output-token limit. The
		 * stop message says the run gives up continuing; the fragment is then
		 * the answer.
		 */
		truncated(): RetryGuardVerdict {
			if (truncatedTurnCount < maxTruncatedTurns) {
				truncatedTurnCount += 1;
				emptyTurnCount = 0;
				malformedRetryCount = 0;
				resetToolStreak();
				return {action: 'retry', attempt: truncatedTurnCount};
			}
			return {
				action: 'stop',
				message: `response truncated at the output limit after ${maxTruncatedTurns} continuation${maxTruncatedTurns === 1 ? '' : 's'} — stopping`,
			};
		},
	};
}
