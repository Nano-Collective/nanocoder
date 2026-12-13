import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'ava';
import {
	type Assertion,
	checkAssertions,
	type Fixture,
	hashTree,
	iqr,
	type JsonReport,
	loadFixtures,
	median,
	parseJsonReport,
	quantile,
	runOnce,
	summarize,
	type TaskRun,
} from './harness';

console.log('\nbenchmarks/agent/harness.spec.ts');

const fixturesDir = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	'fixtures',
);

let tempRoot: string;

test.beforeEach(async () => {
	tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-eval-spec-'));
});

test.afterEach.always(async () => {
	if (tempRoot) await fs.rm(tempRoot, {recursive: true, force: true});
});

const report = (overrides: Partial<JsonReport> = {}): JsonReport => ({
	kind: 'success',
	exitCode: 0,
	finalText: '',
	steps: 1,
	...overrides,
});

// ============================================================================
// Statistics
// ============================================================================

test('median of an odd and an even sample', t => {
	t.is(median([5, 1, 3]), 3);
	t.is(median([1, 2, 3, 4]), 2.5);
});

test('iqr spans the middle half and is zero for identical runs', t => {
	t.is(iqr([1, 2, 3, 4, 5]), 2);
	t.is(iqr([7, 7, 7, 7, 7]), 0);
});

test('quantile interpolates and reports NaN for no runs', t => {
	t.is(quantile([10, 20], 0.5), 15);
	t.true(Number.isNaN(quantile([], 0.5)));
	t.true(Number.isNaN(iqr([])));
});

// ============================================================================
// Report parsing
// ============================================================================

test('parseJsonReport reads the report a --json run emits', t => {
	const parsed = parseJsonReport(
		JSON.stringify({
			kind: 'success',
			exitCode: 0,
			finalText: 'done',
			steps: 4,
			toolCalls: [],
			usage: {inputTokens: 100, outputTokens: 20, totalTokens: 120},
		}),
	);

	t.is(parsed.steps, 4);
	t.is(parsed.finalText, 'done');
	t.is(parsed.usage?.totalTokens, 120);
});

test('parseJsonReport recovers a report printed alongside a warning', t => {
	const parsed = parseJsonReport(
		`warning: slow provider\n{"kind":"success","exitCode":0,"steps":2}\n`,
	);
	t.is(parsed.steps, 2);
});

test('parseJsonReport rejects a report with no steps field', t => {
	// A CLI predating the steps field must be reported as unmeasurable rather
	// than silently counted as zero steps.
	const error = t.throws(() =>
		parseJsonReport('{"kind":"success","exitCode":0}'),
	);
	t.regex(String(error?.message), /no numeric steps field/);
});

test('parseJsonReport rejects output holding no report at all', t => {
	t.throws(() => parseJsonReport('command not found'), {
		message: /no JSON report found/,
	});
});

// ============================================================================
// Fixtures
// ============================================================================

test('loadFixtures reads every vendored task with its assertions', async t => {
	const fixtures = await loadFixtures(fixturesDir);

	// A lower bound, not an exact count: the README invites contributors to
	// add fixtures, and this must not force a test edit every time one lands.
	t.true(fixtures.length >= 6, 'at least the six fixtures vendored today');
	for (const fixture of fixtures) {
		t.truthy(fixture.prompt, `${fixture.name} has a prompt`);
		t.true(
			fixture.assertions.length > 0,
			`${fixture.name} has at least one assertion`,
		);
		t.not(fixture.category, 'uncategorized', `${fixture.name} is categorised`);
	}

	const categories = new Set(fixtures.map(fixture => fixture.category));
	// The suite has to span more than one kind of work to be worth a baseline.
	t.true(categories.size >= 3);
});

test('loadFixtures returns fixtures in alphabetical order', async t => {
	const dir = path.join(tempRoot, 'ordered-fixtures');
	for (const name of ['zebra', 'alpha', 'middle']) {
		const fixtureDir = path.join(dir, name);
		await fs.mkdir(fixtureDir, {recursive: true});
		await fs.writeFile(
			path.join(fixtureDir, 'task.json'),
			JSON.stringify({prompt: name, assertions: []}),
		);
	}

	t.deepEqual(
		(await loadFixtures(dir)).map(item => item.name),
		['alpha', 'middle', 'zebra'],
	);
});

