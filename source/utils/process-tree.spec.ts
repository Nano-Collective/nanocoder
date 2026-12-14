import {type ChildProcess, type SpawnOptions} from 'node:child_process';
import {EventEmitter} from 'node:events';
import test from 'ava';
import {killWindowsTree} from './process-tree';

test('taskkill is spawned with a hidden console on Windows', t => {
	let command = '';
	let args: readonly string[] = [];
	let options: SpawnOptions = {};
	let unrefCalled = false;
	const child = Object.assign(new EventEmitter(), {
		unref: () => {
			unrefCalled = true;
		},
	}) as ChildProcess;
	const spawnTaskkill = ((file: string, argv: readonly string[], opts: SpawnOptions) => {
		command = file;
		args = argv;
		options = opts;
		return child;
	}) as typeof import('node:child_process').spawn;

	killWindowsTree(1234, () => t.fail('unexpected fallback'), spawnTaskkill);

	t.is(command, 'taskkill');
	t.deepEqual(args, ['/pid', '1234', '/T', '/F']);
	t.true(options.windowsHide);
	t.true(unrefCalled);
});
