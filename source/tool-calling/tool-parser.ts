import {findCodeRanges, nextCodeRange} from '@/tool-calling/code-ranges';
import {FORMAT_GUIDANCE_MESSAGE} from '@/tool-calling/format-guidance';
import {normalizeWhitespace, removeRanges} from '@/tool-calling/whitespace';
import type {ToolSchemas} from '@/tool-calling/xml-parser';
import {XMLToolCallParser} from '@/tool-calling/xml-parser';
import {generateToolCallId} from '@/tools/runtime/tool-call-id';
import type {ToolCall} from '@/types/index';
import {ensureString} from '@/utils/type-helpers';

type Range = [number, number];

/**
 * Sorts ranges and joins the ones that touch or overlap, so removals can be
 * applied as one pass.
 */
function mergeRanges(ranges: Range[]): Range[] {
	const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: Range[] = [];
	for (const range of sorted) {
		const last = merged[merged.length - 1];
		if (last && range[0] <= last[1]) {
			last[1] = Math.max(last[1], range[1]);
		} else {
			merged.push([range[0], range[1]]);
		}
	}
	return merged;
}

function containsIndex(ranges: Range[], index: number): boolean {
	return ranges.some(([start, end]) => index >= start && index < end);
}

// An opener in the middle of a line that is followed by a space or closing
// punctuation reads as a mention ("wrap it in <think> tags"). Reasoning starts
// a line or runs straight on from the tag.
const MENTION_FOLLOWER = /[ \t.,;:!?)\]"'/|]/;

type ThinkScan = {
	blocks: Range[];
	/** `</think>` tags that close nothing and are not in code. */
	orphans: Range[];
	/** Where the first unclosed opener that reads as a mention is. */
	mention: number | null;
};

/**
 * Where the reasoning blocks in `content` are. Tags in a code block or inline
 * code are text, unless the code is itself part of the reasoning.
 *
 * A closer ends the block that has been open longest, so a reasoning block
 * that mentions the tag again stays one block instead of ending at the
 * mention. Only when the oldest opener is mid-sentence does the closer bind to
 * the latest opener, keeping a prose mention from swallowing the real block
 * that follows it.
 *
 * An opener left with no closing tag suppresses the rest of the reply, because
 * running a call out of unfinished reasoning is worse than dropping text. The
 * exception is one that reads as a mention, which is reported instead.
 */
function scanThink(content: string): ThinkScan {
	const scan: ThinkScan = {blocks: [], orphans: [], mention: null};
	const token = /<\/?think>/gi;
	// Openers not yet closed, oldest first.
	const openers: Array<{index: number; startsLine: boolean; mention: boolean}> =
		[];
	let code = nextCodeRange(content, 0);
	let match: RegExpExecArray | null;
	while ((match = token.exec(content)) !== null) {
		const index = match.index;
		// Reasoning can hold a stray fence, so code only counts outside it.
		if (openers.every(opener => opener.mention)) {
			while (code && code[1] <= index) {
				code = nextCodeRange(content, code[1]);
			}
			if (code && code[0] < index) {
				token.lastIndex = code[1];
				continue;
			}
		}
		if (!match[0].startsWith('</')) {
			const previousEnd = scan.blocks[scan.blocks.length - 1]?.[1] ?? 0;
			const lineStart = Math.max(
				content.lastIndexOf('\n', index) + 1,
				previousEnd,
			);
			const startsLine = /^[ \t]*$/.test(content.slice(lineStart, index));
			openers.push({
				index,
				startsLine,
				mention:
					!startsLine && MENTION_FOLLOWER.test(content[token.lastIndex] ?? ' '),
			});
			continue;
		}
		const bottom = openers[0];
		if (!bottom) {
			scan.orphans.push([index, token.lastIndex]);
			continue;
		}
		if (bottom.startsLine) {
			// A block that starts a line owns every opener inside it.
			scan.blocks.push([bottom.index, token.lastIndex]);
			openers.length = 0;
		} else {
			// Mid-sentence: bind the closer to the latest opener, so a mention in
			// prose does not swallow the block that follows it.
			const opener = openers.pop() as {index: number};
			scan.blocks.push([opener.index, token.lastIndex]);
		}
		// Code found from here on starts after the block.
		code = nextCodeRange(content, token.lastIndex);
	}
	const unclosed = openers.find(opener => !opener.mention);
	if (unclosed) scan.blocks.push([unclosed.index, content.length]);
	scan.mention = openers.find(opener => opener.mention)?.index ?? null;
	return scan;
}