test('hashTree changes when a fixture file changes', async t => {
	await fs.writeFile(path.join(tempRoot, 'a.txt'), 'one');
	const before = await hashTree(tempRoot);

	await fs.writeFile(path.join(tempRoot, 'a.txt'), 'two');
	const after = await hashTree(tempRoot);

	t.not(before, after);
	t.is(before.length, 12);
});

// ============================================================================
// Assertions
// ============================================================================

const unchanged = {before: 'same', after: 'same'};

async function check(
	workspace: string,
	assertions: Assertion[],
	overrides: Partial<JsonReport> = {},
	tree = unchanged,
): Promise<string | null> {
	return checkAssertions(workspace, assertions, report(overrides), tree);
}

test('file-contains passes on a match and reports a miss', async t => {
	await fs.writeFile(path.join(tempRoot, 'config.js'), 'TIMEOUT = 5000');

	t.is(
		await check(tempRoot, [
			{kind: 'file-contains', path: 'config.js', text: '5000'},
		]),
		null,
	);
	t.regex(
		String(
			await check(tempRoot, [
				{kind: 'file-contains', path: 'config.js', text: '9000'},
			]),
		),
		/does not contain/,
	);
});

test('file-content-equals allows surrounding whitespace and rejects extra content', async t => {
	const filename = 'hello.txt';
	const assertions: Assertion[] = [
		{kind: 'file-content-equals', path: filename, text: 'Hello, world!'},
	];
	await fs.writeFile(path.join(tempRoot, filename), '\t Hello, world!\r\n');
	t.is(await check(tempRoot, assertions), null);

	await fs.writeFile(path.join(tempRoot, filename), 'Hello, world!\nextra');
	t.is(await check(tempRoot, assertions), 'unexpected contents in hello.txt');
});

test('file-not-contains catches leftover content', async t => {
	await fs.writeFile(path.join(tempRoot, 'config.js'), 'TIMEOUT = 3000');

	t.regex(
		String(
			await check(tempRoot, [
				{kind: 'file-not-contains', path: 'config.js', text: '3000'},
			]),
		),
		/still contains/,
	);
});

test('a missing file fails rather than throwing', async t => {
	t.regex(
		String(
			await check(tempRoot, [
				{kind: 'file-contains', path: 'nope.js', text: 'x'},
			]),
		),
		/is missing/,
	);
});

test('final-text-matches is case-insensitive', async t => {
	t.is(
		await check(
			tempRoot,
			[{kind: 'final-text-matches', pattern: 'src/billing/quota\\.js'}],
			{finalText: 'It lives in SRC/BILLING/QUOTA.JS'},
		),
		null,
	);
	t.regex(
		String(
			await check(tempRoot, [
				{kind: 'final-text-matches', pattern: 'quota'},
			]),
		),
		/does not match/,
	);
});

test('final-text-not-matches catches a distractor name the model should have left out', async t => {
	t.is(
		await check(
			tempRoot,
			[{kind: 'final-text-not-matches', pattern: 'formatAddress'}],
			{finalText: 'sendEmail, sendWebhook, sendSlackMessage'},
		),
		null,
	);
	t.regex(
		String(
			await check(
				tempRoot,
				[{kind: 'final-text-not-matches', pattern: 'formatAddress'}],
				{finalText: 'sendEmail, formatAddress'},
			),
		),
		/unexpectedly matches/,
	);
});

