import {constants} from 'node:fs';
import {access, readFile} from 'node:fs/promises';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {Box, Text} from 'ink';
import React from 'react';
import ToolMessage from '@/components/tool-message';
import {ThemeContext} from '@/hooks/useTheme';
import {getLSPManager} from '@/lsp/index';
import type {FormattingOptions, TextEdit} from '@/lsp/protocol';
import {getProjectRoot, getSafeSessionCwd} from '@/services/session-cwd';
import {
	validateEditableEncoding,
	validateEditableFormat,
	validatePath,
} from '@/tools/file-ops/path-validators';
import {markFileSeen} from '@/tools/runtime/read-tracker';
import {createFileToolApproval} from '@/tools/runtime/tool-approval';
import type {NanocoderToolExport} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {atomicWriteUserFile} from '@/utils/fs/atomic-write';
import {getCachedFileContent, invalidateCache} from '@/utils/fs/file-cache';
import {globMatches} from '@/utils/fs/glob-match';

interface FormatDocumentArgs {
	path: string;
	/** Override indent width. Defaults from nearest .editorconfig when present. */
	tabSize?: number;
	/** Override spaces vs tabs. Defaults from nearest .editorconfig when present. */
	insertSpaces?: boolean;
}

export type FormatOptions = Pick<FormattingOptions, 'tabSize' | 'insertSpaces'>;

/** Minimal LSP surface used by format orchestration — keeps execute testable. */
export type FormatLspManager = {
	hasFinishedStartup(): boolean;
	hasLanguageSupport(filePath: string): boolean;
	supportsDocumentFormatting(filePath: string): boolean;
	openDocument(filePath: string): Promise<boolean>;
	formatDocument(
		filePath: string,
		options?: Partial<FormattingOptions>,
	): Promise<TextEdit[]>;
	updateDocument(filePath: string, content: string): boolean;
};

/**
 * Convert an LSP Position to a UTF-16 code-unit offset in `text`.
 * Character is clamped to the end of its line so sentinel "end of line"
 * values from servers do not swallow following lines.
 */
export function positionToOffset(
	text: string,
	line: number,
	character: number,
): number {
	let currentLine = 0;
	let i = 0;
	while (i < text.length && currentLine < line) {
		if (text[i] === '\n') {
			currentLine++;
		}
		i++;
	}

	let lineEnd = i;
	while (lineEnd < text.length && text[lineEnd] !== '\n') {
		lineEnd++;
	}

	// Exclude CR from the line body when the ending is CRLF.
	let contentEnd = lineEnd;
	if (contentEnd > i && text[contentEnd - 1] === '\r') {
		contentEnd--;
	}

	const clampedChar = Math.min(Math.max(0, character), contentEnd - i);
	return i + clampedChar;
}

/**
 * Apply LSP TextEdit[] to a document string.
 * Edits are applied bottom-to-top so earlier ranges stay valid. Inserts at the
 * same position keep their order in the array, as the LSP spec requires, so the
 * later one is applied first.
 */
export function applyTextEdits(content: string, edits: TextEdit[]): string {
	const sorted = [...edits].reverse().sort((a, b) => {
		if (a.range.start.line !== b.range.start.line) {
			return b.range.start.line - a.range.start.line;
		}
		if (a.range.start.character !== b.range.start.character) {
			return b.range.start.character - a.range.start.character;
		}
		if (a.range.end.line !== b.range.end.line) {
			return b.range.end.line - a.range.end.line;
		}
		return b.range.end.character - a.range.end.character;
	});

	let result = content;
	for (const edit of sorted) {
		const start = positionToOffset(
			result,
			edit.range.start.line,
			edit.range.start.character,
		);
		const end = positionToOffset(
			result,
			edit.range.end.line,
			edit.range.end.character,
		);
		if (start > end) continue;
		result = result.slice(0, start) + edit.newText + result.slice(end);
	}
	return result;
}

