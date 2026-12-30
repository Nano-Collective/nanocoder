/**
 * Terminal window/tab title (OSC 2) for the interactive TUI.
 *
 * Several nanocoder sessions usually live side by side in tabs or tmux
 * windows. Setting the title to the project and the current state makes the
 * one that is waiting for approval visible from the tab bar, with no
 * notification permission and over SSH.
 *
 * The helper is Ink-free on purpose: it is a few escape sequences plus string
 * sanitising, so it can be unit-tested and written from the shutdown path
 * without pulling the renderer back in.
 */

const ESC = '\u001b';
const BEL = '\u0007';

/** How many visible characters the whole title may use. */
export const MAX_TERMINAL_TITLE_LENGTH = 30;

/** Environment variable that overrides `nanocoder.terminalTitle`. */
export const TERMINAL_TITLE_ENV = 'NANOCODER_TERMINAL_TITLE';

const TITLE_PREFIX = 'nanocoder: ';
const BARE_TITLE = 'nanocoder';

/**
 * Short markers for the states worth surfacing. Kept at the end of the title
 * so a tab that truncates from the right still shows the state, which is the
 * information the user is scanning the tab bar for. `idle` needs no marker.
 */
const STATE_LABELS = {
	idle: '',
	working: ' (working)',
	'needs-approval': ' (approval)',
	'needs-answer': ' (question)',
} as const;

export type TerminalTitleState = keyof typeof STATE_LABELS;

/** Save the current title on the terminal's title stack. */
export const PUSH_TITLE_SEQUENCE = `${ESC}[22;2t`;

/** Restore the title saved by {@link PUSH_TITLE_SEQUENCE}. */
export const POP_TITLE_SEQUENCE = `${ESC}[23;2t`;

/**
 * Remove control characters (including ESC and BEL, which would terminate or
 * break the OSC sequence) and collapse whitespace. A session name is user
 * controlled, so it must never be able to inject escape sequences.
 */
export function sanitizeTerminalTitleText(value: string): string {
	return value
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function truncateTitleText(value: string, max: number): string {
	if (value.length <= max) return value;
	if (max <= 1) return value.slice(0, Math.max(0, max));
	const cut = value.slice(0, max - 1);
	const last = cut.charCodeAt(cut.length - 1);
	// Do not split a surrogate pair: it renders as a replacement character.
	const safe = last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
	return `${safe}…`;
}

/**
 * Build the visible title, e.g. `nanocoder: my-app (approval)`.
 *
 * The state suffix is never truncated; the name is shortened (with an
 * ellipsis) to fit {@link MAX_TERMINAL_TITLE_LENGTH} instead.
 */
export function formatTerminalTitle(
	name: string,
	state: TerminalTitleState,
): string {
	const suffix = STATE_LABELS[state];
	const sanitized = sanitizeTerminalTitleText(name);
	if (sanitized === '') {
		return `${BARE_TITLE}${suffix}`;
	}
	const budget =
		MAX_TERMINAL_TITLE_LENGTH - TITLE_PREFIX.length - suffix.length;
	return `${TITLE_PREFIX}${truncateTitleText(sanitized, budget)}${suffix}`;
}

/** The OSC 2 sequence that sets the window/tab title. */
export function buildTerminalTitleSequence(title: string): string {
	return `${ESC}]2;${title}${BEL}`;
}

function parseBoolean(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const normalized = value.trim().toLowerCase();
	if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
	if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
	return undefined;
}

/**
 * Whether this terminal can be given a title at all.
 *
 * - Output that is not a TTY is a file or pipe; OSC bytes there corrupt the
 *   redirected stream.
 * - `TERM=dumb` is explicitly non-addressable.
 * - tmux and GNU screen only forward titles when configured to (`set-titles`,
 *   `allow-rename`, …), and the program cannot query that. They are skipped
 *   unless {@link TERMINAL_TITLE_ENV} explicitly enables the title, so a
 *   multiplexer never receives escape bytes it did not ask for.
 */
export function isTerminalTitleSupported(
	isTTY: boolean,
	env: NodeJS.ProcessEnv,
	explicitlyEnabled = false,
): boolean {
	if (!isTTY) return false;
	const term = (env.TERM ?? '').toLowerCase();
	if (term === 'dumb' || term === 'unknown') return false;
	if (
		!explicitlyEnabled &&
		(env.TMUX || env.STY || term.startsWith('screen'))
	) {
		return false;
	}
	return true;
}

export interface TerminalTitleSettings {
	/** `nanocoder.terminalTitle` from agents.config.json. Default true. */
	configured?: boolean;
	/** True when `--no-title` was passed. */
	noTitle?: boolean;
	env?: NodeJS.ProcessEnv;
	isTTY?: boolean;
}

/**
 * Resolve the three on/off inputs. Precedence: `--no-title` (wins over
 * everything), then the environment variable, then `nanocoder.terminalTitle`,
 * then on. Support checks come last, so a terminal that cannot take a title
 * stays untouched even when the user asked for one.
 */
export function resolveTerminalTitleEnabled(
	settings: TerminalTitleSettings = {},
): boolean {
	const env = settings.env ?? process.env;
	const isTTY = settings.isTTY ?? Boolean(process.stdout.isTTY);
	const envValue = parseBoolean(env[TERMINAL_TITLE_ENV]);
	if (settings.noTitle) return false;
	const enabled = envValue ?? settings.configured ?? true;
	if (!enabled) return false;
	return isTerminalTitleSupported(isTTY, env, envValue === true);
}

export type TerminalTitleWrite = (data: string) => void;

export interface TerminalTitleController {
	/** Write the title for `name` and `state`, unless it is already showing. */
	update(name: string, state: TerminalTitleState): void;
	/** Pop the saved title. Safe to call more than once. */
	restore(): void;
}

export interface TerminalTitleDependencies {
	write: TerminalTitleWrite;
}

/**
 * Stateful writer that pushes the previous title once, updates the visible
 * title only when it changes, and pops the saved title on restore. The push
 * happens lazily on the first update so a controller that never shows a title
 * (disabled, or the app exited before rendering) writes nothing.
 */
export function createTerminalTitleController(
	dependencies: TerminalTitleDependencies,
): TerminalTitleController {
	let current: string | null = null;
	let pushed = false;

	return {
		update(name, state) {
			const title = formatTerminalTitle(name, state);
			if (title === current) return;
			if (!pushed) {
				dependencies.write(PUSH_TITLE_SEQUENCE);
				pushed = true;
			}
			dependencies.write(buildTerminalTitleSequence(title));
			current = title;
		},
		restore() {
			if (!pushed) return;
			dependencies.write(POP_TITLE_SEQUENCE);
			pushed = false;
			current = null;
		},
	};
}

let processController: TerminalTitleController | null = null;
let exitHookInstalled = false;

/**
 * The controller the TUI writes through. Shared so the shutdown path
 * (`cli.tsx`) can restore the title even if React never runs the hook's
 * cleanup while unmounting, and so the `process.exit` hook below sees the
 * same pushed state.
 */
export function getTerminalTitleController(): TerminalTitleController {
	if (!processController) {
		processController = createTerminalTitleController({
			write: data => process.stdout.write(data),
		});
	}
	if (!exitHookInstalled) {
		exitHookInstalled = true;
		// `process.exit()` skips the shutdown handlers but still runs `exit`
		// listeners. A signal the process does not handle (SIGKILL) runs
		// nothing, so the title can stick in that case.
		process.on('exit', () => {
			try {
				processController?.restore();
			} catch {
				// The stream may already be torn down; never change the exit code
				// just because the title could not be popped.
			}
		});
	}
	return processController;
}