test('structured-answer compares exact selections without scoring notes', async t => {
	const names = ['sendEmail', 'sendWebhook', 'sendSlackMessage'];
	const nameAssertions: Assertion[] = [{kind: 'structured-answer', fields: {names}}];
	t.is(await check(tempRoot, nameAssertions, {
		structured: {names: [...names].reverse(), notes: 'formatAddress is a helper only'},
	}), null);

	for (const selected of [
		[...names, 'formatAddress'],
		[...names, 'sendEmail'],
		['sendEmail', 'sendSlackMessage'],
	]) {
		t.is(await check(tempRoot, nameAssertions, {structured: {names: selected}}), 'incorrect structured answer field: names');
	}

	const routeAssertions: Assertion[] = [{
		kind: 'structured-answer',
		fields: {routingCode: 'RTE-6K2', timeoutMs: 2750},
	}];
	t.is(await check(tempRoot, routeAssertions, {
		structured: {routingCode: 'RTE-6K2', timeoutMs: 2750, notes: 'RTE-OLD is retired'},
	}), null);
	t.is(await check(tempRoot, routeAssertions, {
		structured: {routingCode: 'RTE-OLD', timeoutMs: 2750, notes: 'RTE-6K2 is an option'},
	}), 'incorrect structured answer field: routingCode');
	t.is(await check(tempRoot, routeAssertions, {
		structured: {routingCode: 'RTE-6K2', timeoutMs: '2750'},
	}), 'incorrect structured answer field: timeoutMs');
});

test('files-unchanged fails when a read-only task wrote something', async t => {
	t.is(await check(tempRoot, [{kind: 'files-unchanged'}]), null);
	t.regex(
		String(
			await check(tempRoot, [{kind: 'files-unchanged'}], {}, {
				before: 'aaa',
				after: 'bbb',
			}),
		),
		/files changed/,
	);
});

test('unknown assertion kinds fail instead of silently passing', async t => {
	t.regex(
		String(await check(tempRoot, [{kind: 'file-contians'} as unknown as Assertion])),
		/unknown assertion kind/,
	);
});

test('command passes on exit 0 and fails otherwise', async t => {
	await fs.writeFile(
		path.join(tempRoot, 'ok.js'),
		'process.stdout.write("fine")',
	);
	await fs.writeFile(path.join(tempRoot, 'bad.js'), 'process.exit(3)');

	t.is(
		await check(tempRoot, [
			{kind: 'command', command: 'node', args: ['ok.js']},
		]),
		null,
	);
	t.regex(
		String(
			await check(tempRoot, [
				{kind: 'command', command: 'node', args: ['bad.js']},
			]),
		),
		/failed:/,
	);
});

// ============================================================================
// runOnce, driven by a stub CLI instead of a model
// ============================================================================

function restoreEnv(previous: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

/** Write a stand-in for `dist/cli.js` that behaves however the test needs. */
async function stubCli(body: string): Promise<string> {
	const cliPath = path.join(tempRoot, 'stub-cli.js');
	await fs.writeFile(cliPath, body);
	return cliPath;
}

async function fixture(
	assertions: Assertion[],
	files: Record<string, string> = {'src/config.js': 'TIMEOUT = 3000\n'},
): Promise<Fixture> {
	const dir = path.join(tempRoot, 'fixture');
	for (const [relative, content] of Object.entries(files)) {
		const target = path.join(dir, relative);
		await fs.mkdir(path.dirname(target), {recursive: true});
		await fs.writeFile(target, content);
	}
	return {
		name: 'stub-task',
		dir,
		category: 'single-file-edit',
		prompt: 'set the timeout to 5000',
		assertions,
	};
}

test('controlled runs give the CLI a temporary home directory', async t => {
	const cliPath = await stubCli(`
		import {realpathSync} from 'node:fs';
		import {homedir} from 'node:os';
		if (realpathSync(homedir()) !== realpathSync(process.env.NANOCODER_DATA_DIR)) process.exit(1);
		console.log(JSON.stringify({kind: 'success', exitCode: 0, finalText: 'ready', steps: 1}));
	`);
	const run = await runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		isolatedProvider: {
			name: 'ollama',
			models: ['test:1'],
			baseUrl: 'http://127.0.0.1:11434/v1',
			extraBody: {temperature: 0, seed: 42},
		},
		workspaceRoot: tempRoot,
	});
	t.true(run.pass, run.failure);
});

