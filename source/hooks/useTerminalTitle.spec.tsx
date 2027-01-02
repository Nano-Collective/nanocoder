import test from 'ava';
import {Text} from 'ink';
import {render} from 'ink-testing-library';
import React from 'react';
import {
	buildTerminalTitleSequence,
	POP_TITLE_SEQUENCE,
	PUSH_TITLE_SEQUENCE,
	type TerminalTitleState,
} from '@/terminal/terminal-title';
import {useTerminalTitle} from './useTerminalTitle';

function Probe({
	enabled,
	state,
}: {
	enabled: boolean;
	state: TerminalTitleState;
}) {
	useTerminalTitle({enabled, sessionName: 'my-app', state});
	return <Text>probe</Text>;
}

const TITLE_SEQUENCE = '\u001b]2;';

function isTitleChunk(chunk: string): boolean {
	return (
		chunk.includes(TITLE_SEQUENCE) ||
		chunk === PUSH_TITLE_SEQUENCE ||
		chunk === POP_TITLE_SEQUENCE
	);
}

/** Capture only the bytes the hook writes, not Ink's own frame. */
function captureStdout() {
	const writes: string[] = [];
	const original = process.stdout.write;
	process.stdout.write = ((chunk: string | Uint8Array) => {
		writes.push(
			typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
		);
		return true;
	}) as typeof process.stdout.write;
	return {
		writes,
		titleWrites: () => writes.filter(isTitleChunk),
		finish: () => {
			process.stdout.write = original;
		},
	};
}

test.serial('useTerminalTitle writes nothing when disabled', t => {
	const capture = captureStdout();
	try {
		const {unmount} = render(
			React.createElement(Probe, {enabled: false, state: 'working'}),
		);
		unmount();
	} finally {
		capture.finish();
	}
	t.deepEqual(capture.titleWrites(), []);
});

test.serial('useTerminalTitle pushes, updates on state change, and pops', t => {
	const capture = captureStdout();
	try {
		const {rerender, unmount} = render(
			React.createElement(Probe, {enabled: true, state: 'idle'}),
		);
		// An unchanged title must not be written twice.
		rerender(React.createElement(Probe, {enabled: true, state: 'idle'}));
		rerender(React.createElement(Probe, {enabled: true, state: 'working'}));
		unmount();
	} finally {
		capture.finish();
	}
	t.deepEqual(capture.titleWrites(), [
		PUSH_TITLE_SEQUENCE,
		buildTerminalTitleSequence('nanocoder: my-app'),
		buildTerminalTitleSequence('nanocoder: my-app (working)'),
		POP_TITLE_SEQUENCE,
	]);
});
