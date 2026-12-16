import {readFileSync} from 'fs';
import {parseSubscribeBlockOrWarn} from '@/skills/parse-subscribe';
import type {CustomCommandMetadata, ParsedCustomCommand} from '@/types/index';
import type {SkillTrigger} from '@/types/skills';
import {parseYamlObject, splitFrontmatter} from '@/utils/frontmatter';
import {notifyError} from '@/utils/message-queue-core';

/**
 * Set of frontmatter keys that are always parsed as arrays
 */
const ARRAY_KEYS = new Set([
	'aliases',
	'parameters',
	'tags',
	'triggers',
	'examples',
	'references',
	'dependencies',
]);

/**
 * Set of frontmatter keys that are parsed as numbers
 */
const NUMBER_KEYS = new Set(['estimated-tokens']);

// Strip surrounding quotes only when both ends match (' or ")
function stripMatchingQuotes(value: string): string {
	if (
		value.length >= 2 &&
		((value[0] === '"' && value[value.length - 1] === '"') ||
			(value[0] === "'" && value[value.length - 1] === "'"))
	) {
		return value.slice(1, -1);
	}
	return value;
}

// Split an inline array body on commas outside single or double quotes
function splitInlineArray(content: string): string[] {
	const items: string[] = [];
	let current = '';
	let inSingleQuote = false;
	let inDoubleQuote = false;

	for (let i = 0; i < content.length; i++) {
		const char = content[i];
		if (
			char === "'" &&
			!inDoubleQuote &&
			(inSingleQuote || current.trim() === '')
		) {
			inSingleQuote = !inSingleQuote;
			current += char;
		} else if (
			char === '"' &&
			!inSingleQuote &&
			(inDoubleQuote || current.trim() === '')
		) {
			inDoubleQuote = !inDoubleQuote;
			current += char;
		} else if (char === ',' && !inSingleQuote && !inDoubleQuote) {
			items.push(current);
			current = '';
		} else {
			current += char;
		}
	}

	items.push(current);
	return items;
}

/**
 * Parse a value that may be a JSON-style array or a single item.
 * Returns an array of strings.
 */
function parseArrayValue(value: string): string[] {
	const trimmed = value.trim();
	if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
		const content = trimmed.slice(1, -1);
		return splitInlineArray(content)
			.map(s => stripMatchingQuotes(s.trim()))
			.filter(s => s.length > 0);
	}
	const cleaned = stripMatchingQuotes(trimmed);
	return cleaned ? [cleaned] : [];
}

/**
 * Enhanced YAML frontmatter parser with support for multi-line strings,
 * arrays, and all command/skill metadata fields.
 */
