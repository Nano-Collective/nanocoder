import {isAbsolute, relative} from 'node:path';
import {Box, Text} from 'ink';
import {useTheme} from '@/hooks/useTheme';
import {getProjectRoot} from '@/services/session-cwd';

/** What a finished call did, before its target ("Read src/a.ts"). */
const TOOL_VERBS: Record<string, string> = {
	read_file: 'Read',
	write_file: 'Wrote',
	string_replace: 'Edited',
	diff_edit: 'Edited',
	edit_notebook: 'Edited',
	list_directory: 'Listed',
	search_file_contents: 'Searched for',
	find_files: 'Looked for',
	execute_bash: 'Ran',
	fetch_url: 'Fetched',
	web_search: 'Searched the web for',
	lsp_get_diagnostics: 'Got diagnostics for',
	lsp_format_document: 'Formatted',
};

const PATH_KEYS = ['path', 'file_path'];
const TEXT_KEYS = ['query', 'pattern', 'command', 'url'];

/** `code-reviewer` as a name to show: "Code reviewer". */
export function formatAgentName(name: string): string {
	const words = name.replace(/[-_]+/g, ' ').trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

function firstString(
	args: Record<string, unknown>,
	keys: string[],
): string | undefined {
	for (const key of keys) {
		const value = args[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
	}
	return undefined;
}

function shortPath(path: string): string {
	if (!isAbsolute(path)) return path;
	const fromRoot = relative(getProjectRoot(), path);
	if (fromRoot === '') return '.';
	return fromRoot.startsWith('..') || isAbsolute(fromRoot) ? path : fromRoot;
}

/** The action and its target, for a line such as "Read src/a.ts". */
function describeToolCall(
	toolName: string,
	args: Record<string, unknown> = {},
): {action: string; target: string} {
	const text = firstString(args, TEXT_KEYS);
	const path = firstString(args, PATH_KEYS);
	const verb = TOOL_VERBS[toolName];
	const quoted =
		toolName === 'search_file_contents' || toolName === 'web_search';

	let target = '';
	if (text) {
		target = quoted ? `"${text}"` : text;
		if (path) target += ` in ${shortPath(path)}`;
	} else if (path) {
		target = shortPath(path);
	}
	// One line, whatever the model sent.
	target = target.replace(/[\s\p{Cc}]+/gu, ' ');

	return verb && target
		? {action: verb, target}
		: {action: formatAgentName(toolName), target};
}

/** One tool call on one line, cut to the terminal width. */
export function ToolCallLine({
	toolName,
	args,
	failed = false,
	width,
}: {
	toolName: string;
	args?: Record<string, unknown>;
	failed?: boolean;
	width: number;
}) {
	const {colors} = useTheme();
	const {action, target} = describeToolCall(toolName, args);
	return (
		<Box marginLeft={2} width={Math.max(width - 2, 1)}>
			<Text color={failed ? colors.error : colors.tool} wrap="truncate-end">
				⚒ {action}
				{target ? <Text color={colors.secondary}> {target}</Text> : null}
				{failed ? ' (failed)' : ''}
			</Text>
		</Box>
	);
}
