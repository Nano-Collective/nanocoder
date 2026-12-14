import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {
	ToolCallContent,
	ToolCallLocation,
	ToolKind,
} from '@agentclientprotocol/sdk';
import {getSafeSessionCwd} from '@/services/session-cwd';
import {getNotebookEditPreview} from '@/tools/file-ops/edit-notebook';
import {
	fitContentToFileStyle,
	fitEditToLineEndings,
} from '@/tools/file-ops/line-endings';
import {
	countLiteralOccurrences,
	replaceFirstLiteral,
} from '@/tools/file-ops/literal-replace';
import type {EditNotebookArgs} from '@/tools/file-ops/notebook-edit';
import type {ToolCall} from '@/types/core';
import {truncateText} from '@/utils/truncate-text';

// A bash `cd` moves the session cwd and leaves process.cwd() at the launch dir.
function resolveToolPath(path: string): string {
	return resolve(getSafeSessionCwd(), path);
}

export interface AcpToolCallMeta {
	title: string;
	kind: ToolKind;
	locations: ToolCallLocation[];
	content: ToolCallContent[];
}

/**
 * Maps nanocoder tool names to ACP tool kinds so clients can render the right
 * icon/affordance. Unknown tools (custom, MCP) fall back to `other`.
 */
const TOOL_KINDS: Record<string, ToolKind> = {
	read_file: 'read',
	list_directory: 'read',
	lsp_get_diagnostics: 'read',
	lsp_format_document: 'edit',
	search_file_contents: 'search',
	find_files: 'search',
	string_replace: 'edit',
	write_file: 'edit',
	diff_edit: 'edit',
	edit_notebook: 'edit',
	execute_bash: 'execute',
	bash_output: 'read',
	kill_bash: 'execute',
	fetch_url: 'fetch',
	web_search: 'fetch',
	agent: 'think',
	switch_mode: 'switch_mode',
};

export interface BuildToolCallMetaOptions {
	/**
	 * Build the before/after diff for edit tools. Diffing reads the whole file
	 * off disk, so callers that discard content - the queued-batch announcement
	 * - opt out instead of paying for a diff they never emit.
	 */
	withDiff?: boolean;
}

/**
 * Enrich a tool call with ACP metadata: a descriptive title, a kind, the file
 * locations it touches (for "follow-along"), and - for edits - a diff so the
 * client (e.g. Zed) can render a proper before/after view in the tool card and
 * permission prompt.
 */
export async function buildToolCallMeta(
	toolCall: ToolCall,
	options: BuildToolCallMetaOptions = {},
): Promise<AcpToolCallMeta> {
	const {withDiff = true} = options;
	const name = toolCall.function.name;
	const args = toolCall.function.arguments ?? {};
	const kind = TOOL_KINDS[name] ?? 'other';

	// Tools that read better with a custom title/body than a generic name.
	switch (name) {
		case 'ask_user':
			return {
				title: asString(args.question) ?? 'ask_user',
				kind,
				locations: [],
				content: [],
			};
		case 'agent':
			return buildAgentMeta(args, kind);
		case 'file_op':
			return buildFileOpMeta(args);
		case 'execute_bash': {
			const command = asString(args.command);
			return {
				title: command
					? `execute_bash: ${truncate(command, 80)}`
					: 'execute_bash',
				kind,
				locations: [],
				content: [],
			};
		}
		case 'bash_output':
		case 'kill_bash': {
			const jobId = asString(args.job_id);
			return {
				title: jobId ? `${name}: ${truncate(jobId, 80)}` : name,
				kind,
				locations: [],
				content: [],
			};
		}
		default:
			break;
	}

	const path = extractPath(args);
	const locations: ToolCallLocation[] = path
		? [{path: resolveToolPath(path)}]
		: [];
	const content: ToolCallContent[] = [];
	let title = name;

	if (path) {
		title = `${name}: ${path}`;
		if (withDiff) {
			if (name === 'string_replace') {
				const diff = await buildStringReplaceDiff(path, args);
				if (diff) content.push(diff);
			} else if (name === 'write_file') {
				content.push(await buildWriteFileDiff(path, args));
			} else if (name === 'edit_notebook') {
				const preview = await getNotebookEditPreview(
					args as unknown as EditNotebookArgs,
				).catch(() => undefined);
				if (preview)
					content.push({
						type: 'content',
						content: {type: 'text', text: preview},
					});
			}
		}
	}

	return {title, kind, locations, content};
}

