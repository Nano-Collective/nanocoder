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

/**
 * Builds the visible part of a streamed reply for plain output: `<think>`
 * blocks and text-form tool calls (`<tool_name>...</tool_name>`,
 * `<function=...>`, `<tool_call>`) are removed, an unclosed one hides
 * everything after it, and until the reply is final a trailing tag that is
 * still being written is held back so a split `<thi` + `nk>` never leaks.
 */
function visibleText(raw: string, toolNames: string[], final: boolean): string {
	const names = new Set(
		['think', 'tool_call', ...toolNames].map(name => name.toLowerCase()),
	);
	let text = stripBlocks(raw, names);
	text = text
		.replace(/<function=[^>]*>[\s\S]*?<\/function>/gi, '')
		.replace(/<function=[\s\S]*$/i, '')
		.replace(/<\/think>/gi, '');
	if (!final) {
		text = text.replace(/<\/?[\w=-]*$/, '');
	}
	return text;
}

export interface PlainStreamFilter {
	/** Takes the next streamed token and returns the text safe to print now. */
	push(token: string): string;
	/** Returns whatever visible text was still held back at the end of the reply. */
	flush(): string;
}

export function createPlainStreamFilter(
	toolNames: string[],
): PlainStreamFilter {
	let raw = '';
	let printed = '';
	const advance = (final: boolean) => {
		const visible = visibleText(raw, toolNames, final);
		if (!visible.startsWith(printed)) return '';
		const delta = visible.slice(printed.length);
		printed = visible;
		return delta;
	};
	return {
		push(token) {
			raw += token;
			return advance(false);
		},
		flush() {
			return advance(true);
		},
	};
}
