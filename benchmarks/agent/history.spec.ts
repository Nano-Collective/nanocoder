import test from 'ava';
import {appendRun, assertComplete, compareRun, type EvaluationRun, type RecordedEvaluationRun} from './history';

const spread = {median: 1, iqr: 0};
const baseline: RecordedEvaluationRun = {
	accepted: true,
	generatedAt: '2026-12-11T00:00:00.000Z',
	commit: 'a'.repeat(40),
	workingTreeDirty: false,
	model: 'test:1',
	modelDigest: 'b'.repeat(64),
	provider: 'ollama',
	ollamaVersion: '0.1.0',
	temperature: 0,
	seed: 5,
	fixturePackId: 'version',
	fixtureSetHash: 'c'.repeat(12),
	runsPerTask: 5,
	environment: {platform: 'linux', arch: 'x64', nodeVersion: 'v22.0.0', cpu: 'test'},
	passed: 4,
	total: 5,
	passRate: 0.8,
	medianSteps: 1,
	medianTokens: 1,
	tasks: [{
		fixture: 'task', category: 'test', runs: 5, passed: 4,
		steps: spread, totalTokens: spread, costUsd: null, durationMs: spread, failures: [],
	}],
};
const history = {schemaVersion: 1 as const, runs: [baseline]};
function withPasses(passed: number): EvaluationRun {
	return {
		...baseline,
		commit: 'd'.repeat(40),
		passed,
		passRate: passed / 5,
		tasks: [{...baseline.tasks[0], passed}],
	};
}

test('compatible runs compare on actual attempts and respect the tolerance', t => {
	t.is(compareRun(history, baseline, 0).baseline, baseline);
	t.false(compareRun(history, withPasses(4), 0).regressed);
	t.false(compareRun(history, withPasses(5), 0).regressed);
	t.true(compareRun(history, withPasses(3), 0.19).regressed);
	t.false(compareRun(history, withPasses(3), 0.2).regressed);
});

test('changed measurement inputs establish a separate baseline', t => {
	const run = withPasses(0);
	for (const changed of [
		{model: 'test:2'},
		{seed: 2},
		{fixturePackId: 'other'},
		{fixtureSetHash: 'e'.repeat(12)},
		{environment: {...baseline.environment, cpu: 'different'}},
		{tasks: [{...run.tasks[0], fixture: 'other'}]},
	]) {
		const outcome = compareRun(history, {...run, ...changed}, 0);
		t.is(outcome.baseline, undefined);
		t.false(outcome.regressed);
	}
});

test('only runs with matching measured context can use a measured baseline', t => {
	const measured = {...baseline, ollamaContextLength: 8192};
	const prior = {schemaVersion: 1 as const, runs: [baseline, measured]};
	t.is(compareRun(prior, {...withPasses(2), ollamaContextLength: 8192}, 0).baseline, measured);
	t.is(compareRun(prior, {...withPasses(2), ollamaContextLength: 32768}, 0).baseline, undefined);
	t.is(compareRun(prior, withPasses(2), 0).baseline, baseline);
});

test('incomplete and malformed results cannot enter history', t => {
	t.throws(() => assertComplete({...baseline, total: 4}), {message: /incomplete/});
	t.throws(() => assertComplete({...baseline, modelDigest: ''}), {message: /settings/});
	t.throws(() => assertComplete({...baseline, ollamaContextLength: 0}), {message: /settings/});
	t.throws(() => assertComplete({...baseline, passRate: 0.81}), {message: /incomplete/});
});

test('measured regressions stay in history without replacing the accepted baseline', t => {
	const rejected = appendRun(history, withPasses(0), false);
	t.false(rejected.runs.at(-1)?.accepted);
	t.is(compareRun(rejected, withPasses(3), 0).baseline, baseline);
});

test('history preserves prior runs and does not duplicate an evaluation', t => {
	const run = withPasses(3);
	const updated = appendRun(history, run, true);
	t.deepEqual(updated.runs, [baseline, {...run, accepted: true}]);
	t.is(appendRun(updated, {...run, generatedAt: '2026-12-12T00:00:00.000Z'}, true), updated);
});
