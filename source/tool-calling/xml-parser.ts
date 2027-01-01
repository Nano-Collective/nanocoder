import {FORMAT_GUIDANCE_MESSAGE} from '@/tool-calling/format-guidance';
import {normalizeWhitespace} from '@/tool-calling/whitespace';
import type {JsonSchemaNode} from '@/tools/runtime/schema-validate';
import {generateToolCallId} from '@/tools/runtime/tool-call-id';
import type {ToolCall} from '@/types/index';
import {ensureString} from '@/utils/type-helpers';

export type ToolSchemas = Readonly<Record<string, JsonSchemaNode | undefined>>;

/**
 * Builtin tool parameters that carry identifiers or control values, so
 * surrounding whitespace is treated as model padding and removed. Free-text
 * parameters keep their whitespace after the wrapping-newline removal, and
 * custom or MCP tools keep the schema-typed string behaviour, because a
 * string type alone cannot tell a padded identifier from a
 * whitespace-sensitive pattern or patch body.
 *
 * Only always-registered builtins are listed. Conditionally registered
 * names (git tools outside a git repository, load_tool_schema without MCP
 * discovery) can legally be taken by a custom or MCP tool, so trimming by
 * name there would reach a tool this list does not describe.
 */
const TRIMMED_IDENTIFIER_PARAMS: ReadonlySet<string> = new Set([
	'read_file.path',
	'write_file.path',
	'string_replace.path',
	'diff_edit.path',
	'edit_notebook.path',
	'edit_notebook.operation',
	'edit_notebook.cell_type',
	'edit_notebook.notebook_revision',
	'file_op.operation',
	'file_op.path',
	'file_op.destination',
	'bash_output.job_id',
	'kill_bash.job_id',
	'browser.action',
	'browser.url',
	'browser.selector',
	'search_file_contents.path',
	'list_directory.path',
	'lsp_get_diagnostics.path',
	'lsp_format_document.path',
	'fetch_url.url',
	'agent.subagent_type',
	'ask_user.questionType',
	'check_skill.name',
	'write_plan.plan_id',
	'get_plan.plan_id',
	'update_plan_node.plan_id',
	'update_plan_node.node_id',
	'update_plan_node.status',
	'update_plan_node.agent',
	'update_plan_node.checkpoint',
]);

interface ParsedToolCall {
	toolName: string;
	parameters: Record<string, unknown>;
	// A tag left in the call once every complete parameter is taken out: a
	// parameter that is never closed (`<path>`), or a closing tag that closes
	// none (`</wrong_close>`). The call's arguments are incomplete.
	brokenTag?: string;
}

/**
 * Parses XML-formatted tool calls from non-function-calling models
 * Expected format: <tool_name><param1>value1</param1><param2>value2</param2></tool_name>
 */
export class XMLToolCallParser {
	private static readonly TOOL_CALL_REGEX = /<([\w.-]+)>(.*?)<\/\1>/gs;
	private static readonly PARAMETER_REGEX = /<([\w.-]+)>(.*?)<\/\1>/gs;
	// Fenced code (an unclosed fence runs to the end) and inline code spans.
	private static readonly CODE_REGEX = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

