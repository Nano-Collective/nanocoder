import {createHash} from 'node:crypto';
import * as fs from 'node:fs/promises';
import type {TaskSummary} from './harness';

export interface EvaluationEnvironment {
	platform: string;
	arch: string;
	nodeVersion: string;
	cpu: string;
}

export interface EvaluationRun {
	generatedAt: string;
	commit: string;
	workingTreeDirty: boolean;
	model: string;
	modelDigest: string;
	provider: string;
	ollamaVersion: string;
	ollamaContextLength?: number;
	temperature: number;
	seed: number;
	fixturePackId: string;
	fixtureSetHash: string;
	runsPerTask: number;
	environment: EvaluationEnvironment;
	passed: number;
	total: number;
	passRate: number;
	medianSteps: number;
	medianTokens: number;
	tasks: TaskSummary[];
}

export type RecordedEvaluationRun = EvaluationRun & {accepted: boolean};

export interface EvaluationHistory {
	schemaVersion: 1;
	runs: RecordedEvaluationRun[];
}

function fingerprint(run: EvaluationRun): string {
	return JSON.stringify([
		run.model,
		run.modelDigest,
		run.provider,
		run.ollamaVersion,
		run.temperature,
		run.seed,
		run.fixturePackId,
		run.fixtureSetHash,
		run.runsPerTask,
		run.environment.platform,
		run.environment.arch,
		run.environment.nodeVersion,
		run.environment.cpu,
		run.tasks.map(task => task.fixture).sort(),
		...(run.ollamaContextLength === undefined ? [] : [run.ollamaContextLength]),
	]);
}

export function evaluationKey(run: EvaluationRun): string {
	return createHash('sha256')
		.update(run.commit)
		.update(fingerprint(run))
		.digest('hex');
}

export function assertComplete(run: EvaluationRun): void {
	if (
		!run ||
		!Array.isArray(run.tasks) ||
		!Number.isFinite(Date.parse(run.generatedAt)) ||
		!/^[a-f0-9]{40}$/u.test(run.commit) ||
		typeof run.workingTreeDirty !== 'boolean' ||
		!run.model ||
		!run.provider ||
		!run.ollamaVersion ||
		(run.ollamaContextLength !== undefined &&
			(!Number.isSafeInteger(run.ollamaContextLength) ||
				run.ollamaContextLength < 1)) ||
		!/^[a-f0-9]{64}$/u.test(run.modelDigest) ||
		!run.fixturePackId ||
		!/^[a-f0-9]{12}$/u.test(run.fixtureSetHash) ||
		!Number.isFinite(run.temperature) ||
		run.temperature < 0 ||
		run.temperature > 2 ||
		!Number.isSafeInteger(run.seed) ||
		run.seed < 0 ||
		!run.environment?.platform ||
		!run.environment.arch ||
		!run.environment.nodeVersion ||
		!run.environment.cpu ||
		![run.medianSteps, run.medianTokens].every(
			value => Number.isFinite(value) && value >= 0,
		)
	) {
		throw new Error(
			'Evaluation settings or measurements are missing or invalid',
		);
	}
	const passed = run.tasks.reduce((sum, task) => sum + task.passed, 0);
	if (
		!run.tasks.length ||
		!Number.isInteger(run.runsPerTask) ||
		run.runsPerTask < 1 ||
		new Set(run.tasks.map(task => task.fixture)).size !== run.tasks.length ||
		run.tasks.some(
			task =>
				task.runs !== run.runsPerTask ||
				!Number.isInteger(task.passed) ||
				task.passed < 0 ||
				task.passed > task.runs,
		) ||
		run.total !== run.tasks.length * run.runsPerTask ||
		run.passed !== passed ||
		run.passRate !== passed / run.total
	) {
		throw new Error('Evaluation results are incomplete or inconsistent');
	}
}

export async function readHistory(file: string): Promise<EvaluationHistory> {
	const history = JSON.parse(
		await fs.readFile(file, 'utf8'),
	) as EvaluationHistory;
	if (history?.schemaVersion !== 1 || !Array.isArray(history.runs)) {
		throw new Error('Unsupported evaluation history format');
	}
	for (const run of history.runs) {
		assertComplete(run);
		if (typeof run.accepted !== 'boolean')
			throw new Error('History entry is missing its baseline status');
	}
	return history;
}

export function compareRun(
	history: EvaluationHistory,
	run: EvaluationRun,
	tolerance: number,
): {baseline?: EvaluationRun; regressed: boolean} {
	assertComplete(run);
	if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) {
		throw new Error('Regression tolerance must be between 0 and 1');
	}
	const key = fingerprint(run);
	const baseline = [...history.runs]
		.reverse()
		.find(item => item.accepted && fingerprint(item) === key);
	return {
		baseline,
		regressed: baseline
			? (baseline.passed - run.passed) / run.total > tolerance
			: false,
	};
}

export function appendRun(
	history: EvaluationHistory,
	run: EvaluationRun,
	accepted: boolean,
): EvaluationHistory {
	assertComplete(run);
	const key = fingerprint(run);
	if (
		history.runs.some(
			item => item.commit === run.commit && fingerprint(item) === key,
		)
	) {
		return history;
	}
	return {schemaVersion: 1, runs: [...history.runs, {...run, accepted}]};
}