function parseEnhancedFrontmatter(frontmatter: string): CustomCommandMetadata {
	const raw: Record<string, unknown> = {};
	const lines = frontmatter.split('\n');
	let currentKey: string | null = null;
	let currentValue: string[] = [];
	let isMultiline = false;
	let indentLevel = -1;

	const storeValue = (key: string, value: string) => {
		const trimmedValue = value.trim();

		if (ARRAY_KEYS.has(key)) {
			raw[key] = parseArrayValue(trimmedValue);
		} else if (NUMBER_KEYS.has(key)) {
			const num = Number(trimmedValue);
			if (!Number.isNaN(num)) {
				raw[key] = num;
			}
		} else {
			raw[key] = stripMatchingQuotes(trimmedValue);
		}
	};

	const flushMultiline = () => {
		if (currentKey && currentValue.length > 0) {
			storeValue(currentKey, currentValue.join('\n').trim());
		}
		isMultiline = false;
		currentKey = null;
		currentValue = [];
		indentLevel = -1;
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? '';
		const trimmedLine = line.trim();

		// Block scalar content comes first: inside a | or > block, blank lines
		// and lines starting with # are content, not comments.
		if (isMultiline && currentKey) {
			if (!trimmedLine) {
				currentValue.push('');
				continue;
			}

			const lineIndent = line.length - line.trimStart().length;
			if (indentLevel === -1 && lineIndent > 0) {
				indentLevel = lineIndent;
			}

			if (indentLevel !== -1 && lineIndent >= indentLevel) {
				currentValue.push(line.slice(indentLevel));
				continue;
			}

			// Less indented line ends the block; reprocess it as a regular line
			flushMultiline();
		}

		// Skip empty lines and comments
		if (!trimmedLine || trimmedLine.startsWith('#')) {
			continue;
		}

		// Check for YAML dash syntax (array items)
		if (
			trimmedLine.startsWith('- ') &&
			currentKey &&
			ARRAY_KEYS.has(currentKey)
		) {
			const arrayItem = stripMatchingQuotes(trimmedLine.slice(2).trim());
			const arr = (raw[currentKey] as string[]) ?? [];
			arr.push(arrayItem);
			raw[currentKey] = arr;
			continue;
		}

		{
			const colonIndex = findColonOutsideQuotes(line);
			if (colonIndex !== -1) {
				const value = line.slice(colonIndex + 1).trim();
				if (isBlockScalarIndicator(value)) {
					currentKey = line.slice(0, colonIndex).trim();
					isMultiline = true;
					currentValue = [];
					indentLevel = -1;
					continue;
				}
			}
		}

		// Handle regular key-value pairs — find colon outside quotes
		const colonIndex = findColonOutsideQuotes(line);
		if (colonIndex === -1) continue;

		const key = line.slice(0, colonIndex).trim();
		const value = line.slice(colonIndex + 1).trim();

		if (value) {
			storeValue(key, value);
			currentKey = key; // For potential array items following
		} else {
			currentKey = key; // Key with no immediate value, might have array items below
		}
	}

	if (isMultiline) flushMultiline();

	return mapRawToMetadata(raw);
}

function isBlockScalarIndicator(value: string): boolean {
	return /^[|>](?:[+-]?\d*|\d+[+-]?)$/.test(value);
}

/**
 * Find the first colon that is not inside single or double quotes.
 */
function findColonOutsideQuotes(line: string): number {
	let inSingleQuote = false;
	let inDoubleQuote = false;

	for (let i = 0; i < line.length; i++) {
		const char = line[i];

		if (char === "'" && !inDoubleQuote) {
			inSingleQuote = !inSingleQuote;
		} else if (char === '"' && !inSingleQuote) {
			inDoubleQuote = !inDoubleQuote;
		} else if (char === ':' && !inSingleQuote && !inDoubleQuote) {
			return i;
		}
	}

	return -1;
}

/**
 * Map raw parsed key-value pairs to typed CustomCommandMetadata.
 */
function mapRawToMetadata(raw: Record<string, unknown>): CustomCommandMetadata {
	const metadata: CustomCommandMetadata = {};

	if (raw.description) metadata.description = raw.description as string;
	if (raw.aliases) metadata.aliases = raw.aliases as string[];
	if (raw.parameters) metadata.parameters = raw.parameters as string[];
	if (raw.tags) metadata.tags = raw.tags as string[];
	if (raw.triggers) metadata.triggers = raw.triggers as string[];
	if (typeof raw['estimated-tokens'] === 'number')
		metadata.estimatedTokens = raw['estimated-tokens'];
	if (raw.category) metadata.category = raw.category as string;
	if (raw.version) metadata.version = raw.version as string;
	if (raw.author) metadata.author = raw.author as string;
	if (raw.examples) metadata.examples = raw.examples as string[];
	if (raw.references) metadata.references = raw.references as string[];
	if (raw.dependencies) metadata.dependencies = raw.dependencies as string[];

	return metadata;
}

/**
 * Parse a markdown file with optional YAML frontmatter
 */
export function parseCommandFile(filePath: string): ParsedCustomCommand {
	const fileContent = readFileSync(filePath, 'utf-8');
	const split = splitFrontmatter(fileContent);

	// Preserve historical behavior: files with frontmatter but no body fall
	// through to "entire file is content" so the metadata block isn't silently
	// hidden from the user.
	if (split.hasFrontmatter && split.frontmatter && split.body) {
		let metadata: CustomCommandMetadata = {};

		try {
			metadata = parseEnhancedFrontmatter(split.frontmatter);
		} catch (error) {
			// If parsing fails, treat entire file as content
			notifyError(
				`Failed to parse frontmatter in ${filePath}: ${String(error)}`,
			);
			return {
				metadata: {},
				content: fileContent,
			};
		}

		const subscribe = extractSubscribe(split.frontmatter, filePath);

		return {
			metadata,
			content: split.body,
			subscribe,
		};
	}

	// No frontmatter (or frontmatter with no body) — entire file is content.
	return {
		metadata: {},
		content: fileContent.trim(),
	};
}