/**
 * Strip `<think>` tags from content (some models output thinking that
 * shouldn't be shown). Complete pairs are reasoning wherever they appear
 * outside code, and an opener with no closing tag suppresses the rest of the
 * reply unless it reads as a mention of the tag.
 *
 * `partial` is for a reply still being streamed: a mention could yet turn out
 * to be a block, so the text from it on is held back until the reply ends.
 */
export function stripThinkTags(
	content: string,
	options: {partial?: boolean} = {},
): string {
	if (!/<\/?think/i.test(content)) return content;
	const {blocks, orphans, mention} = scanThink(content);
	const removals: Range[] = [...blocks, ...orphans];
	if (options.partial && mention !== null) {
		removals.push([mention, content.length]);
	}
	return removeRanges(content, mergeRanges(removals));
}

/**
 * Strips think tags from a reply without touching anything inside a tool call.
 * Every call format the parser understands is masked: XML, `<function=name>`
 * and JSON, so a `<think>` in a `write_file` argument survives whichever shape
 * the model used.
 */
export function stripThinkTagsOutsideToolCalls(
	content: string,
	toolNames?: readonly string[],
): string {
	// Nothing to strip: skip the call-range scan, which parses the reply three
	// times (XML, function tags, JSON) and is measurable on a large body.
	if (!/<\/?think/i.test(content)) return content;
	const calls = [
		...XMLToolCallParser.findToolCallRanges(content, toolNames),
		...parseFunctionTagToolCalls(content).ranges,
		...parseJSONToolCalls(content).ranges,
	];
	const {blocks, orphans, mention} = scanThink(content);
	// A call after an unclosed opener may be unfinished reasoning, so there the
	// opener never gets the benefit of the doubt.
	if (mention !== null && calls.some(([start]) => start > mention)) {
		blocks.push([mention, content.length]);
	}
	// Order decides. A block that opens outside any call is reasoning, and
	// everything in it goes, even call-shaped text. A block inside a call that
	// opened first is argument content and stays, but the call has to close
	// after the block: a call-shaped opening in prose that only finds its
	// closing tag inside the block is not a call around the block.
	const reasoning = blocks.filter(
		([start, end]) =>
			!calls.some(([callStart, callEnd]) => callStart < start && end < callEnd),
	);
	const keptCalls = calls.filter(([start]) => !containsIndex(reasoning, start));
	const removals: Range[] = [...reasoning];
	for (const orphan of orphans) {
		if (containsIndex(keptCalls, orphan[0])) continue;
		removals.push(orphan);
	}
	return removeRanges(content, mergeRanges(removals));
}

/**
 * Result of parsing tool calls from content
 */
type ParseResult =
	| {
			success: true;
			toolCalls: ToolCall[];
			cleanedContent: string;
	  }
	| {
			success: false;
			error: string;
			examples: string;
	  };

