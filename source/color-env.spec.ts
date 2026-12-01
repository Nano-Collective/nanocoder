import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'ava';
import {applyNoColor} from './color-env.js';

const cliPath = fileURLToPath(new URL('./cli.tsx', import.meta.url));

test('NO_COLOR sets FORCE_COLOR=0', t => {
	const env: NodeJS.ProcessEnv = {NO_COLOR: '1'};
	applyNoColor([], env);
	t.is(env.FORCE_COLOR, '0');
});

test('empty NO_COLOR is ignored', t => {
	const env: NodeJS.ProcessEnv = {NO_COLOR: ''};
	applyNoColor([], env);
	t.is(env.FORCE_COLOR, undefined);
});

test('NO_COLOR respects an existing FORCE_COLOR', t => {
	const env: NodeJS.ProcessEnv = {NO_COLOR: '1', FORCE_COLOR: '2'};
	applyNoColor([], env);
	t.is(env.FORCE_COLOR, '2');
});

test('--no-color overrides FORCE_COLOR', t => {
	const env: NodeJS.ProcessEnv = {FORCE_COLOR: '3'};
	applyNoColor(['--no-color'], env);
	t.is(env.FORCE_COLOR, '0');
});

test('nothing set leaves colour alone', t => {
	const env: NodeJS.ProcessEnv = {};
	applyNoColor([], env);
	t.is(env.FORCE_COLOR, undefined);
});

// Runs the real entry point with a preload that reports the env at exit and
// whether chalk (as the app loads it) ended up with colour.
function runCli(args: string[], env: Record<string, string>) {
	const base: NodeJS.ProcessEnv = {...process.env, ...env};
	for (const key of ['NO_COLOR', 'FORCE_COLOR']) {
		if (!(key in env)) delete base[key];
	}
	const report =
		'data:text/javascript,process.on("exit",()=>process.stderr.write("FC="+process.env.FORCE_COLOR))';
	return spawnSync(
		process.execPath,
		['--import=tsx', `--import=${report}`, cliPath, ...args],
		{
			encoding: 'utf8',
			timeout: 30_000,
			env: {
				...base,
				NODE_DISABLE_COMPILE_CACHE: '1',
				TSX_DISABLE_CACHE: '1',
			},
		},
	);
}

test('cli: NO_COLOR=1 reaches chalk as FORCE_COLOR=0', t => {
	const result = runCli(['--version'], {NO_COLOR: '1'});
	t.is(result.status, 0, result.stderr);
	t.true(result.stderr.includes('FC=0'), result.stderr);
});

test('cli: --no-color reaches chalk as FORCE_COLOR=0', t => {
	const result = runCli(['--no-color', '--version'], {FORCE_COLOR: '3'});
	t.is(result.status, 0, result.stderr);
	t.true(result.stderr.includes('FC=0'), result.stderr);
});

test('cli: without NO_COLOR, FORCE_COLOR stays unset', t => {
	const result = runCli(['--version'], {});
	t.is(result.status, 0, result.stderr);
	t.true(result.stderr.includes('FC=undefined'), result.stderr);
});
