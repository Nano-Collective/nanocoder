import path from 'node:path';
import type {DenyReadMatch} from '@/utils/fs/deny-read';

/**
 * Best-effort denyRead check for execute_bash.
 *
 * Looks for the obvious ways a command prints or copies a file: `cat`, `head`,
 * `tail`, `less`, `more` and `cp` (its sources, not the destination) with a
 * literal path argument, and `< file` input redirection on any command. It
 * splits the command on `;`, `&&`, `||`, `|`, `&`, newlines and parentheses
 * outside quotes, drops leading `VAR=value` assignments and wrappers such as
 * `sudo` or `env`, and expands `~` and `$HOME`.
 *
 * This is NOT a security boundary. A shell has endless other ways to read a
 * file (`grep '' .env`, `python -c ...`, `base64`, a variable holding the
 * path, a `cd` first, `$(...)` inside quotes). It exists to stop a model from
 * casually `cat`-ing a secret after read_file refused it; the OS sandbox and
 * approval prompts are what actually constrain execute_bash.
 */

const READ_COMMANDS = new Set(['cat', 'head', 'tail', 'less', 'more', 'cp']);

/** Words that run the next word as the command. */
const COMMAND_WRAPPERS = new Set([
	'sudo',
	'command',
	'exec',
	'nohup',
	'time',
	'env',
	'nice',
	'xargs',
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Split `command` into simple commands, each a list of words with quotes
 * removed. Separators inside quotes are kept as text.
 */
function splitSimpleCommands(command: string): string[][] {
	const commands: string[][] = [];
	let words: string[] = [];
	let word = '';
	let inWord = false;
	let quote: '"' | "'" | null = null;

	const endWord = () => {
		if (inWord) words.push(word);
		word = '';
		inWord = false;
	};
	const endCommand = () => {
		endWord();
		if (words.length > 0) commands.push(words);
		words = [];
	};

	const text = command.replace(/\\\r?\n/g, ' ');
	for (let i = 0; i < text.length; i++) {
		const char = text[i] as string;
		if (quote) {
			if (char === quote) {
				quote = null;
			} else if (char === '\\' && quote === '"' && i + 1 < text.length) {
				word += text[++i];
			} else {
				word += char;
			}
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			inWord = true;
			continue;
		}
		if (char === '\\' && i + 1 < text.length) {
			word += text[++i];
			inWord = true;
			continue;
		}
		if (/[;&|\n()`]/.test(char)) {
			endCommand();
			continue;
		}
		if (char === '<' || char === '>') {
			// Redirections become their own words (`<`, `>`, `>>`, `2>`), so
			// the word after them is known to be a redirection target.
			const fd = /^\d+$/.test(word) ? word : '';
			if (fd) {
				word = '';
				inWord = false;
			} else {
				endWord();
			}
			let operator = `${fd}${char}`;
			while (text[i + 1] === '<' || text[i + 1] === '>') {
				operator += text[++i];
			}
			if (text[i + 1] === '&') operator += text[++i];
			words.push(operator);
			continue;
		}
		if (/\s/.test(char)) {
			endWord();
			continue;
		}
		word += char;
		inWord = true;
	}
	endCommand();
	return commands;
}

function isRedirection(word: string): boolean {
	return /^\d*(<|>)/.test(word);
}

/** Paths a simple command reads, as written (before `~` expansion). */
function readPaths(words: string[]): string[] {
	const paths: string[] = [];
	const args: string[] = [];
	for (let i = 0; i < words.length; i++) {
		const word = words[i] as string;
		if (isRedirection(word)) {
			const target = words[i + 1];
			// `<` reads its target; `<<` is a here-doc and `>`/`<&` are not reads.
			if (/^\d*<$/.test(word) && target !== undefined) paths.push(target);
			i++;
			continue;
		}
		args.push(word);
	}

	let index = 0;
	while (index < args.length) {
		const word = args[index] as string;
		if (ASSIGNMENT.test(word)) {
			index++;
			continue;
		}
		if (COMMAND_WRAPPERS.has(path.basename(word))) {
			index++;
			// Skip the wrapper's own flags (`sudo -u root`, `env -i`).
			while (args[index]?.startsWith('-')) index++;
			continue;
		}
		break;
	}

	const name = args[index];
	if (name === undefined || !READ_COMMANDS.has(path.basename(name))) {
		return paths;
	}

	const operands: string[] = [];
	let endOfOptions = false;
	for (const word of args.slice(index + 1)) {
		if (!endOfOptions && word === '--') {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && word.startsWith('-') && word !== '-') continue;
		operands.push(word);
	}
	// `cp` writes its last operand: only the sources are reads.
	if (path.basename(name) === 'cp') operands.pop();
	return [...paths, ...operands];
}

function expandHome(word: string, homeDir: string): string | null {
	const expanded = word
		.replace(/^~(?=$|\/)/, () => homeDir)
		.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, () => homeDir);
	// Any other variable or substitution has a value only the shell knows.
	return expanded.includes('$') ? null : expanded;
}

export interface DeniedBashRead {
	/** The path argument as written in the command. */
	path: string;
	match: DenyReadMatch;
}

/**
 * The first literal path in `command` that an obvious read command would read
 * and that `isDenied` rejects, or null.
 */
export function findDeniedBashRead(
	command: string,
	options: {
		cwd: string;
		homeDir: string;
		match: (absolutePath: string) => DenyReadMatch | null;
	},
): DeniedBashRead | null {
	for (const words of splitSimpleCommands(command)) {
		for (const written of readPaths(words)) {
			if (!written || written === '-') continue;
			const expanded = expandHome(written, options.homeDir);
			if (expanded === null) continue;
			const match = options.match(path.resolve(options.cwd, expanded));
			if (match) return {path: written, match};
		}
	}
	return null;
}
