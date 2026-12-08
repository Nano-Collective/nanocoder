const ESC = String.fromCodePoint(0x1b);
const ANSI_SGR_RE = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');
const WHITESPACE_RE = /\s/u;
const PUNCTUATION_RE = /[\p{P}\p{S}]/u;
const ALNUM_RE = /[\p{L}\p{N}]/u;

interface CharSpan {
	start: number;
	end: number;
}

type Segment =
	| {kind: 'text'; text: string}
	| {
			kind: 'delim';
			origLength: number;
			remaining: number;
			canOpen: boolean;
			canClose: boolean;
	  };

function collectSpans(text: string, regex: RegExp): CharSpan[] {
	const spans: CharSpan[] = [];
	regex.lastIndex = 0;
	let match: RegExpExecArray | null = regex.exec(text);
	while (match !== null) {
		spans.push({start: match.index, end: match.index + match[0].length});
		match = regex.exec(text);
	}
	return spans;
}

function collectPlaceholderSpans(
	text: string,
	prefixes: readonly string[],
): CharSpan[] {
	const spans: CharSpan[] = [];
	for (const prefix of prefixes) {
		let pos = text.indexOf(prefix);
		while (pos !== -1) {
			let digitEnd = pos + prefix.length;
			while (digitEnd < text.length) {
				const code = text.charCodeAt(digitEnd);
				if (code < 48 || code > 57) break;
				digitEnd++;
			}
			if (digitEnd > pos + prefix.length && text.startsWith('__', digitEnd)) {
				spans.push({start: pos, end: digitEnd + 2});
				pos = text.indexOf(prefix, digitEnd + 2);
			} else {
				pos = text.indexOf(prefix, pos + prefix.length);
			}
		}
	}
	return spans.sort((a, b) => a.start - b.start);
}

function findSpanContaining(spans: CharSpan[], index: number): CharSpan | null {
	for (const span of spans) {
		if (index >= span.start && index < span.end) {
			return span;
		}
		if (span.start > index) {
			break;
		}
	}
	return null;
}

function isEscapedByBackslash(line: string, index: number): boolean {
	let backslashes = 0;
	for (let pos = index - 1; pos >= 0 && line[pos] === '\\'; pos--) {
		backslashes++;
	}
	return backslashes % 2 === 1;
}

function prevVisibleChar(
	line: string,
	pos: number,
	ansiSpans: CharSpan[],
	placeholderSpans: CharSpan[],
): string {
	let index = pos;
	while (index >= 0) {
		const ansi = findSpanContaining(ansiSpans, index);
		if (ansi) {
			index = ansi.start - 1;
			continue;
		}
		// Inline-code and code-block placeholders use leading/trailing underscores;
		// report them as opaque word characters so surrounding `*` still pairs.
		if (findSpanContaining(placeholderSpans, index)) {
			return 'x';
		}
		return line[index] ?? ' ';
	}
	return ' ';
}

function nextVisibleChar(
	line: string,
	pos: number,
	ansiSpans: CharSpan[],
	placeholderSpans: CharSpan[],
): string {
	let index = pos;
	while (index < line.length) {
		const ansi = findSpanContaining(ansiSpans, index);
		if (ansi) {
			index = ansi.end;
			continue;
		}
		if (findSpanContaining(placeholderSpans, index)) {
			return 'x';
		}
		return line[index] ?? ' ';
	}
	return ' ';
}

function classifyDelimiterRun(
	before: string,
	after: string,
): {canOpen: boolean; canClose: boolean} {
	if (before === '/' || after === '/') {
		return {canOpen: false, canClose: false};
	}
	if (ALNUM_RE.test(before) && ALNUM_RE.test(after)) {
		return {canOpen: false, canClose: false};
	}
	const beforeWs = WHITESPACE_RE.test(before);
	const afterWs = WHITESPACE_RE.test(after);
	const beforePunct = !beforeWs && PUNCTUATION_RE.test(before);
	const afterPunct = !afterWs && PUNCTUATION_RE.test(after);

	const canOpen = !afterWs && (!afterPunct || beforeWs || beforePunct);
	const canClose = !beforeWs && (!beforePunct || afterWs || afterPunct);
	return {canOpen, canClose};
}

