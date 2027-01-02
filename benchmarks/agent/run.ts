#!/usr/bin/env node
/**
 * Agent evaluation runner (Phase 0 of #1197).
 *
 * Usage:
 *   pnpm run test:agent-eval
 *   pnpm run test:agent-eval -- --model qwen3:8b --provider ollama
 *   pnpm run test:agent-eval -- --fixture single-file-edit --runs 1
 *
 * Deliberately outside `test:all`: it needs real model calls and takes minutes
 * per run. Point `--cli` at another checkout's `dist/cli.js` to measure a
 * released tag with this same harness.
 */
import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import {getModelPricing} from '../../source/models/index';
import {atomicWriteFile} from '../../source/utils/fs/atomic-write';
import {getShutdownManager} from '../../source/utils/shutdown';
import {parseRunnerArgs, RUNNER_USAGE} from './args';
import {
	FIXTURE_PACK_ID,
	type Fixture,
	hashTree,
	loadFixtures,
	median,
	runOnce,
	summarize,
	type TaskRun,
	type TaskSummary,
} from './harness';
import {
	assertComplete,
	compareRun,
	type EvaluationRun,
	readHistory,
} from './history';
import {startOllamaRelay} from './ollama';
import {loadTerminalBench, terminalBenchPack} from './terminal-bench';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const fixturesDir = path.join(__dirname, 'fixtures');

// The pricing import creates app-level handlers; this runner owns signal cleanup and exit codes.
getShutdownManager().removeSignalHandlers();

function formatSpread(spread: {median: number; iqr: number}): string {
	const round = (value: number) =>
		Number.isInteger(value) ? String(value) : value.toFixed(1);
	return `${round(spread.median)} ±${round(spread.iqr)}`;
}

function printTable(summaries: TaskSummary[]): void {
	const rows = summaries.map(summary => [
		summary.fixture,
		`${summary.passed}/${summary.runs}`,
		formatSpread(summary.steps),
		formatSpread(summary.totalTokens),
		summary.costUsd ? `$${summary.costUsd.median.toFixed(4)}` : '—',
		`${(summary.durationMs.median / 1000).toFixed(1)}s`,
	]);
	const header = ['task', 'pass', 'steps', 'tokens', 'cost', 'time'];
	const widths = header.map((cell, column) =>
		Math.max(cell.length, ...rows.map(row => row[column].length)),
	);
	const line = (cells: string[]) =>
		cells.map((cell, column) => cell.padEnd(widths[column])).join('  ');

	console.log(line(header));
	console.log(widths.map(width => '-'.repeat(width)).join('  '));
	for (const row of rows) console.log(line(row));

	for (const summary of summaries) {
		for (const failure of summary.failures) {
			console.log(`  ${summary.fixture}: ${failure}`);
		}
	}
}

