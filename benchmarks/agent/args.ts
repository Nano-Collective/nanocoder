import * as path from 'node:path';
import {parseArgs} from 'node:util';
import {DEFAULT_RUNS_PER_TASK} from './harness';

export interface RunnerOptions {
	cliPath: string;
	runs: number;
	timeoutMs?: number;
	model?: string;
	provider?: string;
	fixture?: string;
	outPath: string;
	comparePath?: string;
	tolerance?: number;
	ollama?: {
		url: string;
		modelDigest: string;
		version: string;
		temperature: number;
		seed: number;
	};
	commit?: string;
	terminalBenchRoot?: string;
}

export type ParsedRunnerArgs =
	| {help: true}
	| {help: false; options: RunnerOptions};

export const RUNNER_USAGE = `Usage: pnpm run test:agent-eval -- [options]

Run the agent evaluation benchmark. This starts real model runs; --help does not.

Options:
  --cli <path>       CLI entry to measure (default: dist/cli.js)
  --runs <n>         Runs per fixture (default: ${DEFAULT_RUNS_PER_TASK})
  --task-timeout-seconds <n>  Override the 300-second deadline per task attempt
  --model <name>     Model passed to the CLI
  --provider <name>  Provider passed to the CLI
  --fixture <name>   Run one fixture only
  --out <path>       Results file (default: benchmarks/agent/results.json)
  --compare <path>   Compare with versioned history
  --tolerance <n>    Allowed pass-rate drop as a fraction (required when comparing)
  --ollama-url <url> Use an isolated local Ollama server
  --model-digest <h> Require this SHA-256 model digest
  --ollama-version <v> Require this Ollama version
  --temperature <n>  Fixed request temperature
  --seed <n>         Fixed request seed
  --commit <sha>     Commit measured by a custom CLI build
  --terminal-bench <path>  Run the pinned Terminal-Bench Lite smoke task
  -h, --help         Show this help`;

export function parseRunnerArgs(
	argv: string[],
	defaults: {cliPath: string; outPath: string},
): ParsedRunnerArgs {
	// pnpm forwards the separator in `pnpm run <script> -- --help` to the
	// script, while callers that invoke `tsx` directly omit it.
	const args = argv[0] === '--' ? argv.slice(1) : argv;
	const {values} = parseArgs({
		args,
		options: {
			help: {type: 'boolean', short: 'h'},
			cli: {type: 'string'},
			runs: {type: 'string'},
			'task-timeout-seconds': {type: 'string'},
			model: {type: 'string'},
			provider: {type: 'string'},
			fixture: {type: 'string'},
			out: {type: 'string'},
			compare: {type: 'string'},
			tolerance: {type: 'string'},
			'ollama-url': {type: 'string'},
			'model-digest': {type: 'string'},
			'ollama-version': {type: 'string'},
			temperature: {type: 'string'},
			seed: {type: 'string'},
			commit: {type: 'string'},
			'terminal-bench': {type: 'string'},
		},
		allowPositionals: false,
		strict: true,
	});

	if (values.help) return {help: true};

	const runs = Number(values.runs ?? DEFAULT_RUNS_PER_TASK);
	if (!Number.isInteger(runs) || runs < 1) {
		throw new Error('--runs must be a positive integer');
	}

	const timeout = values['task-timeout-seconds'];
	const timeoutSeconds = timeout === undefined ? undefined : Number(timeout);
	if (
		timeoutSeconds !== undefined &&
		(!Number.isInteger(timeoutSeconds) ||
			timeoutSeconds < 1 ||
			timeoutSeconds > 2_147_483)
	) {
		throw new Error(
			'--task-timeout-seconds must be an integer from 1 to 2147483',
		);
	}

	const model = values.model ?? process.env.NANOCODER_AGENT_EVAL_MODEL;
	const provider = values.provider ?? process.env.NANOCODER_AGENT_EVAL_PROVIDER;
	const url =
		values['ollama-url'] ?? process.env.NANOCODER_AGENT_EVAL_OLLAMA_URL;
	const digest =
		values['model-digest'] ?? process.env.NANOCODER_AGENT_EVAL_MODEL_DIGEST;
	const version =
		values['ollama-version'] ?? process.env.NANOCODER_AGENT_EVAL_OLLAMA_VERSION;
	const temperatureValue =
		values.temperature ?? process.env.NANOCODER_AGENT_EVAL_TEMPERATURE;
	const seedValue = values.seed ?? process.env.NANOCODER_AGENT_EVAL_SEED;
	const toleranceValue =
		values.tolerance ?? process.env.NANOCODER_AGENT_EVAL_TOLERANCE;

	let ollama: RunnerOptions['ollama'];
	if (
		[url, digest, version, temperatureValue, seedValue].some(
			value => value !== undefined,
		)
	) {
		if (
			!url ||
			!model ||
			!digest ||
			!version ||
			!temperatureValue?.trim() ||
			!seedValue?.trim()
		) {
			throw new Error(
				'Controlled Ollama runs require URL, model, digest, version, temperature and seed',
			);
		}
		if (provider && provider.toLowerCase() !== 'ollama') {
			throw new Error('Controlled Ollama runs require the ollama provider');
		}
		const modelDigest = digest.replace(/^sha256:/u, '').toLowerCase();
		const temperature = Number(temperatureValue);
		const seed = Number(seedValue);
		if (
			!/^[a-f0-9]{64}$/u.test(modelDigest) ||
			!Number.isFinite(temperature) ||
			temperature < 0 ||
			temperature > 2 ||
			!Number.isSafeInteger(seed) ||
			seed < 0 ||
			seed > 2147483647
		) {
			throw new Error('Invalid Ollama digest, temperature or seed');
		}
		ollama = {url, modelDigest, version, temperature, seed};
	}
	const tolerance = toleranceValue?.trim() ? Number(toleranceValue) : undefined;
	if (
		values.compare &&
		(!ollama ||
			tolerance === undefined ||
			!Number.isFinite(tolerance) ||
			tolerance < 0 ||
			tolerance > 1)
	) {
		throw new Error(
			'--compare requires controlled Ollama settings and a tolerance from 0 to 1',
		);
	}
	if (
		values.compare &&
		path.resolve(values.compare) ===
			path.resolve(values.out ?? defaults.outPath)
	) {
		throw new Error('--out must not overwrite the comparison history');
	}
	if (
		values['terminal-bench'] &&
		(values.compare || values.fixture || !values.out)
	) {
		throw new Error(
			'--terminal-bench requires a separate --out and forbids --compare or --fixture',
		);
	}
	if (ollama && values.cli && !values.commit) {
		throw new Error('A controlled --cli run requires --commit');
	}
	if (values.commit && !/^[a-f0-9]{40}$/iu.test(values.commit)) {
		throw new Error('--commit must be a full Git commit SHA');
	}

	return {
		help: false,
		options: {
			cliPath: path.resolve(values.cli ?? defaults.cliPath),
			runs,
			timeoutMs:
				timeoutSeconds === undefined ? undefined : timeoutSeconds * 1000,
			model,
			provider: ollama ? 'ollama' : provider,
			fixture: values.fixture,
			outPath: path.resolve(values.out ?? defaults.outPath),
			comparePath: values.compare ? path.resolve(values.compare) : undefined,
			tolerance,
			ollama,
			commit: values.commit,
			terminalBenchRoot: values['terminal-bench']
				? path.resolve(values['terminal-bench'])
				: undefined,
		},
	};
}
