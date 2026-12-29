import {stripThinkTags} from '@/tool-calling/index';

/**
 * Removes each `<name ...>...</name>` block whose name is in `names`; an
 * unclosed one hides everything after it.
 */
function stripBlocks(text: string, names: Set<string>): string {
	const openTag = /<([^\s<>/]+)(?:\s[^>]*)?>/g;
	let out = '';
	let pos = 0;
	for (let open = openTag.exec(text); open; open = openTag.exec(text)) {
		const name = (open[1] ?? '').toLowerCase();
		if (!names.has(name)) continue;
		out += text.slice(pos, open.index);
		const closeTag = /<\/([^\s<>]+)>/g;
		closeTag.lastIndex = openTag.lastIndex;
		let end = -1;
		for (let close = closeTag.exec(text); close; close = closeTag.exec(text)) {
			if ((close[1] ?? '').toLowerCase() === name) {
				end = closeTag.lastIndex;
				break;
			}
		}
		if (end < 0) return out;
		pos = end;
		openTag.lastIndex = end;
	}
	return out + text.slice(pos);
}

const FUNCTION_TAG_START = /<function=[\s\S]*$/i;

/** The text before the first text-form tool call, if there is one. */
function beforeToolCall(text: string, names: Set<string>): string {
	const openTag = /<([^\s<>/]+)(?:\s[^>]*)?>/g;
	let end = text.search(FUNCTION_TAG_START);
	if (end < 0) end = text.length;
	for (let open = openTag.exec(text); open; open = openTag.exec(text)) {
		if (open.index >= end) break;
		if (names.has((open[1] ?? '').toLowerCase()))
			return text.slice(0, open.index);
	}
	return text.slice(0, end);
}

export interface PlainStreamFilter {
	/** Takes the next streamed token and returns the text safe to print now. */
	push(token: string): string;
	/**
	 * Returns the visible text still held back at the end of the reply.
	 * `textToolCalls` says whether this reply's text is parsed for tool calls:
	 * if so they are left out, if not they are part of the answer.
	 */
	flush(options: {textToolCalls: boolean}): string;
}

/**
 * Builds the visible part of a streamed reply for plain output. `<think>`
 * blocks are removed. Text-form tool calls (`<tool_name>...</tool_name>`,
 * `<function=...>`, `<tool_call>`) are only markup when the model runs without
 * native tools, which is known once the reply has arrived, so printing pauses
 * at the first one and `flush` decides. A trailing tag that is still being
 * written is held back so a split `<thi` + `nk>` never leaks.
 */
export function createPlainStreamFilter(
	toolNames: string[],
): PlainStreamFilter {
	const names = new Set(
		['tool_call', ...toolNames].map(name => name.toLowerCase()),
	);
	let raw = '';
	let printed = '';
	const advance = (visible: string) => {
		if (!visible.startsWith(printed)) return '';
		const delta = visible.slice(printed.length);
		printed = visible;
		return delta;
	};
	return {
		push(token) {
			raw += token;
			const text = stripThinkTags(raw, {partial: true});
			return advance(beforeToolCall(text, names).replace(/<\/?[\w=-]*$/, ''));
		},
		flush({textToolCalls}) {
			const text = stripThinkTags(raw);
			return advance(
				textToolCalls
					? stripBlocks(text, names)
							.replace(/<function=[^>]*>[\s\S]*?<\/function>/gi, '')
							.replace(FUNCTION_TAG_START, '')
					: text,
			);
		},
	};
}
