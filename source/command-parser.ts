import type {ParsedCommand} from '@/types/index';

export function parseInput(input: string): ParsedCommand {
	const trimmed = input.trim();

	// Check for bash command (prefixed with !)
	if (trimmed.startsWith('!')) {
		const bashCommand = trimmed.slice(1).trim();
		return {
			isCommand: false, // Not a regular command
			isBashCommand: true,
			bashCommand: bashCommand,
		};
	}

	// Check for regular command (prefixed with /)
	if (!trimmed.startsWith('/')) {
		return {isCommand: false};
	}

	const commandText = trimmed.slice(1);
	if (!commandText) {
		return {isCommand: true, command: '', args: [], fullCommand: ''};
	}

	const parts = splitArguments(commandText);
	const command = parts[0] ?? '';

	// If the command part contains a slash, it's likely a file path, not a slash command!
	if (command.includes('/')) {
		return {isCommand: false};
	}

	const args = parts.slice(1);

	return {
		isCommand: true,
		command,
		args,
		fullCommand: commandText,
	};
}

/**
 * Splits slash-command arguments on whitespace while keeping quoted text
 * together, so `/export "my notes.md"` yields a single `my notes.md` argument.
 *
 * - Double and single quotes group text and are removed from the argument.
 * - A backslash escapes the next character outside quotes (`my\ notes.md`),
 *   and escapes a quote or backslash inside double quotes.
 * - An unterminated quote keeps the rest of the input as one argument.
 */
export function splitArguments(text: string): string[] {
	const args: string[] = [];
	let current = '';
	let inToken = false;
	let quote: '"' | "'" | null = null;

	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		const next = text[i + 1];

		if (quote) {
			if (char === quote) {
				quote = null;
			} else if (
				char === '\\' &&
				quote === '"' &&
				(next === '"' || next === '\\')
			) {
				current += next;
				i++;
			} else {
				current += char;
			}
			continue;
		}

		if (char === '"' || char === "'") {
			quote = char;
			inToken = true;
			continue;
		}

		if (char === '\\' && next !== undefined) {
			current += next;
			inToken = true;
			i++;
			continue;
		}

		if (/\s/.test(char)) {
			if (inToken) {
				args.push(current);
				current = '';
				inToken = false;
			}
			continue;
		}

		current += char;
		inToken = true;
	}

	if (inToken) {
		args.push(current);
	}

	return args;
}
