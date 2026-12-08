import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';
import test from 'ava';
import {applyNoColor} from './color-env.js';

const require = createRequire(import.meta.url);
const tsxUrl = pathToFileURL(require.resolve('tsx')).href;
const chalkUrl = import.meta.resolve('chalk');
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

test('--no-color after -- is ignored', t => {
	const env: NodeJS.ProcessEnv = {FORCE_COLOR: '3'};
	applyNoColor(['run', '--', 'please use --no-color'], env);
	t.is(env.FORCE_COLOR, '3');
});

test('--no-color before -- still applies', t => {
	const env: NodeJS.ProcessEnv = {FORCE_COLOR: '3'};
	applyNoColor(['--no-color', 'run', '--', 'hello'], env);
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

// Drives the real `loadProjectEnv` path (a `.env` in the launch directory) and
// then loads chalk the way the app does, reporting the colour level it gets.
// `config show` is not used: only the startup order matters, so the child
// imports cli.tsx pieces directly.
function chalkLevelAfterStartup(
	dotenv: string | undefined,
	env: Record<string, string>,
): string {
	const dir = mkdtempSync(join(tmpdir(), 'nc-color-'));
	try {
		if (dotenv !== undefined) writeFileSync(join(dir, '.env'), dotenv);
		const base: NodeJS.ProcessEnv = {...process.env, ...env};
		for (const key of ['NO_COLOR', 'FORCE_COLOR']) {
			if (!(key in env)) delete base[key];
		}
		const script = `
			const {bootstrapProjectDotenv} = await import(${JSON.stringify(
				fileURLToPath(new URL('./config/project-dotenv.ts', import.meta.url)),
			)});
			const {applyNoColor} = await import(${JSON.stringify(
				fileURLToPath(new URL('./color-env.ts', import.meta.url)),
			)});
			bootstrapProjectDotenv();
			applyNoColor([], process.env);
			const chalk = (await import(${JSON.stringify(chalkUrl)})).default;
			process.stdout.write('LEVEL=' + chalk.level + ' ' + JSON.stringify(chalk.red('x')));
		`;
		const result = spawnSync(
			process.execPath,
			[`--import=${tsxUrl}`, '--input-type=module', '-e', script],
			{encoding: 'utf8', timeout: 30_000, cwd: dir, env: base},
		);
		return `${result.stdout}${result.stderr}`;
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
}

test('chalk: NO_COLOR from a project .env disables colour output', t => {
	const out = chalkLevelAfterStartup('NO_COLOR=1\n', {});
	t.true(out.includes('LEVEL=0 "x"'), out);
});

test('chalk: NO_COLOR from the shell disables colour output', t => {
	const out = chalkLevelAfterStartup(undefined, {NO_COLOR: '1'});
	t.true(out.includes('LEVEL=0 "x"'), out);
});

test('chalk: control, FORCE_COLOR=1 without NO_COLOR emits colour', t => {
	const out = chalkLevelAfterStartup(undefined, {FORCE_COLOR: '1'});
	t.true(out.includes('LEVEL=1'), out);
	t.true(out.includes('\\u001b[31m'), out);
});
