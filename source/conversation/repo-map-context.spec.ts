import test from 'ava';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setSessionContextLimit} from '@/models/index';
import type {ModelContextLimitOptions} from '@/models/models-dev-client';
import type {RepoMap} from '@/repo-map/index';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {TUNE_DEFAULTS, type TuneConfig} from '@/types/config';
import {getLogger} from '@/utils/logging';
import {estimateTokens} from '@/utils/token-calculator';
import {buildSystemPrompt} from './prompt-builder';
import {
	formatRepoMapSection,
	formatRepoMapStatus,
	getRepoMapSection,
	getRepoMapSectionVersion,
	getRepoMapSettings,
	getRepoMapState,
	prepareRepoMapSection,
	repoMapTokenBudget,
	startRepoMapScan,
	subscribeRepoMapSection,
} from './repo-map-context';

console.log('\nrepo-map-context.spec.ts');

const NANO: TuneConfig = {
	enabled: true,
	toolProfile: 'nano',
	aggressiveCompact: true,
};

/**
 * A project where `core.ts` is imported by every other file, so it ranks
 * first, plus enough files that a small budget has to leave some out.
 */
function makeProject(
	t: {teardown: (fn: () => void) => void},
	repoMap?: unknown,
): string {
	const root = mkdtempSync(join(tmpdir(), 'nanocoder-repo-map-'));
	t.teardown(() => rmSync(root, {recursive: true, force: true}));
	mkdirSync(join(root, 'src'));
	writeFileSync(
		join(root, 'src', 'core.ts'),
		'export function coreHelper() {}\nexport const CORE_LIMIT = 1;\n',
	);
	for (let i = 0; i < 60; i++) {
		writeFileSync(
			join(root, 'src', `feature${i}.ts`),
			`import {coreHelper} from './core';\nexport function featureNumber${i}() {\n\treturn coreHelper();\n}\n`,
		);
	}
	if (repoMap !== undefined) {
		writeFileSync(
			join(root, 'agents.config.json'),
			JSON.stringify({nanocoder: {repoMap}}),
		);
	}
	return root;
}

function inSession<T>(root: string, run: () => T): T {
	return runInSessionContext(createSessionContext(root), run);
}

/** A provider whose config states each model's context window, so no lookup goes to the network. */
const PROVIDER = {
	name: 'test-provider',
	contextWindows: {small: 10_000, large: 1_000_000},
} as unknown as ModelContextLimitOptions['providerConfig'];

const SAMPLE_MAP: RepoMap = {
	files: [
		{path: 'src/core.ts', rank: 0.5, symbols: ['coreHelper', 'CORE_LIMIT']},
		{path: 'src/a.ts', rank: 0.3, symbols: ['alpha']},
		{path: 'src/b.ts', rank: 0.2, symbols: ['beta']},
	],
	scannedFiles: 3,
	totalSymbols: 4,
	truncated: false,
};

// ============================================================================
// Budget and formatting
// ============================================================================

test('repoMapTokenBudget - clamps maxTokens to 3% of the context window', t => {
	t.is(repoMapTokenBudget(8000, 100_000), 3000);
});

test('repoMapTokenBudget - keeps maxTokens below the clamp', t => {
	t.is(repoMapTokenBudget(1024, 100_000), 1024);
});

test('repoMapTokenBudget - keeps maxTokens when the context window is unknown', t => {
	t.is(repoMapTokenBudget(1024, null), 1024);
});

test('formatRepoMapSection - lists files in rank order with the note', t => {
	const {section, files} = formatRepoMapSection(SAMPLE_MAP, 1024);
	t.is(files, 3);
	t.true(section.startsWith('## REPOSITORY MAP'));
	t.true(section.includes('read a file before you edit it'));
	t.true(
		section.indexOf('src/core.ts: coreHelper, CORE_LIMIT') <
			section.indexOf('src/a.ts: alpha'),
	);
});

test('formatRepoMapSection - stops at the budget and stays within it', t => {
	const full = formatRepoMapSection(SAMPLE_MAP, 1024).section;
	const budget = estimateTokens(full) - 1;
	const {section, files} = formatRepoMapSection(SAMPLE_MAP, budget);
	t.true(files < 3);
	t.true(estimateTokens(section) <= budget);
	t.true(section.includes('src/core.ts'));
});