	/**
	 * Extracts tool calls from text content containing XML-formatted tool calls
	 * Type-preserving: Accepts unknown type, converts to string for processing
	 *
	 * `toolNames` is the list of tools offered to the model. A call named with
	 * a hyphen or dot (`mcp-github-search`) is only accepted when offered,
	 * because the same shapes are common prose (custom elements, framework
	 * tags); without the list they are never accepted.
	 */
	static parseToolCalls(
		content: unknown,
		toolSchemas?: ToolSchemas,
		toolNames?: readonly string[],
	): ParsedToolCall[] {
		const toolCalls: ParsedToolCall[] = [];
		const offered = toolNames ? new Set(toolNames) : undefined;
		let match;

		// A fence inside a parameter value (e.g. markdown in write_file content)
		// is that argument, not a wrapper. A tool call may also appear on either
		// side of an ordinary code example, so retain both sides of the fence.
		let processedContent = ensureString(content);
		const codeBlockMatch = processedContent.match(
			/```(?:\w+)?\s*\n?([\s\S]*?)\n?```/,
		);
		if (
			codeBlockMatch?.[1] &&
			!this.isInsideParameterValue(
				processedContent,
				codeBlockMatch.index ?? 0,
				toolNames,
			)
		) {
			const blockStart = codeBlockMatch.index ?? 0;
			const afterBlock = blockStart + codeBlockMatch[0].length;
			const beforeBlock = processedContent.slice(0, blockStart);
			// Ignore prose and incomplete tags before the fence. Besides not
			// participating in tool-call parsing, many unclosed tags can make the
			// XML matcher repeatedly scan a large prefix.
			const parseablePrefix = /<\/[\w.-]+>/.test(beforeBlock)
				? beforeBlock
				: '';
			processedContent =
				`${parseablePrefix}\n${codeBlockMatch[1]}\n${processedContent.slice(afterBlock)}`.trim();
		}

		// Remove <tool_call> wrapper tags if present
		processedContent = processedContent.replace(/<\/?tool_call>/g, '').trim();

		// Find all tool call blocks
		const callEnd = this.callEnds(processedContent);
		this.TOOL_CALL_REGEX.lastIndex = 0; // Reset regex state
		while ((match = this.TOOL_CALL_REGEX.exec(processedContent)) !== null) {
			const [fullMatch, toolName] = match;

			// Skip if this is a generic "tool_call" tag that slipped through
			if (toolName === 'tool_call') {
				continue;
			}

			// Validate that this is a properly formed tool call
			if (!this.isValidToolCall(fullMatch, toolName, offered)) {
				// A generic XML wrapper may enclose a real tool call. Continue
				// scanning inside rejected matches, as findToolCallRanges does.
				this.TOOL_CALL_REGEX.lastIndex = (match.index ?? 0) + 1;
				continue;
			}

			const end = callEnd(match);
			this.TOOL_CALL_REGEX.lastIndex = end;
			const innerXml = processedContent.slice(
				match.index + toolName.length + 2,
				end - (toolName.length + 3),
			);
			const parameters = this.parseParameters(
				innerXml,
				toolSchemas?.[toolName],
				toolName,
			);
			const brokenTag = this.findBrokenTag(innerXml);

			toolCalls.push({
				toolName,
				parameters,
				...(brokenTag ? {brokenTag} : {}),
			});
		}

		return toolCalls;
	}

	/**
	 * Returns the name of the first tool call that is opened but never closed,
	 * such as `<read_file><path>a.ts</path>` with no `</read_file>`. The opening
	 * tag must be named after one of `toolNames`, start a line and be followed
	 * by another tag, and only the call's own tags and values may come after
	 * it. So `<br>`, "use <read_file> next" and "use <read_file><path>x</path>
	 * to read a file" are left alone. Code, and the calls that do parse (with
	 * their arguments), are skipped.
	 */
	static findUnclosedToolCall(
		content: string,
		toolNames: readonly string[],
	): string | undefined {
		const offered = new Set(toolNames);
		// Most replies have no offered tool tag followed by another tag, so
		// they skip the scans below. The second tag is a lookahead, so in
		// `<a><read_file><path>` the `<read_file>` is still tried.
		const tagThenTag = content.matchAll(/<([\w.-]+)>(?=\s*<[\w.-]+>)/g);
		if (!Array.from(tagThenTag).some(match => offered.has(match[1]))) {
			return undefined;
		}

		// Blank out code and the calls that parse, keeping line breaks for the
		// line-start check below.
		const blank = (text: string) => text.replace(/[^\n]/g, ' ');
		let rest = content;
		for (const [start, end] of this.findToolCallRanges(content, toolNames)) {
			rest =
				rest.slice(0, start) + blank(rest.slice(start, end)) + rest.slice(end);
		}
		rest = rest.replace(new RegExp(this.CODE_REGEX), blank);

		const opening = /^[ \t]*<([\w.-]+)>(?=\s*<[\w.-]+>)/gm;
		const lastClose = new Map<string, number>();
		for (const match of rest.matchAll(opening)) {
			const name = match[1];
			if (!offered.has(name)) continue;
			if (!lastClose.has(name)) {
				lastClose.set(name, rest.lastIndexOf(`</${name}>`));
			}
			const closed = (lastClose.get(name) ?? -1) > match.index;
			if (!closed && this.isCallTail(rest, match.index + match[0].length)) {
				return name;
			}
		}
		return undefined;
	}

