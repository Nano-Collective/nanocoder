/**
 * Which argv entries after `run` are the prompt, and which are flags.
 *
 * This lives in its own module for one reason: it used to live inside
 * `cli.tsx` with a hand-written copy of itself in `cli.spec.ts`, and the copy
 * fell six flags behind the original — `--mode`, `--json`, `--output-format`,
 * `--trust-directory` and the alt-screen pair were stripped by the parser and
 * left in the prompt by the copy. The tests passed against a parser nobody
 * ships. A duplicate that can drift will, and no test written against the
 * duplicate can notice, because it is testing the duplicate.
 *
 * Deliberately free of imports: `cli.tsx` keeps its top-level import graph
 * empty so `--version` and `--help` stay a fast path, and this must not be
 * what breaks that.
 */

/** A flag taking a value: `--flag value` or `--flag=value`. */
const VALUED_FLAGS = [
	'--add-dir',
	'--add-dir-ro',
	'--vscode-port',
	'--provider',
	'--model',
	'--context-max',
	'--mode',
	'--output-format',
	'--prompt-file',
	'--allowed-tools',
	'--disallowed-tools',
	'--json-schema',
	'--profile',
	'--restricted-scope',
] as const;

/** A flag standing alone. */
const BARE_FLAGS = [
	'--vscode',
	'--json',
	'--trust-directory',
	'--plain',
	'--no-plain',
	'--no-color',
	'--alt-screen',
	'--no-alt-screen',
	// Display concerns, like the alt-screen pair above. Meaningless on a
	// non-interactive run, but a user who passes one should not have it become
	// the first two words of their prompt.
	'--mouse',
	'--no-mouse',
	'--no-title',
	'--telemetry',
	'--continue',
	'-c',
	'--save-session',
] as const;

// After run, a bare --vscode-port followed by prose can be part of a
// question. Fused options and numeric-looking values still get validated.
export function isPortMention(args: readonly string[], index: number): boolean {
	const value = args[index + 1];
	return (
		args[index] === '--vscode-port' &&
		Boolean(value) &&
		/^\p{L}/u.test(value) &&
		argsBeforeRun(args).length < index &&
		// Once a port is set, later occurrences remain duplicate options.
		!args
			.slice(0, index)
			.some(arg => arg === '--vscode-port' || arg.startsWith('--vscode-port='))
	);
}

/**
 * The prompt built from the words after `run`, with every known flag removed.
 * Returns undefined when there is no `run` command, or nothing after it.
 */
export function parseRunPrompt(args: string[]): string | undefined {
	const runCommandIndex = args.indexOf('run');
	if (runCommandIndex === -1 || !args[runCommandIndex + 1]) {
		return undefined;
	}

	const afterRunArgs = args.slice(runCommandIndex + 1);
	const promptArgs: string[] = [];
	for (let i = 0; i < afterRunArgs.length; i++) {
		const arg = afterRunArgs[i];
		if (isPortMention(args, runCommandIndex + 1 + i)) {
			promptArgs.push(arg);
			continue;
		}
		if (VALUED_FLAGS.some(flag => arg === flag)) {
			i++; // skip the value too
			continue;
		}
		if (VALUED_FLAGS.some(flag => arg.startsWith(`${flag}=`))) {
			continue; // fused form carries its own value
		}
		// Short forms count only before the first prompt word: `run why does gcc -c
		// fail` is a question about `-c`, not a request to continue a session.
		if (promptArgs.length > 0 && (arg === '-c' || arg === '-r')) {
			promptArgs.push(arg);
			continue;
		}
		if (BARE_FLAGS.some(flag => arg === flag)) {
			continue;
		}
		if (arg === '--resume' || arg === '-r') {
			i++; // session id, required for run
			continue;
		}
		promptArgs.push(arg);
	}
	return promptArgs.join(' ');
}

/**
 * The arguments that can be top-level options: everything before `run`. The
 * words after it are prompt text, so `run go test -v` must not trigger the
 * `--version` fast path.
 */
export function argsBeforeRun(args: readonly string[]): readonly string[] {
	const runCommandIndex = args.indexOf('run');
	return runCommandIndex === -1 ? args : args.slice(0, runCommandIndex);
}

/**
 * Where `--continue`/`-c` and `--resume`/`-r` were given, by the same rule
 * `parseRunPrompt` uses: a short form after the first prompt word is text.
 */
