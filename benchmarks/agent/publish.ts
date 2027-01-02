import * as fs from 'node:fs/promises';
import {atomicWriteFile} from '../../source/utils/fs/atomic-write';
import {
	appendRun,
	compareRun,
	type EvaluationRun,
	evaluationKey,
	readHistory,
} from './history';

const historyPath = 'benchmarks/agent/history.json';
const docsPath = 'docs/features/benchmarks.md';
const start = '<!-- benchmark results start -->';
const end = '<!-- benchmark results end -->';

function tableText(value: string): string {
	return value.replace(
		/[|<>&\r\n]/gu,
		character => `&#${character.charCodeAt(0)};`,
	);
}

const [resultPath, expectedCommit, tolerance] = process.argv.slice(2);
if (!resultPath || !expectedCommit || !tolerance?.trim()) {
	throw new Error('Usage: publish.ts <result.json> <commit> <tolerance>');
}

const result = JSON.parse(
	await fs.readFile(resultPath, 'utf8'),
) as EvaluationRun;
if (result.commit !== expectedCommit || result.workingTreeDirty !== false) {
	throw new Error(
		'Only results from the exact clean evaluation commit can be published',
	);
}
const history = await readHistory(historyPath);
const comparison = compareRun(history, result, Number(tolerance));
const updated = appendRun(history, result, !comparison.regressed);
const docs = await fs.readFile(docsPath, 'utf8');
const startIndex = docs.indexOf(start);
const endIndex = docs.indexOf(end);
if (startIndex < 0 || endIndex <= startIndex)
	throw new Error('Missing benchmark table markers');

const rows = updated.runs
	.slice(-20)
	.reverse()
	.map(run => {
		const previous = compareRun(
			{
				schemaVersion: 1,
				runs: updated.runs.slice(0, updated.runs.indexOf(run)),
			},
			run,
			0,
		).baseline;
		const change = previous
			? `${((run.passRate - previous.passRate) * 100).toFixed(1)} pp`
			: 'Baseline';
		return `| ${run.generatedAt.slice(0, 10)} | ${tableText(run.model)} (${run.modelDigest.slice(0, 12)}) | ${run.commit.slice(0, 12)} | ${run.passed}/${run.total} (${(run.passRate * 100).toFixed(1)}%) | ${run.medianSteps} | ${run.medianTokens} | ${change} | ${run.accepted ? 'Accepted' : 'Regressed'} |`;
	});
const table = [
	'| Date (UTC) | Model (digest prefix) | Commit | Pass rate | Median steps | Median tokens | Change | Baseline status |',
	'| --- | --- | --- | --- | --- | --- | --- | --- |',
	...rows,
].join('\n');
await atomicWriteFile(historyPath, `${JSON.stringify(updated, null, '\t')}\n`);
await atomicWriteFile(
	docsPath,
	`${docs.slice(0, startIndex + start.length)}\n\n${table}\n\n${docs.slice(endIndex)}`,
);
console.log(evaluationKey(result));