/** Split EditorConfig section headers on commas that are not inside `{...}`. */
function splitSectionPatterns(header: string): string[] {
	const parts: string[] = [];
	let current = '';
	let depth = 0;
	for (const ch of header) {
		if (ch === '{') depth++;
		if (ch === '}') depth = Math.max(0, depth - 1);
		if (ch === ',' && depth === 0) {
			if (current.trim()) parts.push(current.trim());
			current = '';
			continue;
		}
		current += ch;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

/**
 * Whether one section pattern covers `relativePath`, the file's path from the
 * .editorconfig's directory. As the EditorConfig spec says, a pattern without
 * a `/` matches the file name at any depth, and one with a `/` is relative to
 * that directory (a leading `/` only anchors it). `*`, `**`, `?` and `{a,b}`
 * mean what they mean everywhere else in nanocoder (`utils/fs/glob-match`);
 * `[abc]` classes and `{1..3}` ranges are not supported.
 */
function sectionMatches(pattern: string, relativePath: string): boolean {
	let glob = pattern;
	if (!glob.includes('/')) glob = `**/${glob}`;
	else if (glob.startsWith('/')) glob = glob.slice(1);
	try {
		return globMatches(relativePath, glob);
	} catch {
		// Too long, or too many brace combinations: treat as no match.
		return false;
	}
}

/**
 * Read one .editorconfig body for the file at `relativePath`, its path from
 * that .editorconfig's directory with `/` separators: `src/a.ts` for
 * `<dir>/src/a.ts`, not a path from the project root. Returns whether the
 * preamble (before any section) says `root = true`, and the properties set by
 * the sections that match, a later section overriding an earlier one key by
 * key. Keys and values are lowercased.
 */
export function parseEditorConfig(
	content: string,
	relativePath: string,
): {root: boolean; properties: Map<string, string>} {
	const properties = new Map<string, string>();
	let root = false;
	let inPreamble = true;
	let currentMatch = false;

	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.replace(/[#;].*$/, '').trim();
		if (!line) continue;

		const section = line.match(/^\[(.+)\]$/);
		if (section) {
			inPreamble = false;
			currentMatch = splitSectionPatterns(section[1]).some(pattern =>
				sectionMatches(pattern, relativePath),
			);
			continue;
		}

		const kv = line.match(/^([^=]+)=(.*)$/);
		if (!kv) continue;
		const key = kv[1].trim().toLowerCase();
		const value = kv[2].trim().toLowerCase();

		if (inPreamble) {
			if (key === 'root') root = value === 'true';
		} else if (currentMatch) {
			properties.set(key, value);
		}
	}

	return {root, properties};
}

function positiveInteger(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Indent options from EditorConfig properties, or null when they set none of
 * indent_style, indent_size and tab_width. Indenting with tabs, the formatter
 * needs the width of a tab (tab_width, which defaults to indent_size); with
 * spaces, the indent size (indent_size, where `tab` means tab_width). A value
 * the spec does not allow, `unset` included, counts as not set.
 */
export function indentFromEditorConfig(
	properties: Map<string, string>,
): FormatOptions | null {
	const style = properties.get('indent_style');
	const insertSpaces =
		style === 'space' ? true : style === 'tab' ? false : undefined;
	const indentSize = positiveInteger(properties.get('indent_size'));
	const tabWidth = positiveInteger(properties.get('tab_width'));

	if (
		insertSpaces === undefined &&
		indentSize === undefined &&
		tabWidth === undefined
	) {
		return null;
	}

	return insertSpaces === false
		? {insertSpaces: false, tabSize: tabWidth ?? indentSize ?? 4}
		: {insertSpaces: true, tabSize: indentSize ?? tabWidth ?? 2};
}

/**
 * Resolve indent options from `.editorconfig` files, then apply any explicit
 * tool-arg overrides. Falls back to spaces/2 only when nothing else is
 * available (matching the previous LSP client default).
 */
export async function resolveFormatOptions(
	filePath: string,
	overrides?: Partial<FormatOptions>,
): Promise<FormatOptions> {
	const fromConfig = await readEditorConfigIndent(filePath);
	return {
		tabSize:
			typeof overrides?.tabSize === 'number' && overrides.tabSize > 0
				? Math.floor(overrides.tabSize)
				: (fromConfig?.tabSize ?? 2),
		insertSpaces:
			typeof overrides?.insertSpaces === 'boolean'
				? overrides.insertSpaces
				: (fromConfig?.insertSpaces ?? true),
	};
}

/**
 * Collect the properties every `.editorconfig` from the file's directory up
 * to the project root sets for it, stopping after one whose preamble says
 * `root = true`. A closer file overrides only the keys it sets.
 */
async function readEditorConfigIndent(
	filePath: string,
): Promise<FormatOptions | null> {
	const projectRoot = getProjectRoot();
	const absPath = resolve(filePath);
	const closestFirst: Map<string, string>[] = [];
	let dir = dirname(absPath);

	while (true) {
		let content: string | undefined;
		try {
			content = await readFile(join(dir, '.editorconfig'), 'utf-8');
		} catch {
			// Missing / unreadable — keep walking up.
		}

		if (content !== undefined) {
			const relativePath = relative(dir, absPath).split(sep).join('/');
			const {root, properties} = parseEditorConfig(content, relativePath);
			closestFirst.push(properties);
			if (root) break;
		}

		if (dir === projectRoot || dirname(dir) === dir) break;
		dir = dirname(dir);
	}

	const merged = new Map<string, string>();
	for (const properties of closestFirst.reverse()) {
		for (const [key, value] of properties) merged.set(key, value);
	}
	return indentFromEditorConfig(merged);
}

/**
 * Format `absPath` via the given LSP manager and write changes to disk.
 * `displayPath` is used in user-facing messages (usually the relative arg).
 */
export async function formatFileWithLsp(
	absPath: string,
	displayPath: string,
	manager: FormatLspManager,
	options?: Partial<FormatOptions>,
): Promise<string> {
	const formatResult = validateEditableFormat(absPath);
	if (!formatResult.valid) throw new Error(formatResult.error);
	if (!manager.hasFinishedStartup()) {
		return 'No language server available. Install a language server for this file type, or run with --vscode.';
	}

	if (!manager.hasLanguageSupport(absPath)) {
		return `No language server available for file type: ${displayPath}.`;
	}

	const opened = await manager.openDocument(absPath);
	if (!opened) {
		return `Language server for ${displayPath} is not ready.`;
	}

	if (!manager.supportsDocumentFormatting(absPath)) {
		return `Language server for ${displayPath} does not support document formatting.`;
	}

	// The edits are applied to the file decoded as UTF-8 and the whole file is
	// written back as UTF-8, so in a file that isn't valid UTF-8 every byte that
	// didn't decode would become U+FFFD, outside the edits too. Refuse it, as
	// string_replace and diff_edit do, before asking the server for edits.
	const encodingResult = validateEditableEncoding(
		displayPath,
		await getCachedFileContent(absPath),
	);
	if (!encodingResult.valid) {
		throw new Error(encodingResult.error);
	}

	const formatOptions = await resolveFormatOptions(absPath, options);
	// The server's edits are positions in this exact text.
	const original = await readFile(absPath, 'utf-8');
	manager.updateDocument(absPath, original);
	const edits = await manager.formatDocument(absPath, formatOptions);
	if (edits.length === 0) {
		return `No formatting changes needed for ${displayPath}.`;
	}

	const formatted = applyTextEdits(original, edits);

	if (formatted === original) {
		return `No formatting changes needed for ${displayPath}.`;
	}

	await atomicWriteUserFile(absPath, formatted, async () => {
		if ((await readFile(absPath, 'utf-8')) !== original) {
			invalidateCache(absPath);
			throw new Error(
				`"${displayPath}" changed while it was being formatted. No changes were written; run the formatter again.`,
			);
		}
	});
	invalidateCache(absPath);
	markFileSeen(absPath);
	manager.updateDocument(absPath, formatted);

	const editLabel = edits.length === 1 ? '1 edit' : `${edits.length} edits`;
	return `Formatted ${displayPath} (${editLabel} applied).`;
}

const executeFormatDocument = async (
	args: FormatDocumentArgs,
): Promise<string> => {
	const absPath = resolve(getSafeSessionCwd(), args.path);
	const manager = await getLSPManager();
	return formatFileWithLsp(absPath, args.path, manager, {
		tabSize: args.tabSize,
		insertSpaces: args.insertSpaces,
	});
};

const formatDocumentCoreTool = tool({
	description:
		'Format a source file using the language server for its file type. Applies project-style formatting from .editorconfig when present (override with tabSize/insertSpaces) and writes the result to disk. Prefer this over guessing a formatter CLI via execute_bash.',
	inputSchema: jsonSchema<FormatDocumentArgs>({
		type: 'object',
		properties: {
			path: {
				type: 'string',
				description: 'Path to the file to format.',
			},
			tabSize: {
				type: 'number',
				description:
					'Indent width passed to the language server. Defaults from nearest .editorconfig.',
			},
			insertSpaces: {
				type: 'boolean',
				description:
					'true for spaces, false for tabs. Defaults from nearest .editorconfig.',
			},
		},
		required: ['path'],
	}),
	execute: async args => {
		return await executeFormatDocument(args);
	},
});

const FormatDocumentFormatter = React.memo(
	({args, result}: {args: FormatDocumentArgs; result?: string}) => {
		const themeContext = React.useContext(ThemeContext);
		if (!themeContext) {
			throw new Error(
				'FormatDocumentFormatter must be used within a ThemeProvider',
			);
		}
		const {colors} = themeContext;

		const applied =
			typeof result === 'string' && result.startsWith('Formatted ');
		const unchanged =
			typeof result === 'string' &&
			result.startsWith('No formatting changes needed');

		const messageContent = (
			<Box flexDirection="column">
				<Text color={colors.tool}>⚒ format_document</Text>

				<Box>
					<Text color={colors.secondary}>Path: </Text>
					<Text wrap="truncate-end" color={colors.text}>
						{args.path}
					</Text>
				</Box>

				{result && (
					<Box>
						<Text color={colors.secondary}>Result: </Text>
						<Text
							color={
								applied
									? colors.success
									: unchanged
										? colors.text
										: colors.warning
							}
						>
							{result}
						</Text>
					</Box>
				)}
			</Box>
		);

		return <ToolMessage message={messageContent} hideBox={true} />;
	},
);

const formatDocumentFormatter = (
	args: FormatDocumentArgs,
	result?: string,
): React.ReactElement => {
	return <FormatDocumentFormatter args={args} result={result} />;
};

const formatDocumentValidator = async (
	args: FormatDocumentArgs,
): Promise<{valid: true} | {valid: false; error: string}> => {
	if (!args.path || typeof args.path !== 'string' || args.path.trim() === '') {
		return {
			valid: false,
			error: 'path is required. Provide the file to format.',
		};
	}

	if (
		args.tabSize !== undefined &&
		(typeof args.tabSize !== 'number' ||
			!Number.isFinite(args.tabSize) ||
			args.tabSize <= 0)
	) {
		return {
			valid: false,
			error: 'tabSize must be a positive number when provided.',
		};
	}

	const pathResult = validatePath(args.path);
	if (!pathResult.valid) return pathResult;
	const formatResult = validateEditableFormat(args.path);
	if (!formatResult.valid) return formatResult;

	const absPath = resolve(getSafeSessionCwd(), args.path);

	try {
		await access(absPath, constants.F_OK);
		return validateEditableEncoding(
			args.path,
			await getCachedFileContent(absPath),
		);
	} catch (error: unknown) {
		if (
			error &&
			typeof error === 'object' &&
			'code' in error &&
			error.code === 'ENOENT'
		) {
			return {
				valid: false,
				error: `File "${args.path}" does not exist. Please verify the file path and try again.`,
			};
		}
		const errorMessage = formatError(error);
		return {
			valid: false,
			error: `Cannot access file "${args.path}": ${errorMessage}`,
		};
	}
};

export const formatDocumentTool: NanocoderToolExport = {
	name: 'lsp_format_document' as const,
	tool: formatDocumentCoreTool,
	formatter: formatDocumentFormatter,
	validator: formatDocumentValidator,
	approval: createFileToolApproval('lsp_format_document'),
};