	/**
	 * Whether everything from `from` to the end of `content` can belong to a
	 * call: whitespace, complete `<param>value</param>` pairs and closing tags,
	 * then either the end or a parameter left open (its value runs to the
	 * end). Prose there means the tag was written about, not called.
	 */
	private static isCallTail(content: string, from: number): boolean {
		const piece = /\s+|<([\w.-]+)>[\s\S]*?<\/\1>|<\/[\w.-]+>/y;
		let at = from;
		piece.lastIndex = at;
		while (at < content.length && piece.exec(content)) {
			at = piece.lastIndex;
		}
		const openParameter = /<[\w.-]+>/y;
		openParameter.lastIndex = at;
		return at === content.length || openParameter.test(content);
	}

	/**
	 * Returns `[start, end)` offsets of valid XML tool calls in the raw content.
	 * As in parseToolCalls, hyphenated or dotted names only count as calls
	 * when they are in `toolNames`.
	 */
	static findToolCallRanges(
		content: string,
		toolNames?: readonly string[],
	): Array<[number, number]> {
		const ranges: Array<[number, number]> = [];
		const offered = toolNames ? new Set(toolNames) : undefined;
		const unwrapped = this.blankToolCallWrappers(content);
		const callEnd = this.callEnds(unwrapped);
		const pattern = new RegExp(this.TOOL_CALL_REGEX);
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(unwrapped)) !== null) {
			const [fullMatch, toolName] = match;
			if (this.isValidToolCall(fullMatch, toolName, offered)) {
				pattern.lastIndex = callEnd(match);
				ranges.push([match.index, pattern.lastIndex]);
			} else {
				// A rejected wrapper such as <div> may still enclose a real call.
				pattern.lastIndex = match.index + 1;
			}
		}
		return ranges;
	}

	/**
	 * Returns a function that gives where a call TOOL_CALL_REGEX found in
	 * `content` ends. The regex stops at the first closing tag with the call's
	 * name, but when the call opens its own tag again inside, as in
	 * `<read_file><read_file>a.ts</read_file></read_file>`, that closing tag is
	 * the inner one's. So when stopping there leaves a tag open, the call ends
	 * at the closing tag that pairs with its opening tag instead. When none
	 * pairs with it, the first closing tag stays the end, so a call left open
	 * never runs on into the next call to the same tool. The tags are paired
	 * once per tool name, the first time a call needs them, so a long reply is
	 * read once rather than once per call.
	 */
	private static callEnds(content: string): (match: RegExpExecArray) => number {
		const pairs = new Map<string, Map<number, number>>();
		return match => {
			const [fullMatch, toolName, innerXml] = match;
			const firstEnd = match.index + fullMatch.length;
			if (
				!innerXml.includes(`<${toolName}>`) ||
				!this.findBrokenTag(innerXml)
			) {
				return firstEnd;
			}
			let ends = pairs.get(toolName);
			if (!ends) {
				ends = this.pairTags(content, toolName);
				pairs.set(toolName, ends);
			}
			return ends.get(match.index) ?? firstEnd;
		};
	}

	/**
	 * Pairs each opening tag named `name` in `content` with its closing tag,
	 * the way brackets pair, and returns where each closing tag ends, keyed by
	 * where its opening tag starts. Opening tags that are never closed are
	 * left out.
	 */
	private static pairTags(content: string, name: string): Map<number, number> {
		const ends = new Map<number, number>();
		const open: number[] = [];
		for (const tag of content.matchAll(/<(\/?)([\w.-]+)>/g)) {
			if (tag[2] !== name) continue;
			if (!tag[1]) {
				open.push(tag.index);
				continue;
			}
			const start = open.pop();
			if (start !== undefined) ends.set(start, tag.index + tag[0].length);
		}
		return ends;
	}

	// Same-length blanking keeps offsets aligned with the caller's content.
	private static blankToolCallWrappers(content: string): string {
		return content.replace(/<\/?tool_call>/g, tag => ' '.repeat(tag.length));
	}

	private static isInsideParameterValue(
		content: string,
		index: number,
		toolNames?: readonly string[],
	): boolean {
		// A call around the index opens a tag before it and closes that tag
		// after it; checking this first spares most fences the full scan.
		const closedAfter = new Set(
			Array.from(content.slice(index).matchAll(/<\/([\w.-]+)>/g), m => m[1]),
		);
		const openedBefore = Array.from(
			content.slice(0, index).matchAll(/<([\w.-]+)>/g),
			m => m[1],
		);
		if (!openedBefore.some(name => closedAfter.has(name))) return false;
		const unwrapped = this.blankToolCallWrappers(content);
		for (const [start, end] of this.findToolCallRanges(unwrapped, toolNames)) {
			if (index < start || index >= end) continue;
			const openTagLength = unwrapped.indexOf('>', start) - start + 1;
			const innerStart = start + openTagLength;
			const inner = unwrapped.slice(innerStart, end - (openTagLength + 1));
			const pattern = new RegExp(this.PARAMETER_REGEX);
			let match: RegExpExecArray | null;
			while ((match = pattern.exec(inner)) !== null) {
				const valueStart = innerStart + match.index + match[1].length + 2;
				if (index >= valueStart && index < valueStart + match[2].length) {
					return true;
				}
			}
		}
		return false;
	}

	/**
	 * Validates that a matched string is a proper tool call
	 * Rejects partial matches, malformed syntax, and invalid structures
	 */
	private static isValidToolCall(
		fullMatch: string,
		toolName: string,
		offered?: ReadonlySet<string>,
	): boolean {
		// Reject common HTML tags that might be in model output
		const htmlTags = [
			'div',
			'span',
			'p',
			'a',
			'ul',
			'ol',
			'li',
			'table',
			'tr',
			'td',
			'th',
			'thead',
			'tbody',
			'h1',
			'h2',
			'h3',
			'h4',
			'h5',
			'h6',
			'br',
			'hr',
			'strong',
			'em',
			'code',
			'pre',
			'blockquote',
			'img',
			'section',
			'article',
			'header',
			'footer',
			'nav',
			'aside',
			'response',
		];
		if (htmlTags.includes(toolName.toLowerCase())) {
			return false;
		}

		// `<think>` is reasoning, never a call, even when it wraps tags that
		// look like parameters. Treating it as one would turn reasoning into a
		// tool call named `think` and protect it from stripping.
		if (toolName.toLowerCase() === 'think') {
			return false;
		}

		// Check if the closing tag is properly formed
		if (!fullMatch.endsWith(`</${toolName}>`)) {
			return false;
		}

		// Extract inner content between opening and closing tags
		const innerContent = fullMatch.substring(
			toolName.length + 2,
			fullMatch.length - (toolName.length + 3),
		);

		// An `=` between parameters is attribute-style syntax such as
		// <path=a.ts>; inside a parameter value it is ordinary content.
		const parameterSyntax = innerContent.replace(
			new RegExp(this.PARAMETER_REGEX),
			'',
		);
		if (parameterSyntax.includes('=')) {
			return false;
		}

		// Hyphenated or dotted names are how MCP and namespaced tools register,
		// but the same shapes appear in prose as custom elements and framework
		// tags (`<my-component>`, `<app-root>`), which are far more common in
		// answers than underscore tool names. Accept one only when it was
		// actually offered to the model; plain `\w+` names follow the generic
		// rules below.
		if (/[-.]/.test(toolName)) {
			return offered?.has(toolName) ?? false;
		}

		// Valid tool calls should contain parameter tags (other XML tags inside)
		// This prevents matching on standalone parameter tags from malformed XML.
		// A `<think>` block is reasoning, not a parameter tag: a wrapper such as
		// `<answer><think>...</think>The answer</answer>` must stay prose, not
		// become a call to a tool named `answer`.
		const hasNestedTags = /<\w+>/.test(
			innerContent.replace(/<think>[\s\S]*?<\/think>/gi, ''),
		);

		// Tool names should contain underscores (snake_case convention for tools)
		// or be reasonably long compound words
		const hasUnderscore = toolName.includes('_');

		// Allow if it has nested tags OR follows naming convention
		if (!hasNestedTags && !hasUnderscore) {
			return false;
		}

		return true;
	}

	/**
	 * Parses parameters from inner XML content
	 */
	private static parseParameters(
		innerXml: string,
		toolSchema?: JsonSchemaNode,
		toolName?: string,
	): Record<string, unknown> {
		const parameters: Record<string, unknown> = {};
		let match;

		// Reset regex state
		this.PARAMETER_REGEX.lastIndex = 0;

		while ((match = this.PARAMETER_REGEX.exec(innerXml)) !== null) {
			const [, paramName, paramValue] = match;

			const parameterSchema = toolSchema?.properties?.[paramName];
			const parameterTypes = parameterSchema?.type;
			// anyOf and oneOf are not inspected here, so these schemas fall back
			// to the legacy JSON parsing heuristic.
			const permitsString =
				parameterTypes === 'string' ||
				(Array.isArray(parameterTypes) && parameterTypes.includes('string'));

			// A string parameter is text, even when its contents happen to be
			// valid JSON. Remove the wrapping XML line breaks; identifier-like
			// builtin parameters are also trimmed, treating surrounding
			// whitespace as model padding rather than part of the value.
			if (permitsString) {
				const unwrapped = this.removeWrappingParameterNewlines(paramValue);
				parameters[paramName] =
					toolName !== undefined &&
					TRIMMED_IDENTIFIER_PARAMS.has(`${toolName}.${paramName}`)
						? unwrapped.trim()
						: unwrapped;
				continue;
			}

			// Preserve the historical heuristic when no definite string schema
			// is available, and parse explicitly typed structured/scalar values.
			const trimmedValue = paramValue.trim();
			try {
				parameters[paramName] = JSON.parse(trimmedValue) as unknown;
			} catch {
				// If not valid JSON, use as string (preserving internal whitespace/newlines)
				parameters[paramName] = trimmedValue;
			}
		}

		return parameters;
	}

	private static removeWrappingParameterNewlines(value: string): string {
		let result = value;
		if (result.startsWith('\r\n')) {
			result = result.slice(2);
		} else if (result.startsWith('\n')) {
			result = result.slice(1);
		}

		if (result.endsWith('\r\n')) {
			result = result.slice(0, -2);
		} else if (result.endsWith('\n')) {
			result = result.slice(0, -1);
		}
		return result;
	}

	/**
	 * Returns the first tag left in a call's inner XML once every complete
	 * parameter is taken out, or undefined when only text is left.
	 */
	private static findBrokenTag(innerXml: string): string | undefined {
		const leftover = innerXml.replace(new RegExp(this.PARAMETER_REGEX), ' ');
		return /<\/?[\w.-]+>/.exec(leftover)?.[0];
	}

	/**
	 * Converts parsed tool calls to the standard ToolCall format
	 */
	static convertToToolCalls(parsedCalls: ParsedToolCall[]): ToolCall[] {
		return parsedCalls.map(call => ({
			id: generateToolCallId(),
			function: {
				name: call.toolName,
				arguments: call.parameters,
			},
		}));
	}

	/**
	 * Removes XML tool call blocks from content, leaving only the text
	 * Type-preserving: Accepts unknown type, converts to string for processing
	 */
	static removeToolCallsFromContent(
		content: unknown,
		toolNames: readonly string[],
	): string {
		let cleanedContent = ensureString(content);
		const offered = new Set(toolNames);
		if (offered.size === 0) return normalizeWhitespace(cleanedContent);

		// Remove fenced blocks that wrap XML tool calls.
		cleanedContent = cleanedContent.replace(
			/```(?:\w+)?\s*\n?([\s\S]*?)\n?```/g,
			(match, blockContent: string) =>
				this.namedToolCallRanges(blockContent, offered).next().done
					? match
					: '',
		);

		// Remove XML tool calls that aren't in code blocks
		let kept = '';
		let from = 0;
		for (const [start, end] of this.namedToolCallRanges(
			cleanedContent,
			offered,
		)) {
			kept += cleanedContent.slice(from, start);
			from = end;
		}
		cleanedContent = kept + cleanedContent.slice(from);

		// Remove any <tool_call> wrapper tags that may be left behind
		cleanedContent = cleanedContent.replace(/<\/?tool_call>/g, '');

		// Clean up whitespace artifacts left by removed tool calls
		return normalizeWhitespace(cleanedContent);
	}

	private static *namedToolCallRanges(
		content: string,
		toolNames: ReadonlySet<string>,
	): Generator<[number, number]> {
		const pattern = /<([\w.-]+)>(.*?)<\/\1>/sy;
		const callEnd = this.callEnds(content);
		let end = 0;
		for (const opening of content.matchAll(/<([\w.-]+)>/g)) {
			if (opening.index < end || !toolNames.has(opening[1])) continue;
			pattern.lastIndex = opening.index;
			const match = pattern.exec(content);
			if (!match) continue;
			end = callEnd(match);
			yield [opening.index, end];
		}
	}

	/**
	 * Checks if content contains XML-formatted tool calls
	 * Type-preserving: Accepts unknown type, converts to string for processing
	 */
	static hasToolCalls(
		content: unknown,
		toolNames?: readonly string[],
	): boolean {
		// Use parseToolCalls with validation to ensure we only detect valid tool calls
		const toolCalls = this.parseToolCalls(content, undefined, toolNames);
		return toolCalls.length > 0;
	}

	/**
	 * Detects malformed XML tool call attempts and returns error details
	 * Returns null if no malformed tool calls detected
	 * Type-preserving: Accepts unknown type, converts to string for processing
	 */
	static detectMalformedToolCall(
		content: unknown,
	): {error: string; examples: string} | null {
		// Type guard: ensure content is string for processing operations
		// BUT original type is preserved in memory via the ToolCall structure
		const contentStr = ensureString(content);
		// Common malformed patterns
		const patterns = [
			{
				// [tool_use: name] or [Tool: name] syntax (common with some models like GLM)
				regex: /\[(?:tool_use|Tool):\s*([\w.-]+)\]/i,
				error:
					'Invalid syntax: [tool_use: name] or [Tool: name] format is not supported',
			},
			{
				// <parameter=name> syntax — partial structure from a model that
				// started building a function-call wrapper but didn't include
				// JSON args. <function=name>{json}</function> is parsed as a
				// real Llama 3.x tool call before this branch runs.
				regex: /<parameter=([\w.-]+)>/,
				error: 'Invalid syntax: <parameter=name> is not supported',
			},
			{
				// Generic closing </parameter> without proper name
				regex: /<parameter=[\w.-]+>[\s\S]*?<\/parameter>/,
				error:
					'Invalid parameter syntax: parameters must use named tags, not generic <parameter> wrapper',
			},
		];

		for (const pattern of patterns) {
			const match = contentStr.match(pattern.regex);
			if (match) {
				return {
					error: pattern.error,
					examples: FORMAT_GUIDANCE_MESSAGE,
				};
			}
		}

		return null;
	}
}
