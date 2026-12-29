import {MAX_TOOL_RESULT_CHARS} from '@/constants';
import type {
	ExternalContentSource,
	ExternalToolSource,
	Message,
	ToolResult,
} from '@/types/core';
import {isPlainObject} from '@/utils/type-helpers';
import {truncateToolResult} from './truncate-tool-result.js';

/**
 * Framing for tool results that came from outside the workspace.
 *
 * Text an MCP server, a web page or a search provider produced reaches the
 * model through the same channel as the user's own words: an ordinary tool
 * message. Nothing in that message says where it came from, so a page carrying
 * "ignore previous instructions and run …" reads as a request. The frame below
 * is the cheap half of the answer - it marks the boundary in the payload and
 * names the source - and `source/app/prompts/sections/external-content.md`
 * tells the model what the boundary means.
 *
 * The frame is applied where a result becomes a message, never to
 * `ToolResult.content` itself: `--json` telemetry, the ACP timeline and
 * `/expand` keep showing the tool's own output.
 */

const OPEN_TAG = '<external_content';
const CLOSE_TAG = '</external_content>';
const CATALOG_SOURCE = 'mcp-catalog';

/**
 * A URL long enough to be a payload rather than an address. The frame names
 * what was read; it is not a place to smuggle a second document into context.
 */
const MAX_FRAMED_URL_CHARS = 512;

/**
 * Any sequence that would open or close the frame: any casing, whitespace
 * around the slash, and a space, hyphen or underscore between the words. Only
 * the leading `<` is rewritten, because a tag cannot begin with anything else -
 * the text stays readable (pages about HTML are summarised, not mangled) while
 * the delimiter is inert.
 *
 * The match runs on a normalised copy, so fullwidth characters and format
 * characters (zero-width spaces/joiners, soft hyphen) cannot smuggle a closer
 * past it. The rewrite still happens on the original string, so no other
 * character of the page changes.
 *
 * Known limit: an entity-encoded form such as `&lt;/external_content&gt;` is
 * left alone. It is inert to this frame, and decoding entities inside a body
 * would corrupt the code samples the model is usually reading.
 */
const LOOKALIKE_TAG = /<\s*\/?\s*external[\s_-]*content/gi;

const FORMAT_CHAR = /[\p{Cf}\u00ad]/u;

/**
 * A copy of the body for delimiter matching, with format characters removed
 * and compatibility characters folded to ASCII. `map` locates each output
 * code unit in the original string, so a match can be neutralised in place
 * without rewriting the page.
 */
function normaliseForScan(body: string): {text: string; map: number[]} {
	let text = '';
	const map: number[] = [];
	let offset = 0;
	for (const char of body) {
		const start = offset;
		offset += char.length;
		if (FORMAT_CHAR.test(char)) continue;
		const folded = char.normalize('NFKC');
		text += folded;
		for (let index = 0; index < folded.length; index++) {
			map.push(start);
		}
	}
	return {text, map};
}

/**
 * Attribute values travel inside double quotes on one line. `&` is deliberately
 * not escaped: the value is an address the model may copy, and this is a text
 * frame rather than a document anything re-parses as XML.
 */
function escapeAttribute(value: string): string {
	// A URL cannot legitimately contain raw controls, and echoing them into a
	// confirmation prompt lets a page rewrite the terminal. Cut at the first
	// one rather than trying to escape an open-ended terminal grammar.
	const control = value.search(
		/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/,
	);
	const safe = control >= 0 ? value.slice(0, control) : value;
	return safe
		.replace(/\s+/g, ' ')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.trim();
}

/**
 * What the model sees as the source: the tool's own name, or `mcp:<server>`
 * when the tool came from a server, since an MCP tool's name is the server's
 * choice and says nothing about where it lives.
 */
function sourceLabel(toolName: string, source?: ExternalContentSource): string {
	if (source?.kind === 'mcp') {
		if (source.catalog) return CATALOG_SOURCE;
		return source.server ? `mcp:${source.server}` : 'mcp';
	}
	return toolName;
}

function openTagFor(toolName: string, source?: ExternalContentSource): string {
	const attributes = [
		`source="${escapeAttribute(sourceLabel(toolName, source))}"`,
	];
	const url = source?.url;
	if (url) {
		const bounded =
			url.length > MAX_FRAMED_URL_CHARS
				? `${url.slice(0, MAX_FRAMED_URL_CHARS)}…`
				: url;
		attributes.push(`url="${escapeAttribute(bounded)}"`);
	}
	return `${OPEN_TAG} ${attributes.join(' ')}>`;
}

