import test from 'ava';
import {Text} from 'ink';
import React from 'react';
import {
	clampOffset,
	findTextMatches,
	nodeToText,
	offsetToRevealRow,
	promptJumpOffset,
	type TranscriptRow,
	transcriptHeight,
} from './transcript-navigation';

test('nodeToText flattens nested elements in render order', t => {
	const node = (
		<>
			<Text>alpha</Text>
			<Text>
				beta <Text>gamma</Text>
			</Text>
			{42}
		</>
	);
	t.is(nodeToText(node), 'alphabeta gamma42');
	t.is(nodeToText(null), '');
	t.is(nodeToText(false), '');
});

test('findTextMatches is case-insensitive and finds every occurrence', t => {
	t.deepEqual(findTextMatches('Needle needle NEEDLE', 'needle'), [0, 7, 14]);
	t.deepEqual(findTextMatches('aaaa', 'aa'), [0, 2]);
	t.deepEqual(findTextMatches('anything', ''), []);
	t.deepEqual(findTextMatches('anything', 'missing'), []);
});

const rows: TranscriptRow[] = [
	{height: 2, isPrompt: false, text: 'welcome'},
	{height: 3, isPrompt: true, text: 'first prompt'},
	{height: 4, isPrompt: false, text: 'reply one'},
	{height: 2, isPrompt: true, text: 'second prompt'},
	{height: 5, isPrompt: false, text: 'reply two'},
];

test('transcriptHeight sums row heights', t => {
	t.is(transcriptHeight(rows), 16);
});

test('offsetToRevealRow aligns a row top with the viewport top', t => {
	// Row 1 starts at 2; content 16, viewport 6 -> offset = 16 - 6 - 2 = 8.
	t.is(offsetToRevealRow(rows, 1, 6), 8);
	// The last row already fits at the bottom, so it never scrolls past it.
	t.is(offsetToRevealRow(rows, 4, 6), 0);
	// Out of range is a no-op.
	t.is(offsetToRevealRow(rows, 99, 6), 0);
});

test('clampOffset keeps offsets inside the measured extent', t => {
	t.is(clampOffset(-3, 10), 0);
	t.is(clampOffset(4, 10), 4);
	t.is(clampOffset(40, 10), 10);
	t.is(clampOffset(4, -1), 0);
});

test('promptJumpOffset walks prompts in both directions', t => {
	// At the bottom (offset 0), `prev` reaches the newest prompt.
	const prev = promptJumpOffset(rows, 0, 6, 'prev');
	t.is(prev, offsetToRevealRow(rows, 3, 6));
	// From there, `prev` reaches the older prompt.
	const older = promptJumpOffset(rows, prev as number, 6, 'prev');
	t.is(older, offsetToRevealRow(rows, 1, 6));
	// `next` walks back towards the newer prompt.
	t.is(
		promptJumpOffset(rows, older as number, 6, 'next'),
		offsetToRevealRow(rows, 3, 6),
	);
	// At the bottom, `next` has nowhere to go.
	t.is(promptJumpOffset(rows, 0, 6, 'next'), 0);
});

test('promptJumpOffset falls back to the extremes without prompts', t => {
	const noPrompts = rows.map(row => ({...row, isPrompt: false}));
	t.is(promptJumpOffset(noPrompts, 3, 6, 'prev'), undefined);
	t.is(promptJumpOffset(noPrompts, 3, 6, 'next'), undefined);
});