function tokenizeLine(
	line: string,
	placeholderPrefixes: readonly string[],
): Segment[] {
	const ansiSpans = collectSpans(line, ANSI_SGR_RE);
	const placeholderSpans = collectPlaceholderSpans(line, placeholderPrefixes);
	const segments: Segment[] = [];
	let plainStart = 0;
	let index = 0;

	const flushPlain = (end: number) => {
		if (end > plainStart) {
			segments.push({kind: 'text', text: line.slice(plainStart, end)});
		}
	};

	while (index < line.length) {
		const opaqueSpan =
			findSpanContaining(ansiSpans, index) ??
			findSpanContaining(placeholderSpans, index);
		if (opaqueSpan) {
			index = opaqueSpan.end;
			continue;
		}
		if (line[index] !== '*') {
			index++;
			continue;
		}
		if (isEscapedByBackslash(line, index)) {
			index++;
			continue;
		}

		flushPlain(index);
		const runStart = index;
		while (index < line.length && line[index] === '*') {
			index++;
		}
		const length = index - runStart;
		const before = prevVisibleChar(
			line,
			runStart - 1,
			ansiSpans,
			placeholderSpans,
		);
		const after = nextVisibleChar(line, index, ansiSpans, placeholderSpans);
		const {canOpen, canClose} = classifyDelimiterRun(before, after);
		segments.push({
			kind: 'delim',
			origLength: length,
			remaining: length,
			canOpen,
			canClose,
		});
		plainStart = index;
	}

	flushPlain(line.length);
	return segments;
}

function findMatchingOpener(
	segments: Segment[],
	closerIndex: number,
	closer: Extract<Segment, {kind: 'delim'}>,
): number {
	for (let candidate = closerIndex - 1; candidate >= 0; candidate--) {
		const opener = segments[candidate];
		if (opener?.kind !== 'delim' || !opener.canOpen || opener.remaining === 0) {
			continue;
		}
		// CommonMark §6.2 "rule of 3": a delimiter that can both open and close
		// cannot match when the sum of run lengths is a multiple of 3 unless both
		// runs individually are multiples of 3.
		const ruleOfThreeConflict =
			(opener.canClose || closer.canOpen) &&
			(opener.origLength + closer.origLength) % 3 === 0 &&
			(opener.origLength % 3 !== 0 || closer.origLength % 3 !== 0);
		if (ruleOfThreeConflict) {
			continue;
		}
		return candidate;
	}
	return -1;
}

function renderLine(
	line: string,
	onBold: (inner: string) => string,
	onItalic: (inner: string) => string,
	placeholderPrefixes: readonly string[],
): string {
	if (!line.includes('*')) {
		return line;
	}

	const segments = tokenizeLine(line, placeholderPrefixes);
	let closerIndex = 0;

	while (closerIndex < segments.length) {
		const closer = segments[closerIndex];
		if (
			!closer ||
			closer.kind !== 'delim' ||
			!closer.canClose ||
			closer.remaining === 0
		) {
			closerIndex++;
			continue;
		}

		const openIndex = findMatchingOpener(segments, closerIndex, closer);
		if (openIndex === -1) {
			closerIndex++;
			continue;
		}
		const opener = segments[openIndex] as Extract<Segment, {kind: 'delim'}>;

		const useCount = opener.remaining >= 2 && closer.remaining >= 2 ? 2 : 1;
		let inner = '';
		for (
			let innerIndex = openIndex + 1;
			innerIndex < closerIndex;
			innerIndex++
		) {
			const token = segments[innerIndex];
			if (!token) continue;
			inner += token.kind === 'text' ? token.text : '*'.repeat(token.remaining);
		}
		const wrapped = useCount === 2 ? onBold(inner) : onItalic(inner);
		segments.splice(openIndex + 1, closerIndex - openIndex - 1, {
			kind: 'text',
			text: wrapped,
		});
		opener.remaining -= useCount;
		closer.remaining -= useCount;
		closerIndex = openIndex + 2;

		if (closer.remaining === 0) {
			closerIndex++;
		}
	}

	return segments
		.map(segment =>
			segment.kind === 'text' ? segment.text : '*'.repeat(segment.remaining),
		)
		.join('');
}

/**
 * Render CommonMark `*` / `**` emphasis per line using flanking delimiter
 * rules while leaving spaced operators (`a * b * c`), path globs (`*.ts`),
 * C-style comments, and intraword delimiters (`2**10`) unchanged.
 */
export function renderAsteriskEmphasis(
	text: string,
	onBold: (inner: string) => string,
	onItalic: (inner: string) => string,
	placeholderPrefixes: readonly string[] = [],
): string {
	if (!text.includes('*')) {
		return text;
	}
	return text
		.split('\n')
		.map(line => renderLine(line, onBold, onItalic, placeholderPrefixes))
		.join('\n');
}