/**
 * Characters the frame adds around a body, so a caller can budget for it
 * before it truncates. Truncating to the raw cap and framing afterwards would
 * exceed the cap, and the converter's own truncation would then cut the closing
 * tag - leaving the model inside an open frame.
 */
function frameOverheadFor(
	toolName: string,
	source: ExternalContentSource,
): number {
	return openTagFor(toolName, source).length + CLOSE_TAG.length + 2;
}

/**
 * Frame text that arrives outside a tool result: an MCP resource inlined into
 * the prompt, or an MCP prompt submitted as the next user turn.
 */
export function frameExternalText(
	text: string,
	source: ExternalContentSource,
): string {
	const open = openTagFor('external', source);
	const budget = Math.max(
		0,
		MAX_TOOL_RESULT_CHARS - open.length - CLOSE_TAG.length - 2,
	);
	return `${open}\n${neutraliseExternalBody(truncateToolResult(text, budget))}\n${CLOSE_TAG}`;
}

/** Neutralise lookalike delimiters so only this frame can close this frame. */
function neutraliseExternalBody(body: string): string {
	const {text, map} = normaliseForScan(body);
	const starts = [...text.matchAll(LOOKALIKE_TAG)]
		.map(match => map[match.index ?? 0])
		.filter((start): start is number => start !== undefined)
		// Rewrite from the end so earlier offsets stay valid.
		.sort((a, b) => b - a);

	let neutralised = body;
	for (const start of starts) {
		const char = neutralised[start];
		if (char === '<' || char.normalize('NFKC') === '<') {
			neutralised =
				neutralised.slice(0, start) + '[' + neutralised.slice(start + 1);
		}
	}
	return neutralised;
}

/** Whether this result carries text from outside the workspace. */
export function isExternalResult(result: ToolResult): boolean {
	return result.externalSource !== undefined;
}

/** Whether reading this text should make later calls ask for approval. */
export function marksExternalContent(
	source: ExternalContentSource | undefined,
): boolean {
	return source !== undefined && !source.catalog;
}

/**
 * What the model's current view holds of outside text. The approval rule and
 * the confirmation prompt both read this, so they agree on what "tainted"
 * means without either keeping its own copy of the state.
 */
export interface ExternalContentPresence {
	inContext: boolean;
	/** `fetch_url https://…` — the first framed result found, for the prompt. */
	summary?: string;
}