test('runOnce passes and records the reported steps and tokens', async t => {
	const cliPath = await stubCli(`
		import {writeFileSync} from 'node:fs';
		writeFileSync('src/config.js', 'TIMEOUT = 5000\\n');
		process.stdout.write(JSON.stringify({
			kind: 'success', exitCode: 0, finalText: 'done', steps: 7,
			usage: {inputTokens: 900, outputTokens: 100, totalTokens: 1000},
		}));
	`);

	const run = await runOnce({
		cliPath,
		fixture: await fixture([
			{kind: 'file-contains', path: 'src/config.js', text: '5000'},
		]),
		workspaceRoot: tempRoot,
	});

	t.true(run.pass);
	t.is(run.failure, undefined);
	t.is(run.steps, 7);
	t.is(run.totalTokens, 1000);
	t.is(run.costUsd, null, 'no pricing lookup means no cost, not zero cost');
	t.true(run.durationMs >= 0);
});

test.serial('runOnce isolates user config and data, carrying over only providers', async t => {
	const sourceConfigDir = path.join(tempRoot, 'user-config');
	await fs.mkdir(sourceConfigDir, {recursive: true});
	const sourceDataDir = path.join(tempRoot, 'user-data');
	const userMemoryPath = path.join(sourceDataDir, 'memory', 'private.json');
	await fs.mkdir(path.dirname(userMemoryPath), {recursive: true});
	const userMemoryContents = '{"memory":"keep this private"}';
	await fs.writeFile(userMemoryPath, userMemoryContents);
	const providers = [
		{
			name: 'Ollama',
			models: ['qwen2.5:1.5b'],
			baseUrl: 'http://localhost:11434/v1',
			apiKey: '${OLLAMA_API_KEY}',
		},
		{
			name: 'PrivateProvider',
			models: ['private-model'],
			apiKey: 'private-key',
		},
	];
	const environmentProviders = [
		{
			name: 'Ollama',
			models: ['env-model'],
			baseUrl: 'http://localhost:11435/v1',
			apiKey: '${OLLAMA_ENV_API_KEY}',
		},
		{name: 'EnvironmentProvider', models: ['private-env-model']},
	];
	const fileEnvironmentProviders = [
		{
			name: 'Ollama',
			models: ['file-env-model'],
			baseUrl: 'http://localhost:11436/v1',
			apiKey: '${OLLAMA_FILE_API_KEY}',
		},
		{name: 'PrivateFileProvider', models: ['private-file-model']},
	];
	const userConfig = {
		nanocoder: {
			providers,
			hooks: {'session-start': [{command: 'touch private-hook-marker'}]},
			systemPrompt: {content: 'private user prompt'},
			formatters: [{command: 'private formatter', match: ['**/*']}],
			mcpServers: [{name: 'private-server', command: 'private-mcp'}],
		},
	};
	const userConfigContents = JSON.stringify(userConfig, null, 2);
	const agentsConfigPath = path.join(sourceConfigDir, 'agents.config.json');
	const preferencesPath = path.join(
		sourceConfigDir,
		'nanocoder-preferences.json',
	);
	const providersFilePath = path.join(sourceConfigDir, 'private-providers.json');
	const preferencesContents = JSON.stringify({
		lastProvider: 'PrivateProvider',
		lastModel: 'private-model',
	});
	await fs.writeFile(
		agentsConfigPath,
		userConfigContents,
	);
	await fs.writeFile(preferencesPath, preferencesContents);
	await fs.writeFile(
		providersFilePath,
		JSON.stringify(fileEnvironmentProviders),
	);

	const capturePath = path.join(tempRoot, 'captured-run-config.json');
	const fileCapturePath = path.join(
		tempRoot,
		'captured-run-config-from-file.json',
	);
	const unmatchedCapturePath = path.join(
		tempRoot,
		'captured-run-config-unmatched-provider.json',
	);
	const previousEnvironment: Record<string, string | undefined> = {
		NANOCODER_CONFIG_DIR: process.env.NANOCODER_CONFIG_DIR,
		NANOCODER_DATA_DIR: process.env.NANOCODER_DATA_DIR,
		NANOCODER_PROVIDERS: process.env.NANOCODER_PROVIDERS,
		NANOCODER_PROVIDERS_FILE: process.env.NANOCODER_PROVIDERS_FILE,
		NANOCODER_MCPSERVERS: process.env.NANOCODER_MCPSERVERS,
		NANOCODER_MCPSERVERS_FILE: process.env.NANOCODER_MCPSERVERS_FILE,
		AGENT_EVAL_CAPTURE_PATH: process.env.AGENT_EVAL_CAPTURE_PATH,
	};
	try {
		process.env.NANOCODER_CONFIG_DIR = sourceConfigDir;
		process.env.NANOCODER_DATA_DIR = sourceDataDir;
		process.env.NANOCODER_PROVIDERS = JSON.stringify(environmentProviders);
		process.env.NANOCODER_PROVIDERS_FILE = providersFilePath;
		process.env.NANOCODER_MCPSERVERS = '[{"name":"private-env-server"}]';
		process.env.NANOCODER_MCPSERVERS_FILE = path.join(
			sourceConfigDir,
			'private-mcp.json',
		);
		process.env.AGENT_EVAL_CAPTURE_PATH = capturePath;

		const cliPath = await stubCli(`
			import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
			import {join} from 'node:path';
			const configDir = process.env.NANOCODER_CONFIG_DIR;
			const dataDir = process.env.NANOCODER_DATA_DIR;
			const configPath = join(configDir, 'agents.config.json');
			const preferencesPath = join(configDir, 'nanocoder-preferences.json');
			mkdirSync(join(dataDir, 'sessions'), {recursive: true});
			writeFileSync(join(dataDir, 'sessions', 'benchmark.json'), 'temporary session');
			const capture = {
				configDir,
				dataDir,
				config: JSON.parse(readFileSync(configPath, 'utf8')),
				preferencesExisted: existsSync(preferencesPath),
				providersEnv: process.env.NANOCODER_PROVIDERS ?? null,
				providersFile: process.env.NANOCODER_PROVIDERS_FILE ?? null,
				mcpServers: process.env.NANOCODER_MCPSERVERS ?? null,
				mcpServersFile: process.env.NANOCODER_MCPSERVERS_FILE ?? null,
			};
			writeFileSync(process.env.AGENT_EVAL_CAPTURE_PATH, JSON.stringify(capture));
			writeFileSync(preferencesPath, JSON.stringify({lastProvider: 'Ollama', lastModel: 'changed'}));
			process.stdout.write(JSON.stringify({kind: 'success', exitCode: 0, finalText: 'done', steps: 1}));
		`);
		await fs.writeFile(agentsConfigPath, '{ malformed json');
		const malformedConfigRun = await runOnce({
			cliPath,
			fixture: await fixture([{kind: 'files-unchanged'}]),
			provider: 'ollama',
			workspaceRoot: tempRoot,
		});
		t.false(malformedConfigRun.pass);
		t.regex(malformedConfigRun.failure ?? '', /agents\.config\.json/);
		await t.throwsAsync(() => fs.stat(capturePath), {code: 'ENOENT'});
		await fs.writeFile(agentsConfigPath, userConfigContents);

		const run = await runOnce({
			cliPath,
			fixture: await fixture([{kind: 'files-unchanged'}]),
			provider: 'ollama',
			workspaceRoot: tempRoot,
		});

		t.true(run.pass);
		const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
			configDir: string;
			dataDir: string;
			config: unknown;
			preferencesExisted: boolean;
			providersEnv: string | null;
			providersFile: string | null;
			mcpServers: string | null;
			mcpServersFile: string | null;
		};
		t.not(captured.configDir, sourceConfigDir);
		t.not(captured.dataDir, sourceDataDir);
		t.deepEqual(captured.config, {
			nanocoder: {providers: [environmentProviders[0]]},
		});
		t.false(captured.preferencesExisted);
		t.is(captured.providersEnv, null);
		t.is(captured.providersFile, null);
		t.is(captured.mcpServers, null);
		t.is(captured.mcpServersFile, null);
		t.is(
			await fs.readFile(path.join(sourceConfigDir, 'agents.config.json'), 'utf8'),
			userConfigContents,
		);
		t.is(await fs.readFile(preferencesPath, 'utf8'), preferencesContents);
		await t.throwsAsync(() => fs.stat(captured.configDir), {code: 'ENOENT'});
		await t.throwsAsync(() => fs.stat(captured.dataDir), {code: 'ENOENT'});
		t.is(await fs.readFile(userMemoryPath, 'utf8'), userMemoryContents);

		delete process.env.NANOCODER_PROVIDERS;
		process.env.AGENT_EVAL_CAPTURE_PATH = fileCapturePath;
		const fileRun = await runOnce({
			cliPath,
			fixture: await fixture([{kind: 'files-unchanged'}]),
			provider: 'ollama',
			workspaceRoot: tempRoot,
		});
		t.true(fileRun.pass);
		const capturedFromFile = JSON.parse(
			await fs.readFile(fileCapturePath, 'utf8'),
		) as typeof captured;
		t.not(capturedFromFile.dataDir, sourceDataDir);
		t.deepEqual(capturedFromFile.config, {
			nanocoder: {providers: [fileEnvironmentProviders[0]]},
		});
		t.is(capturedFromFile.providersEnv, null);
		t.is(capturedFromFile.providersFile, null);
		t.is(capturedFromFile.mcpServers, null);
		t.is(capturedFromFile.mcpServersFile, null);
		await t.throwsAsync(() => fs.stat(capturedFromFile.configDir), {
			code: 'ENOENT',
		});
		await t.throwsAsync(() => fs.stat(capturedFromFile.dataDir), {
			code: 'ENOENT',
		});

		process.env.AGENT_EVAL_CAPTURE_PATH = unmatchedCapturePath;
		const missingProviderRun = await runOnce({
			cliPath,
			fixture: await fixture([{kind: 'files-unchanged'}]),
			provider: 'missing-provider',
			workspaceRoot: tempRoot,
		});
		t.false(missingProviderRun.pass);
		t.regex(missingProviderRun.failure ?? '', /Requested provider "missing-provider"/);
		await t.throwsAsync(() => fs.stat(unmatchedCapturePath), {
			code: 'ENOENT',
		});
	} finally {
		restoreEnv(previousEnvironment);
	}
});


