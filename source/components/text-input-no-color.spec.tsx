import chalk from 'chalk';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import TextInput from './text-input';

const INVERSE_ON = '\u001B[7m';

const frameWithLevel = (level: 0 | 1) => {
	const previous = chalk.level;
	chalk.level = level;
	try {
		const {lastFrame, unmount} = render(
			<TextInput value="ab" onChange={() => {}} focus={true} showCursor={true} />,
		);
		const frame = lastFrame() ?? '';
		unmount();
		return frame;
	} finally {
		chalk.level = previous;
	}
};

test('caret stays visible (SGR inverse) when colour is off', t => {
	t.true(frameWithLevel(0).includes(INVERSE_ON));
});

test('caret is still drawn through chalk when colour is on', t => {
	t.true(frameWithLevel(1).includes(INVERSE_ON));
});
