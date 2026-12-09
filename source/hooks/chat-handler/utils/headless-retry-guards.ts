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

/** `tool|path|error` for one result, or null when the result is not a failure. */
function failureTarget(
	toolCall: ToolCall | undefined,
	content: string,
): string | null {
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
	const detail = content.replace(/\s+/g, ' ').trim().slice(0, 80);
	return `${name}|${path}|${detail}`;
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
 * turn counts its own streak and resets the others; hitting a cap stops the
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
	// Sliding window of the last `maxCycleTurns` turn signatures, and the
	// failure cluster currently in progress.
	// Signature of the turn before the current one, so the failure cluster can
	// leave repeats to the streak above instead of counting them twice.
	let previousTurnSignature = '';
	let cycleWindow: string[] = [];
	let failureStreak = 0;
	let lastFailureTarget = '';

	const resetToolStreak = () => {
		lastToolSignature = '';
		repeatedToolCallCount = 0;
		repeatedToolCallTotal = 0;
		cycleWindow = [];
		failureStreak = 0;
		lastFailureTarget = '';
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
			if (repeated >= maxRepeatedToolCalls) {
				return `Model repeated the same tool call ${repeated} times in a row without making progress — stopping to avoid a loop (nanocoder.retries.maxRepeatedToolCalls = ${maxRepeatedToolCalls}).`;
			}
			lastToolSignature = signature;
			repeatedToolCallCount = repeated;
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
		 * are a 2- or 3-call pattern coming round again. A model alternating
		 * two edits, or rotating three reads, never emits the same signature
		 * twice in a row, so `toolCalls` above never sees it. Returns the stop
		 * message, or null.
		 */
		cycleToolCalls(turnToolCalls: ToolCall[]): string | null {
			if (maxCycleTurns <= 0) return null;
			const signature = computeToolCallSignature(turnToolCalls);
			if (!signature) return null;
			cycleWindow.push(signature);
			if (cycleWindow.length > maxCycleTurns) cycleWindow.shift();
			if (cycleWindow.length < maxCycleTurns) return null;
			const tail = cycleWindow.slice(-maxCycleTurns);
			// An unbroken run of one signature is the repeat guard's business,
			// including whatever cap the user gave it. Only real alternation
			// counts here.
			if (new Set(tail).size < 2) return null;
			for (const period of [2, 3]) {
				if (maxCycleTurns % period !== 0) continue;
				let isCycle = true;
				for (let i = 0; i < tail.length; i++) {
					if (tail[i] !== tail[i % period]) {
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
				lastFailureTarget = '';
				return null;
			}
			const byId = new Map<string, ToolCall>();
			for (const call of turnToolCalls) {
				if (call.id) byId.set(call.id, call);
			}
			const failures: string[] = [];
			const succeeded = new Set<string>();
			for (const result of results) {
				const call = byId.get(result.tool_call_id);
				const target = failureTarget(call, result.content ?? '');
				if (!call || !target) continue;
				const base = target.split('|').slice(0, 2).join('|');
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
				!succeeded.has(failures[0].split('|').slice(0, 2).join('|'))
					? failures[0]
					: '';
			if (!relevant) {
				failureStreak = 0;
				lastFailureTarget = '';
				return null;
			}
			failureStreak = relevant === lastFailureTarget ? failureStreak + 1 : 1;
			lastFailureTarget = relevant;
			if (failureStreak < maxFailuresPerTarget) return null;
			return `Model failed ${relevant.split('|')[0]} on ${relevant.split('|')[1] || 'the same target'} ${failureStreak} times in a row without making progress — re-read the file or change approach. Stopping to avoid a loop (nanocoder.retries.maxFailuresPerTarget = ${maxFailuresPerTarget}).`;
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
			lastFailureTarget = '';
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