test('runOnce resumes the saved session and sums both turns', async t => {
	const cliPath = await stubCli(`
		import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
		import {join} from 'node:path';
		const sessionId = '11111111-1111-4111-8111-111111111111';
		const marker = join(process.env.NANOCODER_DATA_DIR, 'session');
		if (process.argv.includes('--save-session')) {
			mkdirSync('.nanocoder/plans', {recursive: true});
			writeFileSync('.nanocoder/plans/index.json', '{}');
			writeFileSync(marker, 'context');
		} else {
			const resume = process.argv.indexOf('--resume');
			if (resume < 0 || process.argv[resume + 1] !== sessionId) process.exit(3);
			writeFileSync('answer.txt', readFileSync(marker, 'utf8'));
		}
		console.log(JSON.stringify({
			kind: 'success', exitCode: 0, finalText: 'done', sessionId, steps: 2,
			usage: {totalTokens: 10},
		}));
	`);
	const task = await fixture([{kind: 'file-contains', path: 'answer.txt', text: 'context'}]);
	const run = await runOnce({
		cliPath,
		fixture: {...task, followUps: ['recall the context'], expectedChanges: ['answer.txt']},
		workspaceRoot: tempRoot,
	});
	t.true(run.pass, run.failure);
	t.is(run.steps, 4);
	t.is(run.totalTokens, 20);
});

