import * as path from 'node:path';
import test from 'ava';
import {parseRunnerArgs} from './args';

const defaults = {cliPath: 'dist/cli.js', outPath: 'results.json'};

test('runner args expose help without requiring a CLI or model run', t => {
	t.deepEqual(parseRunnerArgs(['--help'], defaults), {help: true});
	t.deepEqual(parseRunnerArgs(['-h'], defaults), {help: true});
	t.deepEqual(parseRunnerArgs(['--', '--help'], defaults), {help: true});
});

test('runner args reject unknown options instead of silently ignoring them', t => {
	t.throws(() => parseRunnerArgs(['--modle', 'test-model'], defaults), {
		message: /unknown option.*modle/i,
	});
});

test('runner args require positive integer run counts', t => {
	for (const runs of ['0', '-1', '1.5', 'many']) {
		t.throws(() => parseRunnerArgs([`--runs=${runs}`], defaults), {
			message: /positive integer/,
		});
	}
});

test('runner args reject invalid task deadlines', t => {
	for (const timeout of ['0', '-1', '1.5', 'many', '2147484']) {
		t.throws(
			() => parseRunnerArgs([`--task-timeout-seconds=${timeout}`], defaults),
			{message: /task-timeout-seconds must be an integer/},
		);
	}
});

test('runner args parse options and resolve output paths', t => {
	const parsed = parseRunnerArgs(
		[
			'--cli', './build/cli.js',
			'--runs', '2',
			'--task-timeout-seconds', '900',
			'--model', 'test-model',
			'--provider', 'test-provider',
			'--fixture', 'smoke',
			'--out', './tmp/results.json',
		],
		defaults,
	);

	t.false(parsed.help);
	if (parsed.help) return;
	t.is(parsed.options.runs, 2);
	t.is(parsed.options.timeoutMs, 900_000);
	t.is(parsed.options.cliPath, path.resolve('./build/cli.js'));
	t.is(parsed.options.outPath, path.resolve('./tmp/results.json'));
	t.is(parsed.options.model, 'test-model');
	t.is(parsed.options.provider, 'test-provider');
	t.is(parsed.options.fixture, 'smoke');
});

test('comparison requires explicit tolerance and controlled model settings', t => {
	const args = [
		'--model', 'test:1', '--ollama-url', 'http://127.0.0.1:11434',
		'--model-digest', 'a'.repeat(64), '--ollama-version', '0.1.0',
		'--temperature', '0', '--seed', '0', '--compare', './history.json',
	];
	t.throws(() => parseRunnerArgs(args, defaults), {message: /tolerance/});
	const parsed = parseRunnerArgs([...args, '--tolerance', '0'], defaults);
	if (parsed.help) return t.fail();
	t.is(parsed.options.ollama?.temperature, 0);
	t.is(parsed.options.ollama?.seed, 0);
	t.is(parsed.options.tolerance, 0);
	t.is(parsed.options.comparePath, path.resolve('./history.json'));
	t.throws(() => parseRunnerArgs([...args, '--tolerance', '0', '--out', './history.json'], defaults), {message: /must not overwrite/});
});

test('external task requires a separate output file', t => {
	t.throws(() => parseRunnerArgs(['--terminal-bench', '.'], defaults), {message: /separate --out/});
	const parsed = parseRunnerArgs(['--terminal-bench', '.', '--out', 'external.json'], defaults);
	if (parsed.help) return t.fail();
	t.is(parsed.options.terminalBenchRoot, path.resolve('.'));
});
