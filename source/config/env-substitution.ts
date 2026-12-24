import {notifyError} from '@/utils/message-queue-core';

const VAR_NAME_START = /[A-Z_]/;
const VAR_NAME_CHAR = /[A-Z0-9_]/;

/**
 * One piece of a config string: literal text, or an environment variable
 * reference. `defaultValue` is the raw text after `:-` in `${VAR:-default}`,
 * which can itself hold references, `$$` escapes and nested `${...}`.
 */
export type EnvToken =
	| {kind: 'text'; value: string}
	| {kind: 'escape'}
	| {kind: 'reference'; name: string; defaultValue?: string};

function readName(str: string, start: number): number {
	if (start >= str.length || !VAR_NAME_START.test(str[start] ?? '')) {
		return start;
	}
	let end = start + 1;
	while (end < str.length && VAR_NAME_CHAR.test(str[end] ?? '')) end++;
	return end;
}

// Index of the `}` that closes a `${` opened before `start`, counting nested
// `${` so `${A:-${B:-x}}` closes at the last brace. -1 when unbalanced.
function findClosingBrace(str: string, start: number): number {
	let depth = 1;
	for (let i = start; i < str.length; i++) {
		if (str[i] === '$' && str[i + 1] === '$') {
			i++;
		} else if (str[i] === '$' && str[i + 1] === '{') {
			depth++;
			i++;
		} else if (str[i] === '}') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/**
 * Split a string into literal text and `$$`, `${VAR}`, `${VAR:-default}` and
 * `$VAR` references. Exported so the credential scanner reads references
 * exactly as they are expanded.
 */
export function tokenizeEnvReferences(str: string): EnvToken[] {
	const tokens: EnvToken[] = [];
	let text = '';
	const flushText = () => {
		if (text) tokens.push({kind: 'text', value: text});
		text = '';
	};

	let i = 0;
	while (i < str.length) {
		if (str[i] !== '$') {
			text += str[i];
			i++;
			continue;
		}

		if (str[i + 1] === '$') {
			flushText();
			tokens.push({kind: 'escape'});
			i += 2;
			continue;
		}

		if (str[i + 1] === '{') {
			const nameEnd = readName(str, i + 2);
			const name = str.slice(i + 2, nameEnd);
			if (name && str[nameEnd] === '}') {
				flushText();
				tokens.push({kind: 'reference', name});
				i = nameEnd + 1;
				continue;
			}
			if (name && str.startsWith(':-', nameEnd)) {
				const close = findClosingBrace(str, nameEnd + 2);
				if (close !== -1) {
					flushText();
					tokens.push({
						kind: 'reference',
						name,
						defaultValue: str.slice(nameEnd + 2, close),
					});
					i = close + 1;
					continue;
				}
			}
			// Not a valid reference (lowercase name, unbalanced braces): literal.
			text += '$';
			i++;
			continue;
		}

		const nameEnd = readName(str, i + 1);
		if (nameEnd > i + 1) {
			flushText();
			tokens.push({kind: 'reference', name: str.slice(i + 1, nameEnd)});
			i = nameEnd;
			continue;
		}

		text += '$';
		i++;
	}

	flushText();
	return tokens;
}

// Expand environment variable references in a string
function expandEnvVar(str: string): string {
	if (typeof str !== 'string') {
		return str;
	}

	return tokenizeEnvReferences(str)
		.map(token => {
			if (token.kind === 'text') return token.value;
			if (token.kind === 'escape') return '$';

			const envValue = process.env[token.name];

			// Like the shell's `${VAR:-default}`, the default applies when VAR is
			// unset or empty, and is itself expanded. Bare `$VAR` and `${VAR}`
			// keep an empty value.
			if (token.defaultValue !== undefined && !envValue) {
				return expandEnvVar(token.defaultValue);
			}

			if (envValue !== undefined) {
				return envValue;
			}

			notifyError(
				`Environment variable ${token.name} not found in config, using empty string`,
			);

			return '';
		})
		.join('');
}

// Recursively substitute environment variables in objects, arrays, and strings
export function substituteEnvVars<T>(value: T): T {
	if (value === null || value === undefined) {
		return value;
	}

	if (typeof value === 'string') {
		return expandEnvVar(value) as T;
	}

	if (Array.isArray(value)) {
		return value.map((item: unknown) => substituteEnvVars(item)) as T;
	}

	if (typeof value === 'object') {
		const result: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(value)) {
			// Skip __proto__ to prevent prototype pollution when parsing user JSON
			if (key === '__proto__') continue;
			result[key] = substituteEnvVars(val);
		}

		return result as T;
	}

	return value;
}