test('runOnce rejects a first-turn write in a multi-turn fixture', async t => {
	const cliPath = await stubCli(`
		import {writeFileSync} from 'node:fs';
		writeFileSync('answer.txt', 'context');
		console.log(JSON.stringify({
			kind: 'success', exitCode: 0, finalText: '', steps: 1,
			sessionId: '11111111-1111-4111-8111-111111111111',
		}));
	`);
	const task = await fixture([{kind: 'file-contains', path: 'answer.txt', text: 'context'}]);
	const run = await runOnce({
		cliPath,
		fixture: {...task, followUps: ['recall the context'], expectedChanges: ['answer.txt']},
		workspaceRoot: tempRoot,
	});
	t.false(run.pass);
	t.false(run.incomplete);
	t.regex(run.failure ?? '', /before the first follow-up turn: answer\.txt/);
});

test('runOnce fails the run when an assertion does not hold', async t => {
	const cliPath = await stubCli(`
		process.stdout.write(JSON.stringify({
			kind: 'success', exitCode: 0, finalText: 'all done', steps: 3,
		}));
	`);

	const run = await runOnce({
		cliPath,
		fixture: await fixture([
			{kind: 'file-contains', path: 'src/config.js', text: '5000'},
		]),
		workspaceRoot: tempRoot,
	});

	t.false(run.pass);
	t.regex(String(run.failure), /does not contain/);
	// The run still measured: a wrong answer costs steps too.
	t.is(run.steps, 3);
});