/**
 * file_op is four tools behind one name, and the operation - not the name - is
 * what tells a client whether a path is appearing, moving or going away.
 *
 * `locations` keeps the rule the rest of this file follows: the file the call
 * leaves behind comes last. A move therefore reports [source, destination], so
 * a client can follow the file to its new path instead of holding a reference
 * to one that no longer exists.
 */
function buildFileOpMeta(args: Record<string, unknown>): AcpToolCallMeta {
	const operation = asString(args.operation);
	const path = extractPath(args);
	const destination = asString(args.destination);

	// mkdir stays 'other': it creates a directory, which is nothing to open.
	const kind: ToolKind =
		operation === 'delete'
			? 'delete'
			: operation === 'move'
				? 'move'
				: operation === 'copy'
					? 'edit'
					: 'other';

	const locations: ToolCallLocation[] = [];
	// A copy leaves its source untouched, so only the new file is reported, and
	// mkdir reports nothing at all: clients treat `locations` as things to open,
	// and the directory it creates is not one of them.
	if (path && operation !== 'copy' && operation !== 'mkdir') {
		locations.push({path: resolveToolPath(path)});
	}
	if (destination && (operation === 'move' || operation === 'copy')) {
		locations.push({path: resolveToolPath(destination)});
	}

	const target = [path, destination].filter(Boolean).join(' → ');
	const title = target
		? `file_op: ${operation ?? 'run'} ${target}`
		: `file_op: ${operation ?? 'run'}`;

	return {title, kind, locations, content: []};
}

function buildAgentMeta(
	args: Record<string, unknown>,
	kind: ToolKind,
): AcpToolCallMeta {
	const subagent = asString(args.subagent_type) ?? 'subagent';
	const description = asString(args.description);
	const prompt = asString(args.prompt);

	const title = description
		? `${subagent}: ${description}`
		: `Delegate to ${subagent}`;

	const content: ToolCallContent[] = [];
	if (prompt) {
		content.push({type: 'content', content: {type: 'text', text: prompt}});
	}

	return {title, kind, locations: [], content};
}

function asString(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function truncate(text: string, max: number): string {
	return truncateText(text.split('\n', 1)[0], max, {unit: 'code-units'});
}

function extractPath(args: Record<string, unknown>): string | undefined {
	if (typeof args.path === 'string') return args.path;
	if (typeof args.file_path === 'string') return args.file_path;
	return undefined;
}

async function buildStringReplaceDiff(
	path: string,
	args: Record<string, unknown>,
): Promise<ToolCallContent | undefined> {
	const oldStr = typeof args.old_str === 'string' ? args.old_str : undefined;
	const newStr = typeof args.new_str === 'string' ? args.new_str : undefined;
	if (oldStr === undefined || newStr === undefined) {
		return undefined;
	}

	const absPath = resolveToolPath(path);
	let current: string;
	try {
		current = await readFile(absPath, 'utf8');
	} catch {
		// File unreadable (new path, permissions): show the hunk on its own.
		return {type: 'diff', path: absPath, oldText: oldStr, newText: newStr};
	}

	// Match the file's line endings the same way the tool does, so the diff
	// is the edit that lands on disk.
	const fitted = fitEditToLineEndings(current, oldStr, newStr);

	// Only synthesize a whole-file diff when the replacement is unambiguous,
	// mirroring the tool's own uniqueness requirement. Otherwise fall back to
	// the hunk so the user still sees what is changing.
	const occurrences = countLiteralOccurrences(current, fitted.oldStr);
	if (occurrences !== 1) {
		return {
			type: 'diff',
			path: absPath,
			oldText: fitted.oldStr,
			newText: fitted.newStr,
		};
	}

	return {
		type: 'diff',
		path: absPath,
		oldText: current,
		newText: replaceFirstLiteral(current, fitted.oldStr, fitted.newStr),
	};
}

async function buildWriteFileDiff(
	path: string,
	args: Record<string, unknown>,
): Promise<ToolCallContent> {
	const newText =
		typeof args.content === 'string'
			? args.content
			: String(args.content ?? '');
	const absPath = resolveToolPath(path);

	let oldText: string | null = null;
	try {
		oldText = await readFile(absPath, 'utf8');
	} catch {
		oldText = null; // New file.
	}

	// Match the file's BOM and line endings the same way the tool does.
	return {
		type: 'diff',
		path: absPath,
		oldText,
		newText: fitContentToFileStyle(oldText, newText),
	};
}
