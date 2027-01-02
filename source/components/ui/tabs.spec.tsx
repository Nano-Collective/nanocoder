import test from 'ava';
import stripAnsi from 'strip-ansi';
import React, {useState} from 'react';
import stripAnsi from 'strip-ansi';
import {renderWithTheme} from '@/test-utils/render-with-theme';
import {Tabs} from './tabs';

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test('Tabs moves with Tab and the arrows, wraps, and leaves Shift+Tab alone', async t => {
	const seen: string[] = [];
	function Host() {
		const [active, setActive] = useState<'a' | 'b' | 'c'>('a');
		return (
			<Tabs
				tabs={[
					{name: 'a', label: 'First'},
					{name: 'b', label: 'Second'},
					{name: 'c', label: 'Third'},
				]}
				active={active}
				onChange={name => {
					seen.push(name);
					setActive(name);
				}}
			/>
		);
	}
	const {stdin, lastFrame, unmount} = renderWithTheme(<Host />);
	t.regex(stripAnsi(lastFrame()!), /1\. First \| 2\. Second \| 3\. Third/);
	for (const key of ['\t', '\u001B[C', '\t', '\u001B[D', '\u001B[Z', '\u001B[B']) {
		await settle();
		stdin.write(key);
	}
	await settle();
	t.deepEqual(seen, ['b', 'c', 'a', 'c']);
	unmount();
});
