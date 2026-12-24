import test from 'ava';
import {BINARY_DETECTION_CHUNK_CHARS, MAX_LINE_LENGTH_CHARS} from '@/constants';
import {findOverlongLine, looksBinary} from './text-content-checks.js';

test('looksBinary is true for a NUL in the leading chunk', t => {
	t.true(looksBinary('SQLite format 3\0rest'));
	t.true(looksBinary(`${'a'.repeat(BINARY_DETECTION_CHUNK_CHARS - 1)}\0`));
});

test('looksBinary is false for text and for a NUL past the leading chunk', t => {
	t.false(looksBinary('plain text\nwith lines'));
	t.false(looksBinary(''));
	t.false(looksBinary(`${'a'.repeat(BINARY_DETECTION_CHUNK_CHARS)}\0`));
});

test('findOverlongLine returns the first line over the limit', t => {
	const long = 'x'.repeat(MAX_LINE_LENGTH_CHARS + 1);
	t.deepEqual(findOverlongLine(['short', long, long]), {
		index: 1,
		length: MAX_LINE_LENGTH_CHARS + 1,
	});
});

test('findOverlongLine accepts a line exactly at the limit', t => {
	t.is(findOverlongLine(['x'.repeat(MAX_LINE_LENGTH_CHARS)]), undefined);
	t.is(findOverlongLine([]), undefined);
});

test('findOverlongLine only looks inside the given range', t => {
	const lines = ['a', 'x'.repeat(MAX_LINE_LENGTH_CHARS + 1), 'b'];
	t.is(findOverlongLine(lines, 2), undefined);
	t.is(findOverlongLine(lines, 0, 1), undefined);
	t.is(findOverlongLine(lines, 1, 2)?.index, 1);
	t.is(findOverlongLine(lines, -5, 99)?.index, 1);
});