const JSON_FENCE_REGEX = /```(?:json)?\s*\n?([\s\S]*?)\n?```/gi;
const JSON_OBJECT_START_REGEX = /\{\s*"(?:name|arguments)"\s*:/g;

// Total characters the inline scans of one reply may read. Scans that fall
// out of step with the quotes of cut-off calls can't be cached and would each
// read to the end of the reply.
const JSON_SCAN_BUDGET_BASE = 1_000_000;
const JSON_SCAN_BUDGET_PER_CHAR = 4;

type JSONScanState = {
	// Where each object a scan has passed ends (null if it never closes), so
	// many unclosed openers cost one scan instead of one each.
	ends: Map<number, number | null>;
	budget: number;
	exhausted: boolean;
};

// Braces inside JSON strings must not end the enclosing tool call.
function findJSONObjectEnd(
	content: string,
	start: number,
	state: JSONScanState,
): number | null {
	const known = state.ends.get(start);
	if (known !== undefined) return known;

	const limit = Math.min(content.length, start + state.budget);
	const openers: number[] = [];
	let inString = false;
	let escaped = false;
	let index = start;

	for (; index < limit; index++) {
		const char = content[index];
		if (inString) {
			if (char === '\n' || char === '\r') {
				// JSON strings can't hold a raw line break, even escaped, so no
				// open object here can parse.
				break;
			}
			if (escaped) {
				escaped = false;
			} else if (char === '\\') {
				escaped = true;
			} else if (char === '"') {
				inString = false;
			}
			continue;
		}

		if (char === '"') {
			inString = true;
		} else if (char === '{') {
			openers.push(index);
		} else if (char === '}') {
			const opener = openers.pop();
			if (opener !== undefined) state.ends.set(opener, index + 1);
			if (openers.length === 0) {
				state.budget -= index + 1 - start;
				return index + 1;
			}
		}
	}

	state.budget -= index - start;
	if (index === limit && limit < content.length) {
		state.exhausted = true;
		return null;
	}
	for (const opener of openers) state.ends.set(opener, null);
	return null;
}

const STRING_ARGUMENTS_ERROR =
	'Invalid tool call: "arguments" must be an object, not a string';

type JSONToolCallAttempt =
	| {kind: 'call'; call: ToolCall}
	| {kind: 'string-arguments'};

function tryParseJSONToolCall(raw: string): JSONToolCallAttempt | null {
	try {
		const parsed = JSON.parse(raw) as {
			name?: unknown;
			arguments?: unknown;
		};
		// String arguments stay rejected. The parsed value still shows a
		// string when the text holds escaped quotes, which the malformed
		// regex cannot see.
		if (
			typeof parsed.name === 'string' &&
			parsed.name &&
			typeof parsed.arguments === 'string'
		) {
			return {kind: 'string-arguments'};
		}
		if (
			typeof parsed.name !== 'string' ||
			!parsed.name ||
			parsed.arguments === null ||
			typeof parsed.arguments !== 'object' ||
			Array.isArray(parsed.arguments)
		) {
			return null;
		}
		return {
			kind: 'call',
			call: {
				id: generateToolCallId(),
				function: {
					name: parsed.name,
					arguments: parsed.arguments as Record<string, unknown>,
				},
			},
		};
	} catch {
		return null;
	}
}

// Same `{` position as the malformed-pattern regex. Optional indent is
// allowed; a brace in the middle of a sentence stays prose.
function braceStartsLine(content: string, braceIndex: number): boolean {
	for (let index = braceIndex - 1; index >= 0; index--) {
		const char = content[index];
		if (char === '\n') return true;
		if (!/\s/.test(char)) return false;
	}
	return true;
}

function skipSpaceBackward(content: string, index: number): number {
	let cursor = index;
	while (cursor >= 0 && /\s/.test(content[cursor])) cursor--;
	return cursor;
}

// `{` that is a JSON value: after `[`, a comma following a value, or a key.
// The scanner already accepts that object when arguments is an object. A
// brace after ordinary words, including a quoted phrase, stays prose.
function braceContinuesJSONValue(content: string, braceIndex: number): boolean {
	const beforeBrace = skipSpaceBackward(content, braceIndex - 1);
	if (beforeBrace < 0) return false;
	const before = content[beforeBrace];
	if (before === '[') return true;
	if (before === ',') {
		const beforeComma = skipSpaceBackward(content, beforeBrace - 1);
		return (
			beforeComma >= 0 &&
			(content[beforeComma] === '}' || content[beforeComma] === ']')
		);
	}
	if (before !== ':') return false;
	const quote = skipSpaceBackward(content, beforeBrace - 1);
	if (quote < 0 || content[quote] !== '"') return false;
	let key = quote - 1;
	while (key >= 0 && /[\w-]/.test(content[key])) key--;
	if (key < 0 || content[key] !== '"') return false;
	const beforeKey = skipSpaceBackward(content, key - 1);
	return (
		beforeKey >= 0 && (content[beforeKey] === '{' || content[beforeKey] === ',')
	);
}

/**
 * JSON fallback parser for open-weights models that emit JSON-shaped tool calls
 * instead of XML (the panicked-into-JSON failure mode). Handles markdown-fenced
 * blocks and bare `{"name":..., "arguments":...}` objects. Its calls are only
 * used when the XML and function-tag parsers found none.
 */
function parseJSONToolCalls(
	content: string,
	skipRanges: Array<[number, number]> = [],
): {
	toolCalls: ToolCall[];
	cleanedContent: string;
	ranges: Array<[number, number]>;
	// The scan budget ran out, so calls later in the reply may be missed.
	exhausted: boolean;
	// Arguments JSON.parse left as a string, where a real call would be kept.
	stringArguments: boolean;
} {
	const toolCalls: ToolCall[] = [];
	const matchedRanges: Array<[number, number]> = [];
	let stringArguments = false;

	let fenceMatch: RegExpExecArray | null;
	const fencePattern = new RegExp(JSON_FENCE_REGEX);
	while ((fenceMatch = fencePattern.exec(content)) !== null) {
		const inner = (fenceMatch[1] ?? '').trim();
		const attempt = tryParseJSONToolCall(inner);
		if (attempt?.kind === 'string-arguments') {
			stringArguments = true;
		} else if (attempt?.kind === 'call') {
			toolCalls.push(attempt.call);
			matchedRanges.push([
				fenceMatch.index,
				fenceMatch.index + fenceMatch[0].length,
			]);
		}
	}

	const scan: JSONScanState = {
		ends: new Map(),
		budget: JSON_SCAN_BUDGET_BASE + content.length * JSON_SCAN_BUDGET_PER_CHAR,
		exhausted: false,
	};
	let inlineMatch: RegExpExecArray | null;
	const inlinePattern = new RegExp(JSON_OBJECT_START_REGEX);
	while ((inlineMatch = inlinePattern.exec(content)) !== null) {
		const start = inlineMatch.index;
		if (matchedRanges.some(([s, e]) => start >= s && start < e)) continue;
		const skipped = skipRanges.find(([s, e]) => start >= s && start < e);
		if (skipped) {
			inlinePattern.lastIndex = skipped[1];
			continue;
		}
		const end = findJSONObjectEnd(content, start, scan);
		if (scan.exhausted) break;
		if (end === null) continue;
		const attempt = tryParseJSONToolCall(content.slice(start, end));
		if (attempt?.kind === 'string-arguments') {
			if (
				braceStartsLine(content, start) ||
				braceContinuesJSONValue(content, start)
			) {
				stringArguments = true;
			}
			continue;
		}
		if (attempt?.kind === 'call') {
			toolCalls.push(attempt.call);
			matchedRanges.push([start, end]);
			// Skip only past parsed calls: a non-call object can still
			// contain one.
			inlinePattern.lastIndex = end;
		}
	}

	if (toolCalls.length === 0) {
		return {
			toolCalls,
			cleanedContent: content,
			ranges: matchedRanges,
			exhausted: scan.exhausted,
			stringArguments,
		};
	}

	return {
		toolCalls,
		cleanedContent: removeRanges(content, matchedRanges),
		ranges: matchedRanges,
		exhausted: scan.exhausted,
		stringArguments,
	};
}

const FUNCTION_TAG_REGEX = /<function=(\w+)>([\s\S]*?)<\/function>/g;

/**
 * Parses Llama 3.x-style `<function=name>{json}</function>` tool calls.
 * Llama 3.1/3.2/3.3 emits this format for zero-shot custom function calling.
 * The opening tag carries the function name; the body is a JSON object with
 * the arguments. Skips matches whose body isn't valid JSON so we don't
 * accidentally consume unrelated text wrapped in similar-looking tags.
 */
function parseFunctionTagToolCalls(content: string): {
	toolCalls: ToolCall[];
	cleanedContent: string;
	ranges: Array<[number, number]>;
} {
	const toolCalls: ToolCall[] = [];
	const matchedRanges: Array<[number, number]> = [];
	const pattern = new RegExp(FUNCTION_TAG_REGEX);

	let match: RegExpExecArray | null;
	while ((match = pattern.exec(content)) !== null) {
		const name = match[1];
		const body = (match[2] ?? '').trim();
		if (!name) continue;

		let args: Record<string, unknown> = {};
		if (body) {
			try {
				const parsed = JSON.parse(body);
				if (
					parsed === null ||
					typeof parsed !== 'object' ||
					Array.isArray(parsed)
				) {
					continue;
				}
				args = parsed as Record<string, unknown>;
			} catch {
				continue;
			}
		}

		toolCalls.push({
			id: generateToolCallId(),
			function: {name, arguments: args},
		});
		matchedRanges.push([match.index, match.index + match[0].length]);
	}

	if (toolCalls.length === 0) {
		return {toolCalls, cleanedContent: content, ranges: matchedRanges};
	}

	return {
		toolCalls,
		cleanedContent: removeRanges(content, matchedRanges),
		ranges: matchedRanges,
	};
}

/**
 * Blank out valid function-tag / JSON tool calls before the XML scan, so XML
 * quoted inside their arguments (e.g. a write_file of docs containing
 * `<execute_bash>...`) is not mistaken for a separate call. Spans enclosed by
 * an XML call are kept: there the JSON is that call's argument.
 */
function maskEmbeddedCalls(
	content: string,
	ranges: Array<[number, number]>,
	toolNames?: readonly string[],
): string {
	if (ranges.length === 0) return content;
	const xmlRanges = XMLToolCallParser.findToolCallRanges(content, toolNames);
	let result = content;
	for (const [start, end] of ranges) {
		if (xmlRanges.some(([s, e]) => s <= start && end <= e)) continue;
		result =
			result.slice(0, start) + ' '.repeat(end - start) + result.slice(end);
	}
	return result;
}

const JSON_MALFORMED_PATTERNS: Array<{
	regex: RegExp;
	error: string;
	namesTool?: boolean;
}> = [
	{
		// A raw newline inside the string never reaches JSON.parse.
		regex:
			/(?:^|\n)\s*\{\s*"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:\s*"[^"]*"\s*\}/,
		error: STRING_ARGUMENTS_ERROR,
	},
	{
		regex: /(?:^|\n)\s*\{\s*"name"\s*:\s*"([^"]+)"\s*,?\s*\}/g,
		error: 'Incomplete tool call: missing "arguments" field',
		// `{"name": "demo"}` is also just data, so the name has to be a tool's.
		namesTool: true,
	},
	{
		regex: /(?:^|\n)\s*\{\s*"arguments"\s*:\s*\{[^}]*\}\s*\}/,
		error: 'Incomplete tool call: missing "name" field',
	},
];