test('runOnce still measures a run that exits non-zero with a report', async t => {
	const cliPath = await stubCli(`
		process.stdout.write(JSON.stringify({
			kind: 'error', exitCode: 1, finalText: '', steps: 2,
			message: 'model exploded',
		}));
		process.exit(1);
	`);

	const run = await runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		workspaceRoot: tempRoot,
	});

	t.is(run.steps, 2);
	t.false(run.pass, 'an error cannot pass merely by leaving the tree untouched');
	t.true(run.incomplete);
	t.regex(run.failure ?? '', /CLI run failed/);
});

test('a repeated-tool-call guard is a measured model failure', async t => {
	const cliPath = await stubCli(`
		console.log(JSON.stringify({
			kind: 'error', exitCode: 1, finalText: '', steps: 4,
			message: 'Model repeated the same tool call 3 times in a row without making progress — stopping to avoid a loop (nanocoder.retries.maxRepeatedToolCalls = 3).',
		}));
		process.exitCode = 1;
	`);
	const run = await runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		workspaceRoot: tempRoot,
	});
	t.false(run.pass);
	t.false(run.incomplete);
	t.is(run.steps, 4);
	t.regex(run.failure ?? '', /repeated the same tool call/);
});

test('an empty-model-output guard is a measured model failure', async t => {
	const cliPath = await stubCli(`
		console.log(JSON.stringify({
			kind: 'error', exitCode: 1, finalText: '', steps: 4,
			message: 'Model produced no output after 3 attempts — stopping (nanocoder.retries.maxEmptyTurns = 2).',
		}));
		process.exitCode = 1;
	`);
	const run = await runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		workspaceRoot: tempRoot,
	});
	t.false(run.pass);
	t.false(run.incomplete);
	t.is(run.steps, 4);
	t.regex(run.failure ?? '', /Model produced no output/);
});

test('runOnce closes the CLI stdin so a run that reads the pipe can finish', async t => {
	// `nanocoder run` reads piped stdin to EOF before it starts, so a harness
	// that leaves the pipe open would sit here until the run timeout.
	const cliPath = await stubCli(`
		let seen = false;
		process.stdin.on('data', () => {});
		process.stdin.on('end', () => {
			seen = true;
			process.stdout.write(JSON.stringify({kind: 'success', exitCode: 0, finalText: 'done', steps: 1}));
		});
		setTimeout(() => { if (!seen) process.exit(9); }, 20_000).unref();
	`);

	const run = await runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		workspaceRoot: tempRoot,
		timeoutMs: 5000,
	});

	t.true(run.pass, run.failure);
	t.true(run.durationMs < 4000, `waited ${run.durationMs} ms for stdin`);
});

test('runOnce reports a harness failure when the CLI prints nothing', async t => {
	const cliPath = await stubCli('process.exit(9);');

	const run = await runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		workspaceRoot: tempRoot,
	});

	t.false(run.pass);
	t.truthy(run.failure);
	t.is(run.steps, 0);
});

test('runOnce aborts the CLI and removes its throwaway workspace', async t => {
	const startedPath = path.join(tempRoot, 'stub-started');
	const cliPath = await stubCli(`
		import {writeFileSync} from 'node:fs';
		writeFileSync(${JSON.stringify(startedPath)}, 'started');
		setInterval(() => {}, 1000);
	`);
	const workspaceRoot = path.join(tempRoot, 'workspaces');
	await fs.mkdir(workspaceRoot);
	const controller = new AbortController();
	const running = runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		workspaceRoot,
		signal: controller.signal,
	});

	let started = false;
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			await fs.access(startedPath);
			started = true;
			break;
		} catch {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
	}
	t.true(started, 'stub CLI starts before it is aborted');
	controller.abort();
	const error = await t.throwsAsync(running);
	t.is(error?.name, 'AbortError');
	t.deepEqual(await fs.readdir(workspaceRoot), []);
});

