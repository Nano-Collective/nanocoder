import path from 'node:path';
import {useEffect} from 'react';
import {
	getTerminalTitleController,
	type TerminalTitleState,
} from '@/terminal/terminal-title';

export interface UseTerminalTitleOptions {
	/** False when the title is disabled or the run is not interactive. */
	enabled: boolean;
	/** Session name, when the user renamed the session. */
	sessionName?: string;
	state: TerminalTitleState;
}

/**
 * Mirror the session name and current state into the terminal title.
 *
 * Writes through the shared controller so `cli.tsx` can pop the saved title
 * from its shutdown handler even if React does not run this cleanup while
 * unmounting. A process killed with SIGKILL never reaches any cleanup path,
 * so the title may stick until the terminal or shell clears it.
 */
export function useTerminalTitle({
	enabled,
	sessionName,
	state,
}: UseTerminalTitleOptions): void {
	useEffect(() => {
		if (!enabled) return;
		const controller = getTerminalTitleController();
		return () => {
			controller.restore();
		};
	}, [enabled]);

	useEffect(() => {
		if (!enabled) return;
		const name =
			sessionName?.trim() || path.basename(process.cwd()) || 'nanocoder';
		getTerminalTitleController().update(name, state);
	}, [enabled, sessionName, state]);
}
