import {BINARY_DETECTION_CHUNK_CHARS, MAX_LINE_LENGTH_CHARS} from '@/constants';

/**
 * Content checks shared by every path that puts a file's text in front of the
 * model (`read_file` and `@file` mentions), so the two cannot drift apart.
 */

/**
 * True when decoded file content looks like binary data. Binary files
 * (executables, databases, archives) decode to U+FFFD and control characters;
 * a NUL in the leading chunk is the usual tell, as in git.
 */
export function looksBinary(content: string): boolean {
	return content.slice(0, BINARY_DETECTION_CHUNK_CHARS).includes('\0');
}

/**
 * The first line in `lines[start..end)` (0-based, end exclusive) longer than
 * `MAX_LINE_LENGTH_CHARS`, which marks minified or binary content, or
 * `undefined` when every line is short enough.
 */
export function findOverlongLine(
	lines: readonly string[],
	start = 0,
	end = lines.length,
): {index: number; length: number} | undefined {
	for (let i = Math.max(0, start); i < Math.min(end, lines.length); i++) {
		const line = lines[i];
		if (line && line.length > MAX_LINE_LENGTH_CHARS) {
			return {index: i, length: line.length};
		}
	}
	return undefined;
}