export function findSessionFlags(args: readonly string[]): {
	continueRequested: boolean;
	/** Index of the resume flag in `args`, or -1. */
	resumeIndex: number;
} {
	const runIndex = args.indexOf('run');
	let shortFormsEnd = args.length;
	for (let i = runIndex + 1; runIndex !== -1 && i < args.length; i++) {
		const arg = args[i];
		if (
			VALUED_FLAGS.some(flag => arg === flag) ||
			arg === '--resume' ||
			arg === '-r'
		) {
			i++;
		} else if (
			!BARE_FLAGS.some(flag => arg === flag) &&
			!VALUED_FLAGS.some(flag => arg.startsWith(`${flag}=`))
		) {
			shortFormsEnd = i;
			break;
		}
	}
	const options = args.slice(0, shortFormsEnd);
	return {
		continueRequested: args.includes('--continue') || options.includes('-c'),
		resumeIndex: args.findIndex(
			(arg, index) =>
				arg === '--resume' || (arg === '-r' && index < shortFormsEnd),
		),
	};
}

/** The top-level `--version` / `-v` fast path: the flag before `run`. */
export function wantsVersion(args: readonly string[]): boolean {
	const options = argsBeforeRun(args);
	return options.includes('--version') || options.includes('-v');
}

const isHelpFlag = (arg: string | undefined) =>
	arg === '--help' || arg === '-h';

/**
 * The top-level `--help` / `-h` fast path: the flag before `run`, or as the
 * only word after it. `nanocoder run --help` asks for help, not for an agent
 * turn whose prompt is "--help"; with other words after `run` the flag is
 * prompt text like any other.
 */
export function wantsHelp(args: readonly string[]): boolean {
	const options = argsBeforeRun(args);
	if (options.some(isHelpFlag)) return true;
	const afterRun = args.slice(options.length + 1);
	return (
		options.length < args.length &&
		afterRun.length === 1 &&
		isHelpFlag(afterRun[0])
	);
}

/** Flags taking a value. Exported so tests cover them from the source list. */
export const RUN_FLAGS_WITH_VALUES: readonly string[] = VALUED_FLAGS;

/** Flags standing alone. Exported for the same reason. */
export const RUN_FLAGS_STANDALONE: readonly string[] = BARE_FLAGS;

/** Every flag this parser removes. */
export const KNOWN_RUN_FLAGS: readonly string[] = [
	...VALUED_FLAGS,
	...BARE_FLAGS,
	'--resume',
	'-r',
];

/**
 * `--prompt-file -` means "read the prompt from stdin", the usual Unix
 * spelling. Without it a Windows user has no way to say so (`/dev/stdin` does
 * not exist there) and a Unix user has to know about the device file.
 */
export const STDIN_PROMPT_FILE = '-';

/** Slice to at most `max` UTF-16 units without leaving half a surrogate pair. */
function sliceWholeCharacters(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const last = cut.charCodeAt(cut.length - 1);
	// A high surrogate at the end has lost its pair to the cut.
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * Read piped text from `stream`, stopping once more than `max` characters have
 * arrived.
 *
 * Reads at most `max + 1` characters: the extra one is how the caller learns
 * the input was longer than the cap, without buffering a pipe of unbounded
 * size just to measure it. Stopping early destroys the stream, which hands the
 * writer a closed pipe instead of making it wait on a reader that has gone.
 *
 * `idle.onIdle` runs once if nothing has arrived after `idle.afterMs`: an open
 * pipe that never sends anything or closes otherwise blocks with no output.
 */
export async function readStdinText(
	stream: AsyncIterable<string | Uint8Array>,
	max: number,
	idle?: {afterMs: number; onIdle: () => void},
): Promise<string> {
	const decoder = new TextDecoder('utf-8');
	let text = '';
	const timer = idle ? setTimeout(idle.onIdle, idle.afterMs) : undefined;
	try {
		for await (const chunk of stream) {
			clearTimeout(timer);
			text +=
				typeof chunk === 'string'
					? chunk
					: decoder.decode(chunk, {stream: true});
			if (text.length > max) break;
		}
	} finally {
		clearTimeout(timer);
	}
	return text;
}

/**
 * Fold piped stdin into the run prompt.
 *
 * - No usable stdin (empty, or only whitespace): the prompt is unchanged, so a
 *   non-TTY with nothing piped (CI with stdin on /dev/null) behaves as before.
 * - Stdin and a prompt: the text follows the prompt in a <stdin> block, so the
 *   model can tell the instruction from the material it applies to.
 * - Stdin alone: the text is the prompt.
 *
 * Text over `max` characters is cut (never mid-surrogate-pair) and says so,
 * so neither the model nor the person reading the transcript takes a partial
 * pipe for the whole thing.
 */
export function composePromptWithStdin(
	prompt: string | undefined,
	stdin: string,
	max: number,
): string | undefined {
	if (!stdin.trim()) return prompt;

	const truncated = stdin.length > max;
	let body = sliceWholeCharacters(stdin, max).trimEnd();
	if (truncated) {
		body += `\n\n[stdin truncated - kept the first ${body.length} characters]`;
	}

	if (!prompt?.trim()) return body;
	return `${prompt}\n\n<stdin>\n${body}\n</stdin>`;
}
