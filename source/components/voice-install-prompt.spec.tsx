import test from 'ava';
import React from 'react';
import {renderWithTheme} from '../test-utils/render-with-theme';
import {VoiceInstallPrompt} from './voice-install-prompt';

const tick = () => new Promise(resolve => setTimeout(resolve, 30));

const DOWN = '\u001B[B';

function renderPrompt() {
	const calls = {install: 0, confirm: 0, decline: 0};
	const rendered = renderWithTheme(
		<VoiceInstallPrompt
			missing={['sox']}
			installDependencies={async () => {
				calls.install++;
			}}
			onConfirm={() => {
				calls.confirm++;
			}}
			onDecline={() => {
				calls.decline++;
			}}
		/>,
	);
	return {...rendered, calls};
}

test('Enter on the default option skips the install', async t => {
	const {stdin, unmount, calls} = renderPrompt();
	await tick();
	stdin.write('\r');
	await tick();
	t.deepEqual(calls, {install: 0, confirm: 0, decline: 1});
	unmount();
});

test('installing needs moving to the install option first', async t => {
	const {stdin, unmount, calls} = renderPrompt();
	await tick();
	stdin.write(DOWN);
	await tick();
	stdin.write('\r');
	await tick();
	t.deepEqual(calls, {install: 1, confirm: 1, decline: 0});
	unmount();
});