async function main(): Promise<void> {
	const parsed = parseRunnerArgs(process.argv.slice(2), {
		cliPath: path.join(repoRoot, 'dist', 'cli.js'),
		outPath: path.join(__dirname, 'results.json'),
	});
	if (parsed.help) {
		console.log(RUNNER_USAGE);
		return;
	}
	const options = parsed.options;
	const controller = new AbortController();
	let exitCode = 0;
	let external: Awaited<ReturnType<typeof loadTerminalBench>> | undefined;
	let relay: Awaited<ReturnType<typeof startOllamaRelay>> | undefined;
	const onSigint = () => {
		exitCode = 130;
		controller.abort();
	};
	const onSigterm = () => {
		exitCode = 143;
		controller.abort();
	};
	const onSighup = () => {
		exitCode = 129;
		controller.abort();
	};
	process.once('SIGINT', onSigint);
	process.once('SIGTERM', onSigterm);
	process.once('SIGHUP', onSighup);

	try {
		try {
			await fs.access(options.cliPath);
		} catch {
			throw new Error(
				`no CLI at ${options.cliPath} — run \`pnpm run build\` or pass --cli`,
			);
		}

		if (options.terminalBenchRoot)
			external = await loadTerminalBench(options.terminalBenchRoot);
		const fixtureSetHash =
			external?.fixtureHash ?? (await hashTree(fixturesDir));
		const all = external ? [external.fixture] : await loadFixtures(fixturesDir);
		const selected: Fixture[] = options.fixture
			? all.filter(fixture => fixture.name === options.fixture)
			: all;
		if (selected.length === 0) {
			throw new Error(`no fixture named ${options.fixture}`);
		}
		if (options.fixture && selected[0].malformedToolCall && !options.ollama) {
			throw new Error(`${options.fixture} requires controlled Ollama settings`);
		}
		const fixtures = options.ollama
			? selected
			: selected.filter(fixture => !fixture.malformedToolCall);

		const history = options.comparePath
			? await readHistory(options.comparePath)
			: undefined;
		const settings = options.ollama;
		const model = options.model;
		const commit = settings
			? (options.commit ??
				execFileSync('git', ['rev-parse', 'HEAD'], {
					cwd: repoRoot,
					encoding: 'utf8',
				}).trim())
			: undefined;
		if (settings && model)
			relay = await startOllamaRelay(settings, model, controller.signal);
		let ollamaContextLength: number | undefined;
		const measurements: TaskRun[] = [];
		const summaries: TaskSummary[] = [];
		for (const fixture of fixtures) {
			const runs: TaskRun[] = [];
			for (let run = 1; run <= options.runs; run++) {
				if (controller.signal.aborted) break;
				process.stderr.write(`${fixture.name} ${run}/${options.runs}\n`);
				const requestCount = relay?.beginRun(fixture.malformedToolCall) ?? 0;
				const result = await runOnce({
					cliPath: options.cliPath,
					fixture,
					timeoutMs: options.timeoutMs,
					model,
					provider: options.provider,
					isolatedProvider: relay?.provider,
					getPricing: relay ? undefined : getModelPricing,
					signal: controller.signal,
				});
				if (relay) {
					if (result.incomplete)
						throw new Error(
							`${fixture.name} did not complete: ${result.failure}`,
						);
					const verified = await relay.verifyRun(requestCount);
					ollamaContextLength = verified.contextLength;
					if (
						fixture.malformedToolCall &&
						!verified.sawParseError &&
						result.pass
					) {
						result.pass = false;
						result.failure =
							'The invalid tool arguments did not produce a parse error';
					}
				}
				runs.push(result);
				measurements.push(result);
			}
			if (controller.signal.aborted) break;
			summaries.push(summarize(fixture, runs));
		}

		if (controller.signal.aborted) {
			process.exitCode = exitCode;
			return;
		}
		if (!external && fixtureSetHash !== (await hashTree(fixturesDir))) {
			throw new Error('The fixture set changed during the evaluation');
		}
		printTable(summaries);

		// Every result records what produced it, so a fixture edit or a model swap
		// can never be mistaken for a change in the agent loop.
		const results = {
			generatedAt: new Date().toISOString(),
			cliPath: options.cliPath,
			model: options.model ?? null,
			provider: options.provider ?? null,
			runsPerTask: options.runs,
			fixturePackId: external ? terminalBenchPack : FIXTURE_PACK_ID,
			fixtureSetHash,
			tasks: summaries,
		};
		let controlledResult: EvaluationRun | undefined;
		if (settings && commit && model) {
			const passed = measurements.filter(run => run.pass).length;
			controlledResult = {
				generatedAt: results.generatedAt,
				fixturePackId: results.fixturePackId,
				fixtureSetHash: results.fixtureSetHash,
				runsPerTask: results.runsPerTask,
				tasks: results.tasks,
				model,
				provider: 'ollama',
				commit,
				workingTreeDirty: Boolean(
					execFileSync('git', ['status', '--porcelain'], {
						cwd: repoRoot,
						encoding: 'utf8',
					}).trim(),
				),
				modelDigest: settings.modelDigest,
				ollamaVersion: settings.version,
				ollamaContextLength,
				temperature: settings.temperature,
				seed: settings.seed,
				environment: {
					platform: process.platform,
					arch: process.arch,
					nodeVersion: process.version,
					cpu: os.cpus()[0]?.model ?? 'unknown',
				},
				passed,
				total: measurements.length,
				passRate: passed / measurements.length,
				medianSteps: median(measurements.map(run => run.steps)),
				medianTokens: median(measurements.map(run => run.totalTokens)),
			};
		}
		if (controlledResult) {
			assertComplete(controlledResult);
			await atomicWriteFile(
				options.outPath,
				`${JSON.stringify(controlledResult, null, 2)}\n`,
			);
		} else {
			await fs.writeFile(
				options.outPath,
				`${JSON.stringify(results, null, 2)}\n`,
			);
		}
		if (history && controlledResult && options.tolerance !== undefined) {
			const comparison = compareRun(
				history,
				controlledResult,
				options.tolerance,
			);
			if (comparison.baseline) {
				console.log(
					`Compared with ${comparison.baseline.commit}: ${comparison.baseline.passed}/${comparison.baseline.total} → ${controlledResult.passed}/${controlledResult.total}`,
				);
			} else {
				console.log('No compatible baseline. This run can establish one.');
			}
			if (comparison.regressed) {
				console.error('Pass rate regressed beyond the allowed tolerance');
				process.exitCode = 2;
			}
		}
		console.log(`\nwrote ${path.relative(repoRoot, options.outPath)}`);
	} catch (error) {
		if (!controller.signal.aborted) throw error;
		process.exitCode = exitCode;
	} finally {
		await relay?.close();
		if (external)
			await fs.rm(external.fixture.dir, {recursive: true, force: true});
		process.off('SIGINT', onSigint);
		process.off('SIGTERM', onSigterm);
		process.off('SIGHUP', onSighup);
	}
}

main().catch((error: unknown) => {
	console.error(`agent-eval: ${(error as Error).message}`);
	process.exit(1);
});
