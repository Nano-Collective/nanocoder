export interface FenceSegment {
	kind: 'text' | 'code';
	text: string;
	/** First word of the info string, up to a `:`; empty for text. */
	lang: string;
}

const FENCE_OPEN = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^([ \t]*)(`{3,}|~{3,})\s*$/;

/**
 * Split markdown into prose and fenced code blocks, in reading order. The one
 * place fences are recognised, so the renderer, `/copy code` and `/share`
 * agree on what is a code block. Joining the segments with `\n` puts each code
 * block where its fence lines stood.
 *
 * Follows CommonMark, except that a fence may be indented to any depth (a
 * block inside a nested list item): the info string is free-form, a fence
 * closes only with the same character and at least as many of them, and an
 * unclosed fence runs to the end of the text. Fences inside a blockquote are
 * left as text.
 */
export function splitFences(content: string): FenceSegment[] {
	const segments: FenceSegment[] = [];
	let text: string[] = [];
	let open: {indent: string; fence: string; lang: string} | null = null;
	let code: string[] = [];

	for (const rawLine of content.split('\n')) {
		const line = rawLine.replace(/\r$/, '');

		if (open === null) {
			const match = FENCE_OPEN.exec(line);
			// A backtick fence's info string cannot contain a backtick, which
			// keeps inline code such as ```x``` on one line from opening a block.
			if (match && !(match[2].startsWith('`') && match[3].includes('`'))) {
				if (text.length > 0) {
					segments.push({kind: 'text', text: text.join('\n'), lang: ''});
					text = [];
				}
				open = {
					indent: match[1],
					fence: match[2],
					lang: match[3].trim().split(/[\s:]/)[0] ?? '',
				};
				code = [];
				continue;
			}
			text.push(rawLine);
			continue;
		}

		const close = FENCE_CLOSE.exec(line);
		if (
			close &&
			close[2].startsWith(open.fence) &&
			close[1].length <= open.indent.length + 3
		) {
			segments.push({kind: 'code', text: code.join('\n'), lang: open.lang});
			open = null;
			continue;
		}
		code.push(
			line.startsWith(open.indent) ? line.slice(open.indent.length) : line,
		);
	}

	if (open !== null) {
		segments.push({kind: 'code', text: code.join('\n'), lang: open.lang});
	} else if (text.length > 0) {
		segments.push({kind: 'text', text: text.join('\n'), lang: ''});
	}
	return segments;
}