// `tag` is what XMLToolCallParser left in the call: an opening tag that is
// never closed, or a closing tag with no opening tag.
function describeBrokenTag(toolName: string, tag: string): string {
	if (tag.startsWith('</')) {
		return `Invalid tool call: ${tag} inside <${toolName}> does not close any parameter`;
	}
	return `Invalid tool call: ${tag} inside <${toolName}> is never closed with </${tag.slice(1)}`;
}

function detectMalformedJSONToolCall(
	content: string,
	toolNames?: readonly string[],
): {error: string; examples: string} | null {
	for (const {regex, error, namesTool} of JSON_MALFORMED_PATTERNS) {
		const found =
			namesTool && toolNames
				? Array.from(content.matchAll(regex)).some(match =>
						toolNames.includes(match[1] ?? ''),
					)
				: content.search(regex) >= 0;
		if (found) {
			return {error, examples: FORMAT_GUIDANCE_MESSAGE};
		}
	}
	return null;
}

/**
 * Strips XML- and JSON-shaped tool call text from content. Used on the native
 * path when the model emits tool calls via the SDK protocol AND echoes the
 * same call back as text in the assistant message ("Ghost Echo").
 *
 * Caller is expected to gate this on `toolCalls.length > 0` so legitimate
 * prose discussing tool call shapes doesn't get silently erased on turns
 * where the model never actually called a tool.
 */
