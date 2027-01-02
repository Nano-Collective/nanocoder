import {stripVTControlCharacters} from 'node:util';
import type {BashExecutionState} from '@/services/bash-executor';

/** The reasons bashExecutor.cancel records when a person stopped the command. */
const CANCEL_REASON = /^(?:Cancelled|Killed by user)/;

export interface BashOutcome {
	status: 'succeeded' | 'failed' | 'cancelled';
	/** "exit code 1", "timed out…", "cancelled"; empty on success. */
	detail: string;
}

/** How a finished command ended, in the words the transcript uses for it. */
export function describeBashOutcome(state: BashExecutionState): BashOutcome {
	if (state.error !== null && CANCEL_REASON.test(state.error)) {
		return {status: 'cancelled', detail: 'cancelled'};
	}
	if (state.error !== null) return {status: 'failed', detail: state.error};
	if (state.exitCode !== 0) {
		return {
			status: 'failed',
			// No exit code and no error: something outside nanocoder killed it.
			detail:
				state.exitCode === null
					? 'killed by a signal'
					: `exit code ${state.exitCode}`,
		};
	}
	return {status: 'succeeded', detail: ''};
}

/** The last `count` non-empty output lines, stderr after stdout. */
export function lastOutputLines(
	state: BashExecutionState,
	count: number,
): {lines: string[]; hiddenCount: number} {
	const all = stripVTControlCharacters(`${state.fullOutput}\n${state.stderr}`)
		.split('\n')
		// A progress bar redraws its line after each CR; only the last one shows.
		.map(line => line.trimEnd().split('\r').at(-1)?.replace(/\t/g, '  ') ?? '')
		.filter(line => line.trim() !== '');
	const lines = all.slice(-count);
	return {lines, hiddenCount: all.length - lines.length};
}
