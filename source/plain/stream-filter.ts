const escapeRegExp = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Builds the visible part of a streamed reply for plain output: `<think>`
 * blocks and text-form tool calls (`<tool_name>...</tool_name>`,
 * `<function=...>`, `<tool_call>`) are removed, an unclosed one hides
 * everything after it, and until the reply is final a trailing tag that is
 * still being written is held back so a split `<thi` + `nk>` never leaks.
 */
function visibleText(raw: string, toolNames: string[], final: boolean): string {
	const tags = ['think', 'tool_call', ...toolNames.map(escapeRegExp)];
	let text = raw;
	for (const tag of tags) {
		const open = `<${tag}(?:\\s[^>]*)?>`;
		text = text
			.replace(new RegExp(`${open}[\\s\\S]*?</${tag}>`, 'gi'), '')
			.replace(new RegExp(`${open}[\\s\\S]*$`, 'i'), '');
	}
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