export function stripEmbeddedToolCallText(
	content: unknown,
	toolNames: readonly string[],
): string {
	const contentStr = ensureString(content);
	const afterXml = XMLToolCallParser.removeToolCallsFromContent(
		contentStr,
		toolNames,
	);
	const {cleanedContent: afterFnTag} = parseFunctionTagToolCalls(afterXml);
	const {cleanedContent} = parseJSONToolCalls(afterFnTag);
	return cleanedContent === contentStr
		? contentStr
		: normalizeWhitespace(cleanedContent);
}

/**
 * Parses XML tool calls from content (used for non-tool-calling models).
 * Falls back to JSON parsing for open-weights models that revert to JSON-shaped
 * tool calls under reasoning pressure. Only runs on the XML fallback path when
 * native tool calling is disabled.
 * Type-preserving: Accepts unknown type, converts to string for processing.
 *
 * `toolNames` (the tools offered to the model) turns on the broken-call
 * checks: an XML call to one of them that is never closed, or that leaves a
 * parameter open, returns success: false instead of ending the turn as plain
 * text or running with that argument missing.
 */
export function parseToolCalls(
	content: unknown,
	toolNames?: readonly string[],
	toolSchemas?: ToolSchemas,
): ParseResult {
	// 1. Safety Coercion
	const contentStr = ensureString(content);

	// Strip think tags first - some models (like GLM-4) emit these for
	// chain-of-thought. Tool-call spans are left alone: a `<think>` inside a
	// `write_file` argument is file content, not reasoning.
	const strippedContent = stripThinkTagsOutsideToolCalls(contentStr, toolNames);

	const fnTagResult = parseFunctionTagToolCalls(strippedContent);
	let jsonResult = parseJSONToolCalls(strippedContent);
	if (jsonResult.exhausted) {
		// JSON text inside an XML call's arguments is that call's content, so
		// it shouldn't use up the budget.
		jsonResult = parseJSONToolCalls(
			strippedContent,
			XMLToolCallParser.findToolCallRanges(strippedContent, toolNames),
		);
	}
	// Unscanned JSON calls can't be masked, so XML quoted in their arguments
	// would run as calls of its own.
	if (jsonResult.exhausted) {
		return {
			success: false,
			error:
				'Too many incomplete JSON tool calls to parse. Send only complete tool calls.',
			examples: FORMAT_GUIDANCE_MESSAGE,
		};
	}
	const xmlContent = maskEmbeddedCalls(
		strippedContent,
		[...fnTagResult.ranges, ...jsonResult.ranges],
		toolNames,
	);

	// A broken call fails the whole reply, even next to calls that parsed, so
	// the model never acts on half of what it sent.
	const unclosed =
		toolNames && XMLToolCallParser.findUnclosedToolCall(xmlContent, toolNames);
	if (unclosed) {
		return {
			success: false,
			error: `Incomplete tool call: <${unclosed}> is never closed with </${unclosed}>`,
			examples: FORMAT_GUIDANCE_MESSAGE,
		};
	}

	// 2. Try XML parser for valid tool calls (OPTIMISTIC: Success first!)
	if (XMLToolCallParser.hasToolCalls(xmlContent, toolNames)) {
		// Parse valid XML tool calls
		const parsedCalls = XMLToolCallParser.parseToolCalls(
			xmlContent,
			toolSchemas,
			toolNames,
		);
		const broken = parsedCalls.find(
			call => call.brokenTag && toolNames?.includes(call.toolName),
		);
		if (broken?.brokenTag) {
			return {
				success: false,
				error: describeBrokenTag(broken.toolName, broken.brokenTag),
				examples: FORMAT_GUIDANCE_MESSAGE,
			};
		}
		const convertedCalls = XMLToolCallParser.convertToToolCalls(parsedCalls);

		if (convertedCalls.length > 0) {
			const cleanedContent = XMLToolCallParser.removeToolCallsFromContent(
				strippedContent,
				[...(toolNames ?? []), ...parsedCalls.map(call => call.toolName)],
			);
			return {
				success: true,
				toolCalls: convertedCalls,
				cleanedContent,
			};
		}
	}

	// 3. Try Llama 3.x function-tag fallback: <function=name>{json}</function>
	if (fnTagResult.toolCalls.length > 0) {
		return {
			success: true,
			toolCalls: fnTagResult.toolCalls,
			cleanedContent: normalizeWhitespace(fnTagResult.cleanedContent),
		};
	}

	// 4. Try JSON fallback (open-weights models that emit JSON-shaped tool calls)
	if (jsonResult.toolCalls.length > 0) {
		return {
			success: true,
			toolCalls: jsonResult.toolCalls,
			cleanedContent: normalizeWhitespace(jsonResult.cleanedContent),
		};
	}

	// 4. Check for malformed XML patterns (DEFENSIVE: Error second!)
	const xmlMalformed =
		XMLToolCallParser.detectMalformedToolCall(strippedContent);
	if (xmlMalformed) {
		return {
			success: false,
			error: xmlMalformed.error,
			examples: xmlMalformed.examples,
		};
	}

	// 5. Check for malformed JSON tool call attempts. Escaped quotes are
	// classified from the parsed value; the regex still covers a raw newline.
	if (jsonResult.stringArguments) {
		return {
			success: false,
			error: STRING_ARGUMENTS_ERROR,
			examples: FORMAT_GUIDANCE_MESSAGE,
		};
	}
	const jsonMalformed = detectMalformedJSONToolCall(strippedContent, toolNames);
	if (jsonMalformed) {
		return {
			success: false,
			error: jsonMalformed.error,
			examples: jsonMalformed.examples,
		};
	}

	// 6. No tool calls found, so the text is the answer: nothing was cut out of
	// it, and its spacing (code, tables, JSON strings) is left as written.
	return {
		success: true,
		toolCalls: [],
		cleanedContent: strippedContent.trim(),
	};
}