for (const [kind, exitCode, processExit] of [
	['tool-approval-required', 2, 2],
	['success', 0, 9],
] as const) {
	test(`runOnce rejects ${kind} with process exit ${processExit} even when assertions pass`, async t => {
		const cliPath = await stubCli(`
			process.stdout.write(JSON.stringify({kind: '${kind}', exitCode: ${exitCode}, steps: 4}));
			process.exit(${processExit});
		`);
		const run = await runOnce({
			cliPath,
			fixture: await fixture([{kind: 'files-unchanged'}]),
			workspaceRoot: tempRoot,
		});
		t.false(run.pass);
		t.is(run.steps, 4);
		t.regex(run.failure ?? '', /CLI run failed/);
	});
}

test('runOnce leaves the vendored fixture untouched', async t => {
	const cliPath = await stubCli(`
		import {writeFileSync} from 'node:fs';
		writeFileSync('src/config.js', 'TIMEOUT = 5000\\n');
		process.stdout.write(JSON.stringify({kind:'success',exitCode:0,steps:1}));
	`);
	const task = await fixture([
		{kind: 'file-contains', path: 'src/config.js', text: '5000'},
	]);
	const before = await hashTree(task.dir);

	await runOnce({cliPath, fixture: task, workspaceRoot: tempRoot});

	t.is(await hashTree(task.dir), before);
});

test('runOnce prices the run when a pricing lookup is supplied', async t => {
	const cliPath = await stubCli(`
		process.stdout.write(JSON.stringify({
			kind: 'success', exitCode: 0, steps: 1,
			usage: {inputTokens: 1_000_000, outputTokens: 1_000_000},
		}));
	`);

	const run = await runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		workspaceRoot: tempRoot,
		model: 'test-model',
		getPricing: async () => ({input: 3, output: 15}),
	});

	t.is(run.costUsd, 18);
});

test('runOnce keeps the run when the pricing lookup throws', async t => {
	const cliPath = await stubCli(`
		process.stdout.write(JSON.stringify({kind:'success',exitCode:0,steps:1}));
	`);

	const run = await runOnce({
		cliPath,
		fixture: await fixture([{kind: 'files-unchanged'}]),
		workspaceRoot: tempRoot,
		model: 'test-model',
		getPricing: async () => {
			throw new Error('models.dev unreachable');
		},
	});

	t.true(run.pass);
	t.is(run.costUsd, null);
});

// ============================================================================
// Summaries
// ============================================================================

const taskRun = (overrides: Partial<TaskRun> = {}): TaskRun => ({
	fixture: 'stub-task',
	pass: true,
	steps: 4,
	inputTokens: 100,
	outputTokens: 10,
	totalTokens: 110,
	costUsd: null,
	durationMs: 1000,
	...overrides,
});

test('summarize reports the pass count, median and spread', async t => {
	const task = await fixture([{kind: 'files-unchanged'}]);
	const summary = summarize(task, [
		taskRun({steps: 2}),
		taskRun({steps: 4}),
		taskRun({steps: 6}),
		taskRun({steps: 8}),
		taskRun({steps: 30, pass: false, failure: 'src/config.js is missing'}),
	]);

	t.is(summary.runs, 5);
	t.is(summary.passed, 4);
	t.is(summary.steps.median, 6);
	t.is(summary.category, 'single-file-edit');
	t.deepEqual(summary.failures, ['src/config.js is missing']);
	t.is(summary.costUsd, null, 'an unpriced tier reports no cost');
});

test('summarize collapses repeated failures and prices only priced runs', async t => {
	const task = await fixture([{kind: 'files-unchanged'}]);
	const summary = summarize(task, [
		taskRun({pass: false, failure: 'same failure'}),
		taskRun({pass: false, failure: 'same failure'}),
		taskRun({costUsd: 0.5}),
		taskRun({costUsd: 1.5}),
	]);

	t.deepEqual(summary.failures, ['same failure']);
	t.is(summary.costUsd?.median, 1);
});