/**
 * The hand-rolled frontmatter parser above does not handle list-of-objects,
 * which `subscribe:` requires. Do a second pass with the real YAML parser
 * just to lift the `subscribe:` block out cleanly. On any error, log and
 * skip — `subscribe:` is optional and a malformed block should not block
 * the command from loading.
 */
function extractSubscribe(
	frontmatter: string,
	filePath: string,
): SkillTrigger[] | undefined {
	const raw = parseYamlObject(frontmatter);
	if (!raw || raw.subscribe === undefined) return undefined;
	return parseSubscribeBlockOrWarn(raw.subscribe, filePath);
}

/**
 * Parse a single `parameters:` entry. An entry is a positional name, with an
 * optional inline default after `=`:
 *
 *   "pr_number"            -> {name: 'pr_number', defaultValue: ''}
 *   "base=origin/main"     -> {name: 'base', defaultValue: 'origin/main'}
 *
 * The default is everything after the first `=`, so values may themselves
 * contain `=`. A defaulted parameter is the optional form: omit the argument
 * and the default is substituted instead of an empty string.
 */
export function parseCommandParameterSpec(spec: string): {
	name: string;
	defaultValue: string;
} {
	const eq = spec.indexOf('=');
	if (eq === -1) return {name: spec.trim(), defaultValue: ''};
	return {name: spec.slice(0, eq).trim(), defaultValue: spec.slice(eq + 1)};
}

/** Escape a string so it matches literally inside a RegExp. */
function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replace template variables in command content.
 *
 * Three things here are deliberate and easy to undo by accident.
 *
 * Substitution runs in a SINGLE pass over the original template, not one
 * `replace` per variable. Looping over variables rescans text that an
 * earlier variable just inserted, so `{{...}}` typed by the user in
 * `{{args}}` or a named parameter gets expanded by later passes - turning
 * literal template examples into substituted values and leaking built-in
 * context like `{{cwd}}` and `{{command}}`. Keys are sorted longest-first
 * before building the alternation and looked up in a `Map` so prefix keys
 * do not shadow longer ones and `Object.prototype` properties cannot leak.
 *
 * The replacement is passed as a FUNCTION, not a string. `String.prototype
 * .replace` treats a string replacement as a substitution template, so `$&`
 * would expand to the matched `{{arg}}`, `` $` `` and `$'` would splice a
 * whole half of the template into the middle of the prompt, and `$$` would
 * collapse to one `$`. Those are ordinary characters in a shell snippet, a
 * regex, or a price, and the user never sees what was actually sent. Same
 * class of bug as #1057 in `string_replace`; `custom-tools/template.ts`
 * already uses a replacer function for the identical reason.
 *
 * Each key is escaped before it goes into the pattern. A parameter name is
 * author-supplied frontmatter, so it can contain a regex metacharacter -
 * `a(b` used to throw `Invalid regular expression` and take the command
 * down with it.
 */
export function substituteTemplateVariables(
	content: string,
	variables: Record<string, string>,
): string {
	const entries = Object.entries(variables);
	if (entries.length === 0) return content;

	const lookup = new Map(entries);
	const alternation = [...lookup.keys()]
		.sort((a, b) => b.length - a.length)
		.map(escapeRegExp)
		.join('|');
	// Every key in `alternation` is escaped via `escapeRegExp` above, so only
	// literal text (no unescaped metacharacters or user input) reaches `RegExp`.
	// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
	const pattern = new RegExp(`\\{\\{\\s*(${alternation})\\s*\\}\\}`, 'g');

	return content.replace(
		pattern,
		(match, key: string) => lookup.get(key) ?? match,
	);
}
