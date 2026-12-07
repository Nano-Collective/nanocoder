export type TerminalTitleState =
	| 'idle'
	| 'working'
	| 'needs approval'
	| 'waiting for answer';

export interface TerminalTitleController {
	push: () => void;
	update: (label: string, state: TerminalTitleState) => void;
	restore: () => void;
}

export interface TerminalTitleOptions {
	write?: (sequence: string) => void;
	isTTY?: boolean;
	enabled?: boolean;
}

const PUSH_TITLE_SEQ = '\x1b[22;2t';
const POP_TITLE_SEQ = '\x1b[23;2t';

export function sanitizeTitleText(text: string): string {
	let cleaned = '';
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		// Strip C0 (0x00-0x1f), DEL (0x7f), and C1 (0x80-0x9f) control characters
		// so untrusted session/folder names cannot inject terminal escape sequences.
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
			cleaned += ' ';
		} else {
			cleaned += text[i];
		}
	}
	return cleaned.replace(/\s+/g, ' ').trim();
}

export function formatTerminalTitle(
	label: string,
	state: TerminalTitleState,
): string {
	const cleanLabel = sanitizeTitleText(label);
	return cleanLabel
		? `nanocoder: ${cleanLabel} (${state})`
		: `nanocoder (${state})`;
}

export function createTerminalTitleController(
	options: TerminalTitleOptions = {},
): TerminalTitleController {
	const enabled = options.enabled ?? true;
	const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
	const write =
		options.write ??
		((sequence: string) => {
			process.stdout.write(sequence);
		});

	let pushed = false;
	let lastTitle: string | null = null;

	return {
		push() {
			if (!enabled || !isTTY || pushed) return;
			pushed = true;
			write(PUSH_TITLE_SEQ);
		},
		update(label: string, state: TerminalTitleState) {
			if (!enabled || !isTTY) return;
			const title = formatTerminalTitle(label, state);
			if (title === lastTitle) return;
			lastTitle = title;
			write(`\x1b]2;${title}\x07`);
		},
		restore() {
			if (!enabled || !isTTY || !pushed) return;
			pushed = false;
			lastTitle = null;
			write(POP_TITLE_SEQ);
		},
	};
}
