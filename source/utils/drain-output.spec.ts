import {spawn} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'ava';

const helper = pathToFileURL(path.resolve('source/utils/drain-output.ts')).href;
const SIZE = 300_000;

/** A child that prints 300 KB and exits through the helper. */
function printer(body: string) {
	return spawn(
		process.execPath,
		['--import', 'tsx', '--input-type=module', '-e', body],
		{stdio: ['ignore', 'pipe', 'pipe']},
	);
}

const exitCodeOf = (child: ReturnType<typeof printer>) =>
	new Promise<number | null>(resolve => child.on('exit', resolve));

test.serial('exitAfterOutput delivers everything to a slow reader', async t => {
	const child = printer(
		`import {exitAfterOutput} from ${JSON.stringify(helper)};
		process.stdout.write('x'.repeat(${SIZE}));
		await exitAfterOutput(3);`,
	);
	const exitCode = exitCodeOf(child);
	// Nothing is read until the listener below is attached.
	await new Promise(resolve => setTimeout(resolve, 1500));
	let received = 0;
	child.stdout.on('data', chunk => (received += chunk.length));
	const ended = new Promise(resolve => child.stdout.on('end', resolve));
	t.is(await exitCode, 3);
	await ended;
	t.is(received, SIZE);
});

test.serial('exitAfterOutput exits quietly when the reader has gone', async t => {
	const child = printer(
		`import {exitAfterOutput} from ${JSON.stringify(helper)};
		process.stdout.write('x'.repeat(${SIZE}));
		await exitAfterOutput(0);`,
	);
	let stderr = '';
	child.stderr.on('data', chunk => (stderr += chunk));
	child.stdout.destroy();
	t.is(await exitCodeOf(child), 0);
	t.is(stderr, '');
});

test.serial('drainOutput gives up on a reader that never reads', async t => {
	if (process.platform !== 'darwin') {
		t.pass('needs asynchronous pipe writes with a small kernel buffer');
		return;
	}
	const child = printer(
		`import {drainOutput} from ${JSON.stringify(helper)};
		process.stdout.write('x'.repeat(${SIZE}));
		process.exit((await drainOutput(300)) ? 0 : 9);`,
	);
	const code = await exitCodeOf(child);
	child.stdout.destroy();
	t.is(code, 9);
});