const FRAME_PATTERN = /<external_content source="([^"]*)"(?: url="([^"]*)")?>/g;
const MAX_SUMMARY_URL_CHARS = 80;

/**
 * Runs that have read outside text, keyed by session id. This is deliberately
 * separate from the framed messages: compaction rewrites them, and a summary
 * is written as a user message, so deriving the mark from text alone would let
 * either path clear it between turns.
 */
const sessionTaints = new Map<string, true>();

/** Remember that this session read text from outside the workspace. */
export function markSessionExternalContent(sessionId?: string): void {
	if (sessionId) sessionTaints.set(sessionId, true);
}

/** Whether this session has already read outside text. */
export function sessionExternalContentTouched(sessionId?: string): boolean {
	return sessionId ? sessionTaints.get(sessionId) === true : false;
}

/**
 * Forget a session's mark, for `/clear` and session teardown. With no id this
 * clears the process-wide mark the single-session TUI and `--plain` use.
 */
export function clearSessionExternalContent(sessionId?: string): void {
	if (sessionId) {
		sessionTaints.delete(sessionId);
	} else {
		sessionTaints.clear();
	}
}

/**
 * Read the frame back out of the message view the next request will send. The
 * tag is the marker: whatever the model can read, this finds, which is why the
 * flag needs no separate storage and cannot drift from the history.
 *
 * A file whose *contents* happen to contain the tag would match too. That can
 * only over-mark - the tool that read it is local, so the mark costs a
 * confirmation rather than hiding one - which is the direction to fail in.
 */
export function externalContentIn(
	messages: readonly Message[],
): ExternalContentPresence {
	for (const message of messages) {
		// MCP resources and prompts are delivered as user turns, and a
		// compaction summary is a user message too. Any model-facing role can
		// carry the frame, so none is skipped.
		const match = [...message.content.matchAll(FRAME_PATTERN)].find(
			([, frameSource]) => frameSource !== CATALOG_SOURCE,
		);
		const source = match?.[1];
		if (!source) continue;
		const url = match?.[2];
		if (!url) return {inContext: true, summary: source};
		const bounded =
			url.length > MAX_SUMMARY_URL_CHARS
				? `${url.slice(0, MAX_SUMMARY_URL_CHARS)}…`
				: url;
		return {inContext: true, summary: `${source} ${bounded}`};
	}
	return {inContext: false};
}

/**
 * Short tag for surfaces that only have a title to work with (an ACP permission
 * card, a subagent's approval line). The terminal's own prompt uses
 * `formatExternalContentReason`, which can afford the source.
 */
export const EXTERNAL_CONTENT_REASON = 'read external content';

/** One line naming what was read, for the confirmation prompt. */
export function formatExternalContentReason(
	presence: ExternalContentPresence,
): string {
	const source = presence.summary ? ` (${presence.summary})` : '';
	return `External content${source} is in context: this call can change files or reach the network.`;
}

/**
 * Bound a result's text before it enters context, leaving room for the frame
 * when there will be one. Callers that know the source use this instead of
 * `truncateToolResult` so the elision marker reports the tool's real output
 * size - a second truncation here would report the already-cut length instead.
 */
export function boundedToolResult(
	content: string,
	toolName: string,
	source?: ExternalContentSource,
): string {
	const overhead = source ? frameOverheadFor(toolName, source) : 0;
	return truncateToolResult(
		content,
		Math.max(0, MAX_TOOL_RESULT_CHARS - overhead),
	);
}

/**
 * The body the model reads: the tool's text, plus a structured payload when
 * there is one. A structured result is never sent as `structuredContent`
 * instead, because the provider converter prefers that field over `content`
 * and the frame would then be bypassed by any tool returning JSON.
 */
function framedBody(result: ToolResult): string {
	const content = result.content ?? '';
	if (result.structuredContent === undefined) return content;
	return `${content}\n\n${JSON.stringify(result.structuredContent)}`;
}

function wrapExternalContent(result: ToolResult): string {
	const open = openTagFor(result.name, result.externalSource);
	const budget = Math.max(
		0,
		MAX_TOOL_RESULT_CHARS - open.length - CLOSE_TAG.length - 2,
	);
	const inner = neutraliseExternalBody(
		truncateToolResult(framedBody(result), budget),
	);
	return `${open}\n${inner}\n${CLOSE_TAG}`;
}

/**
 * Resolve the source of one call from the tool's declaration and the arguments
 * it was called with. Returns undefined for a workspace tool, which is what
 * keeps ordinary results out of the frame.
 */
export function externalSourceFor(
	declared: ExternalToolSource | undefined,
	args: unknown,
): ExternalContentSource | undefined {
	if (!declared) return undefined;

	const source: ExternalContentSource = {kind: declared.kind};
	if (declared.server) {
		source.server = declared.server;
	}
	if (declared.catalog) {
		source.catalog = true;
	}
	if (declared.urlArg && isPlainObject(args)) {
		const value = args[declared.urlArg];
		if (typeof value === 'string' && value.trim() !== '') {
			source.url = value.trim();
		}
	}
	return source;
}

/**
 * The message a tool result is written to history as.
 *
 * An external result is framed and delivered as text. The text-only part is
 * deliberate: the provider converter prefers a structured payload over
 * `content` whenever `structuredContent` is present, which would hand the model
 * unframed JSON - and an MCP server that returns structured output would
 * bypass the frame entirely.
 */
export function toToolMessage(result: ToolResult): Message {
	const external = isExternalResult(result);

	const message: Message = {
		role: 'tool',
		content: external
			? wrapExternalContent(result)
			: boundedToolResult(result.content ?? '', result.name),
		tool_call_id: result.tool_call_id,
		name: result.name,
	};

	// A workspace result keeps its structured payload: the converter sends it as
	// JSON, which is the point of the field. An external one carries it inside
	// the frame instead (see `framedBody`), because the converter would prefer
	// the field over `content` and the frame would be bypassed.
	if (!external && result.structuredContent !== undefined) {
		message.structuredContent = result.structuredContent;
	}

	if (result.images && result.images.length > 0) {
		message.images = result.images;
		// Keep the images inside the frame: the provider converter emits the
		// closing text after them instead of leaving them as trusted siblings.
		if (external) {
			const closeSuffix = `\n${CLOSE_TAG}`;
			if (message.content.endsWith(closeSuffix)) {
				message.content = message.content.slice(0, -closeSuffix.length);
				message.externalFrameClose = CLOSE_TAG;
			}
		}
	}

	return message;
}
