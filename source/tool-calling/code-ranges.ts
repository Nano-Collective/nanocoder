type Range = [number, number];

// A fence opens on its own line (indented or quoted is fine); a backtick
// fence cannot have a backtick in its info string. Anything else is inline.
const CODE_OPENER =
	/^[ \t>]*(`{3,})[^`\n]*(?:\n|$)|^[ \t>]*(~{3,})[^\n]*(?:\n|$)|`+/gm;

/**
 * The first markdown code range (fenced block or inline span) that starts at
 * or after `from`. A fence that never closes runs to the end of the content;
 * an inline span has to close on its own line.
 */
export function nextCodeRange(content: string, from: number): Range | null {
	const opener = new RegExp(CODE_OPENER);
	opener.lastIndex = from;
	let match: RegExpExecArray | null;
	while ((match = opener.exec(content)) !== null) {
		const fence = match[1] ?? match[2];
		if (fence) {
			const start = match.index + match[0].indexOf(fence);
			const closer = /^[ \t>]*(`{3,}|~{3,})[ \t\r]*$/gm;
			closer.lastIndex = opener.lastIndex;
			let close: RegExpExecArray | null;
			while ((close = closer.exec(content)) !== null) {
				const run = close[1] ?? '';
				if (run[0] === fence[0] && run.length >= fence.length) {
					return [start, closer.lastIndex];
				}
			}
			return [start, content.length];
		}
		const newline = content.indexOf('\n', match.index);
		const lineEnd = newline < 0 ? content.length : newline;
		const run = /`+/g;
		run.lastIndex = opener.lastIndex;
		let close: RegExpExecArray | null;
		while ((close = run.exec(content)) !== null && close.index < lineEnd) {
			if (close[0].length === match[0].length) {
				return [match.index, run.lastIndex];
			}
		}
	}
	return null;
}

/**
 * Every code range in `content` that is not part of one of `skip` (tool calls:
 * backticks in a call's arguments are file content). A skip range that starts
 * inside code is itself quoted, so it does not hide that code.
 */
export function findCodeRanges(
	content: string,
	skip: readonly Range[] = [],
): Range[] {
	const skips = [...skip].sort((a, b) => a[0] - b[0]);
	const ranges: Range[] = [];
	let at = 0;
	let index = 0;
	while (true) {
		const code = nextCodeRange(content, at);
		if (!code) return ranges;
		while (index < skips.length && (skips[index] as Range)[0] < at) index++;
		const skipped = skips[index];
		if (skipped && skipped[0] < code[0]) {
			at = Math.max(at, skipped[1]);
			continue;
		}
		ranges.push(code);
		at = code[1];
	}
}