test('formatRepoMapSection - is empty when no file fits', t => {
	t.deepEqual(formatRepoMapSection(SAMPLE_MAP, 1), {section: '', files: 0});
});

// ============================================================================
// Settings
// ============================================================================

test('getRepoMapSettings - off with the default budget when not configured', t => {
	const root = makeProject(t);
	t.deepEqual(
		inSession(root, () => getRepoMapSettings()),
		{enabled: false, maxTokens: 1024},
	);
});

test('getRepoMapSettings - reads enabled and maxTokens', t => {
	const root = makeProject(t, {enabled: true, maxTokens: 512});
	t.deepEqual(
		inSession(root, () => getRepoMapSettings()),
		{enabled: true, maxTokens: 512},
	);
});

test('getRepoMapSettings - ignores values of the wrong type', t => {
	const root = makeProject(t, {enabled: 'yes', maxTokens: -5});
	t.deepEqual(
		inSession(root, () => getRepoMapSettings()),
		{enabled: false, maxTokens: 1024},
	);
});

// ============================================================================
// The prompt section
// ============================================================================

test('buildSystemPrompt - has no repository map by default', async t => {
	const root = makeProject(t);
	const prompt = await inSession(root, async () => {
		await prepareRepoMapSection({});
		return buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
	});
	t.false(prompt.includes('REPOSITORY MAP'));
	t.is(inSession(root, () => getRepoMapState().state), 'off');
});

test('buildSystemPrompt - includes the map once it is prepared', async t => {
	const root = makeProject(t, {enabled: true});
	const prompt = await inSession(root, async () => {
		await prepareRepoMapSection({});
		return buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
	});
	t.true(prompt.includes('## REPOSITORY MAP'));
	t.true(prompt.includes('src/core.ts: coreHelper'));
});

test('buildSystemPrompt - the map block is byte-identical across builds in a session', async t => {
	const root = makeProject(t, {enabled: true});
	await inSession(root, async () => {
		await prepareRepoMapSection({});
		const first = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		// A file the model edits mid-session must not change the block.
		writeFileSync(
			join(root, 'src', 'added.ts'),
			'export function addedLater() {}\n',
		);
		await prepareRepoMapSection({});
		const second = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		t.is(second, first);
		t.false(second.includes('addedLater'));
	});
});

test('buildSystemPrompt - omits the map under the nano profile', async t => {
	const root = makeProject(t, {enabled: true});
	const prompt = await inSession(root, async () => {
		await prepareRepoMapSection({});
		return buildSystemPrompt('normal', NANO, ['read_file']);
	});
	t.false(prompt.includes('REPOSITORY MAP'));
});

test('buildSystemPrompt - leaves the map out until the scan is prepared', async t => {
	const root = makeProject(t, {enabled: true});
	await inSession(root, async () => {
		startRepoMapScan();
		t.false(
			buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']).includes(
				'REPOSITORY MAP',
			),
		);
		t.is(getRepoMapState().state, 'pending');
		// Let the scan settle inside the test rather than after it.
		await prepareRepoMapSection({});
	});
});

test('prepareRepoMapSection - clamps the map to 3% of the context window', async t => {
	const root = makeProject(t, {enabled: true, maxTokens: 4096});
	const unclamped = await inSession(root, async () => {
		await prepareRepoMapSection({});
		return getRepoMapSection();
	});
	const clamped = await inSession(root, async () => {
		await prepareRepoMapSection({model: 'small', providerConfig: PROVIDER});
		return getRepoMapSection();
	});
	t.true(estimateTokens(unclamped) > 300);
	t.true(clamped.length > 0);
	t.true(estimateTokens(clamped) <= 300);
});

test('prepareRepoMapSection - honours a --context-max limit for the session', async t => {
	const root = makeProject(t, {enabled: true, maxTokens: 4096});
	const section = await inSession(root, async () => {
		setSessionContextLimit(10_000);
		await prepareRepoMapSection({model: 'large', providerConfig: PROVIDER});
		return getRepoMapSection();
	});
	t.true(section.length > 0);
	t.true(estimateTokens(section) <= 300);
});

