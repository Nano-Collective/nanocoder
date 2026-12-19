/**
 * Terminal modes the CLI turns on itself, outside Ink: the alternate screen,
 * mouse reporting and bracketed paste. Ink's `suspendTerminal()` hands back
 * only what Ink owns (raw mode, the kitty keyboard protocol, its frame), so a
 * child process that takes the terminal (an `$EDITOR`) also needs these off
 * while it runs and back on afterwards.
 *
 * `cli.tsx` registers the pair once it has set the modes up. Without a
 * registration (inline mode without a TTY, tests) the hand-off does nothing.
 */
export interface TerminalHandoff {
	/** Put the terminal back the way a shell expects it. */
	release: () => void;
	/** Turn the CLI's own modes back on. */
	reclaim: () => void;
}

let handoff: TerminalHandoff | null = null;

export function registerTerminalHandoff(next: TerminalHandoff | null): void {
	handoff = next;
}

/** Run `fn` with the CLI's own terminal modes released, then reclaim them. */
export function withTerminalHandedOff<T>(fn: () => T): T {
	const active = handoff;
	active?.release();
	try {
		return fn();
	} finally {
		active?.reclaim();
	}
}