type NativeTurnParseResult = ParseResult & {
	/**
	 * The reply holds more than the calls (prose, or code around them), so it
	 * may be quoting a call rather than making one.
	 */
	mayBeQuoted: boolean;
};

/**
 * Parses tool calls from the text of a turn that offered native tools and got
 * no native call back. Such a reply is usually an ordinary answer, which can
 * show a call or any XML or JSON, so this is stricter than `parseToolCalls`:
 *
 * - a call in a code block or inline code is an example and stays text, unless
 *   that code is the whole reply
 * - only calls to an offered tool count; a reply without one is left as written
 * - `mayBeQuoted` tells the caller not to run the calls without asking
 */
export function parseNativeTurnToolCalls(
	content: string,
	offeredNames: readonly string[],
	brokenCallNames?: readonly string[],
	toolSchemas?: ToolSchemas,
): NativeTurnParseResult {
	const stripped = stripThinkTagsOutsideToolCalls(content);
	const trimmed = stripped.trim();
	const calls = [
		...XMLToolCallParser.findToolCallRanges(trimmed),
		...parseFunctionTagToolCalls(trimmed).ranges,
		...parseJSONToolCalls(trimmed).ranges,
	];
	const codeRanges = findCodeRanges(trimmed, calls);
	const onlyCode =
		codeRanges[0]?.[0] === 0 && codeRanges[0][1] === trimmed.length;

	// Swap each code range for a placeholder the parsers see as plain text, and
	// put it back into whatever text is left. Noncharacters cannot occur in
	// real text, so a reply cannot spell a placeholder itself.
	const code: string[] = [];
	let masked = trimmed;
	if (!onlyCode && codeRanges.length > 0) {
		masked = '';
		let from = 0;
		for (const [start, end] of codeRanges) {
			masked += `${trimmed.slice(from, start)}\uFDD0${code.length}\uFDD1`;
			code.push(trimmed.slice(start, end));
			from = end;
		}
		masked += trimmed.slice(from);
	}

	const asText: NativeTurnParseResult = {
		success: true,
		toolCalls: [],
		cleanedContent: trimmed,
		mayBeQuoted: false,
	};
	const parsed = parseToolCalls(masked, brokenCallNames, toolSchemas);
	if (!parsed.success) return {...parsed, mayBeQuoted: false};
	const toolCalls = parsed.toolCalls.filter(call =>
		offeredNames.includes(call.function.name),
	);
	if (toolCalls.length === 0) return asText;
	return {
		success: true,
		toolCalls,
		cleanedContent: parsed.cleanedContent.replace(
			/\uFDD0(\d+)\uFDD1/g,
			(placeholder, index: string) => code[Number(index)] ?? placeholder,
		),
		mayBeQuoted: onlyCode || parsed.cleanedContent.trim() !== '',
	};
}