test('prepareRepoMapSection - a model switch re-clamps the map once', async t => {
	const root = makeProject(t, {enabled: true, maxTokens: 4096});
	await inSession(root, async () => {
		await prepareRepoMapSection({model: 'large', providerConfig: PROVIDER});
		const large = getRepoMapSection();
		await prepareRepoMapSection({model: 'small', providerConfig: PROVIDER});
		const small = getRepoMapSection();
		t.true(estimateTokens(large) > 300);
		t.true(estimateTokens(small) <= 300);
		// Back on the first model, the same bytes as before.
		await prepareRepoMapSection({model: 'large', providerConfig: PROVIDER});
		t.is(getRepoMapSection(), large);
	});
});

test('prepareRepoMapSection - a scan that runs out of time leaves the prompt unchanged', async t => {
	const root = makeProject(t, {enabled: true});
	await inSession(root, async () => {
		// Any scan takes longer than the first timer tick.
		startRepoMapScan(0);
		await prepareRepoMapSection({});
		t.deepEqual(getRepoMapState(), {
			state: 'failed',
			reason: 'scan timed out',
		});
		t.false(
			buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']).includes(
				'REPOSITORY MAP',
			),
		);
	});
});

test('prepareRepoMapSection - a slower lookup for an earlier model does not replace the current one', async t => {
	const root = makeProject(t, {enabled: true, maxTokens: 4096});
	await inSession(root, async () => {
		await prepareRepoMapSection({model: 'small', providerConfig: PROVIDER});
		const small = getRepoMapSection();
		// Switch to large, then back to small before large's section is ready.
		const toLarge = prepareRepoMapSection({
			model: 'large',
			providerConfig: PROVIDER,
		});
		await prepareRepoMapSection({model: 'small', providerConfig: PROVIDER});
		await toLarge;
		t.is(getRepoMapSection(), small);
	});
});

test.serial('prepareRepoMapSection - logs a failed scan once, whatever the model', async t => {
	const root = makeProject(t, {enabled: true});
	const logger = getLogger();
	const original = logger.warn;
	const warnings: string[] = [];
	logger.warn = ((message: string) => {
		warnings.push(message);
	}) as typeof logger.warn;
	t.teardown(() => {
		logger.warn = original;
	});
	await inSession(root, async () => {
		startRepoMapScan(0);
		await prepareRepoMapSection({model: 'small', providerConfig: PROVIDER});
		await prepareRepoMapSection({model: 'large', providerConfig: PROVIDER});
	});
	t.deepEqual(warnings, [
		'Repository map left out of the prompt: the scan did not finish in time',
	]);
});

test('getRepoMapState - waiting when the scan is done but no model is known', async t => {
	const root = makeProject(t, {enabled: true});
	await inSession(root, async () => {
		startRepoMapScan();
		// The scan settles without anyone preparing a section, as when the
		// client failed to start.
		for (let i = 0; i < 300 && getRepoMapState().state === 'pending'; i++) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		t.is(getRepoMapState().state, 'waiting');
		t.is(getRepoMapSection(), '');
	});
});

test.serial('prepareRepoMapSection - tells subscribers once the section is in use', async t => {
	const root = makeProject(t, {enabled: true});
	let calls = 0;
	const unsubscribe = subscribeRepoMapSection(() => {
		calls++;
	});
	t.teardown(unsubscribe);
	const before = getRepoMapSectionVersion();
	await inSession(root, async () => {
		await prepareRepoMapSection({});
		await prepareRepoMapSection({});
	});
	t.is(calls, 1);
	t.is(getRepoMapSectionVersion(), before + 1);
});

// ============================================================================
// /status
// ============================================================================

test('formatRepoMapStatus - says nothing when the map is off', t => {
	t.is(formatRepoMapStatus({state: 'off'}, false), null);
});

test('formatRepoMapStatus - reports a sent map with its size', t => {
	t.is(
		formatRepoMapStatus({state: 'included', files: 12, tokens: 640}, false),
		'Repository map: sent (12 files, ~640 tokens)',
	);
});

test('formatRepoMapStatus - reports the map as not sent under nano', t => {
	t.is(
		formatRepoMapStatus({state: 'included', files: 12, tokens: 640}, true),
		'Repository map: not sent (nano profile)',
	);
});

test('formatRepoMapStatus - reports a scan waiting for a model', t => {
	t.is(
		formatRepoMapStatus({state: 'waiting'}, false),
		'Repository map: not sent yet (no model)',
	);
});

test('formatRepoMapStatus - reports why the map was left out', t => {
	t.is(
		formatRepoMapStatus({state: 'failed', reason: 'scan timed out'}, false),
		'Repository map: not sent (scan timed out)',
	);
});
