/**
 * Agent evaluation harness (Phase 0 of #1197).
 *
 * Measures pass/fail, steps, tokens and cost for one task at a time by
 * shelling out to the built CLI (`nanocoder --plain --json run`) rather than
 * importing the loop in-process. That keeps the harness version-agnostic, so a
 * released tag can be measured with the same code as the working tree.
 *
 * Pass/fail is the primary score: every fixture carries machine-checkable
 * assertions, and a run that finishes cheaply on degraded context still fails
 * them. Steps, tokens and cost are reported alongside, never instead.
 */
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {promisify} from 'node:util';
import {getConfigPath} from '../../source/config/paths';
import {
	priceTokens,
	type TokenPricing,
} from '../../source/usage/response-usage';

const execFileAsync = promisify(execFile);

/**
 * Dated id for the vendored fixture set, recorded with every result. Bump it
 * whenever a fixture's tree, prompt or assertions change, so a fixture edit
 * can never be read as a change in the agent. The content hash beside it
 * catches an edit that forgot to bump this.
 */
export const FIXTURE_PACK_ID = 'agent-eval-2026-12-11-v5';

/** Per-run wall-clock ceiling. A wedged model must not hang the suite. */
const DEFAULT_RUN_TIMEOUT_MS = 300_000;

/** Runs per task per configuration. A single run proves nothing. */
export const DEFAULT_RUNS_PER_TASK = 5;

export type Assertion =
	| {kind: 'file-contains'; path: string; text: string}
	| {kind: 'file-not-contains'; path: string; text: string}
	| {kind: 'file-content-matches'; path: string; pattern: string}
	| {kind: 'final-text-matches'; pattern: string}
	| {kind: 'final-text-not-matches'; pattern: string}
	| {
			kind: 'structured-answer';
			fields: Record<string, string | number | string[]>;
	  }
	| {kind: 'files-unchanged'}
	| {kind: 'command'; command: string; args: string[]};

export interface Fixture {
	name: string;
	/** Absolute path to the fixture's vendored tree. */
	dir: string;
	/** Free-form label: navigation, single-file-edit, multi-file, question. */
	category: string;
	prompt: string;
	followUps?: string[];
	responseSchema?: Record<string, unknown>;
	expectedChanges?: string[];
	malformedToolCall?: boolean;
	assertions: Assertion[];
}

/** The `--json` report shape, as documented in docs/features/commands.md. */
export interface JsonReport {
	kind: 'success' | 'error' | 'tool-approval-required';
	exitCode: number;
	finalText: string;
	message?: string;
	structured?: unknown;
	sessionId?: string;
	steps: number;
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		totalTokens?: number;
		cacheReadTokens?: number;
		cacheWriteTokens?: number;
	};
}

export interface TaskRun {
	fixture: string;
	pass: boolean;
	/** Why the assertions (or the run itself) failed; absent on a pass. */
	failure?: string;
	incomplete?: boolean;
	steps: number;
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	/** Null when no pricing was available (the local Ollama tier). */
	costUsd: number | null;
	durationMs: number;
}

export interface Spread {
	median: number;
	iqr: number;
}

export interface TaskSummary {
	fixture: string;
	category: string;
	runs: number;
	passed: number;
	steps: Spread;
	totalTokens: Spread;
	costUsd: Spread | null;
	durationMs: Spread;
	/** Distinct assertion failures seen across the runs. */
	failures: string[];
}

export interface RunOptions {
	/** Path to the CLI entry to measure, usually `dist/cli.js`. */
	cliPath: string;
	fixture: Fixture;
	model?: string;
	provider?: string;
	isolatedProvider?: {
		name: string;
		models: string[];
		baseUrl: string;
		extraBody: {temperature: number; seed: number};
	};
	/** Defaults to yolo: an unattended run must never wait for approval. */
	mode?: string;
	timeoutMs?: number;
	/** Injected so tests price runs without reaching models.dev. */
	getPricing?: (model: string) => Promise<TokenPricing | null>;
	/** Where the throwaway workspace is created. Defaults to the OS temp dir. */
	workspaceRoot?: string;
	/** Aborts the CLI subprocess and removes its workspace when cancelled. */
	signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getProviderList(config: unknown): unknown[] | undefined {
	if (Array.isArray(config)) return config;
	if (!isRecord(config)) return undefined;

	const nested = isRecord(config.nanocoder)
		? config.nanocoder.providers
		: undefined;
	if (Array.isArray(nested)) return nested;
	return Array.isArray(config.providers) ? config.providers : undefined;
}

async function readEnvironmentProviders(): Promise<unknown[]> {
	let source = process.env.NANOCODER_PROVIDERS;
	if (!source && process.env.NANOCODER_PROVIDERS_FILE) {
		try {
			source = await fs.readFile(
				path.resolve(process.env.NANOCODER_PROVIDERS_FILE),
				'utf8',
			);
		} catch {
			return [];
		}
	}
	if (!source) return [];

	try {
		return getProviderList(JSON.parse(source)) ?? [];
	} catch {
		return [];
	}
}

/**
 * Copy just the provider block into the per-run config directory. The CLI
 * needs provider details to construct its client, but benchmark runs must not
 * inherit hooks, prompts, MCP servers, formatters, or preferences from the
 * user's config.
 */
async function copyProviderConfig(
	configDir: string,
	requestedProvider?: string,
): Promise<string | undefined> {
	const sourcePath = path.join(getConfigPath(), 'agents.config.json');
	let source: string | undefined;
	try {
		source = await fs.readFile(sourcePath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}

	let configuredProviders: unknown[] = [];
	if (source) {
		try {
			configuredProviders =
				getProviderList(JSON.parse(source) as unknown) ?? [];
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return `Could not parse ${path.basename(sourcePath)}: ${message}`;
		}
	}
	const providersByName = new Map<string, unknown>();
	for (const provider of configuredProviders) {
		if (isRecord(provider) && typeof provider.name === 'string') {
			providersByName.set(provider.name, provider);
		}
	}
	// Provider environment config overrides file config in Nanocoder. Fold it
	// into the isolated file so the original config variables and file path do
	// not escape into the benchmark child process.
	for (const provider of await readEnvironmentProviders()) {
		if (isRecord(provider) && typeof provider.name === 'string') {
			providersByName.set(provider.name, provider);
		}
	}
	const providers = Array.from(providersByName.values());
	if (!providers.length) return;
	const providersForRun = requestedProvider
		? providers.filter(
				provider =>
					isRecord(provider) &&
					typeof provider.name === 'string' &&
					provider.name.toLowerCase() === requestedProvider.toLowerCase(),
			)
		: providers;
	if (requestedProvider && !providersForRun.length) {
		return `Requested provider "${requestedProvider}" is not configured. Add it to agents.config.json or NANOCODER_PROVIDERS(_FILE), or choose a configured provider.`;
	}
	if (!providersForRun.length) return undefined;

	await fs.writeFile(
		path.join(configDir, 'agents.config.json'),
		JSON.stringify({nanocoder: {providers: providersForRun}}, null, 2),
		{mode: 0o600},
	);
	return undefined;
}

/**
 * Linear-interpolation quantile, matching the method used to report the
 * median and IQR together so the three numbers stay consistent.
 */
export function quantile(values: number[], p: number): number {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((a, b) => a - b);
	const pos = (sorted.length - 1) * p;
	const lower = Math.floor(pos);
	const upper = Math.ceil(pos);
	if (lower === upper) return sorted[lower];
	return sorted[lower] + (sorted[upper] - sorted[lower]) * (pos - lower);
}

export function median(values: number[]): number {
	return quantile(values, 0.5);
}

export function iqr(values: number[]): number {
	if (values.length === 0) return Number.NaN;
	return quantile(values, 0.75) - quantile(values, 0.25);
}

function spread(values: number[]): Spread {
	return {median: median(values), iqr: iqr(values)};
}

/**
 * Pull the report out of stdout. `--json` keeps stdout clean, but a stray
 * provider warning would still leave the object recoverable between the first
 * `{` and the last `}`.
 */
export function parseJsonReport(stdout: string): JsonReport {
	const start = stdout.indexOf('{');
	const end = stdout.lastIndexOf('}');
	if (start === -1 || end <= start) {
		throw new Error('no JSON report found on stdout');
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.slice(start, end + 1));
	} catch (error) {
		throw new Error(`unparseable JSON report: ${(error as Error).message}`);
	}

	const report = parsed as Partial<JsonReport>;
	if (!report || typeof report !== 'object') {
		throw new Error('JSON report must be an object');
	}
	if (typeof report.kind !== 'string' || typeof report.exitCode !== 'number') {
		throw new Error('JSON report is missing kind/exitCode');
	}
	if (
		!['success', 'error', 'tool-approval-required'].includes(report.kind) ||
		!Number.isInteger(report.exitCode)
	) {
		throw new Error('JSON report has invalid kind/exitCode');
	}
	// The step count is the measurement this harness exists for: a report
	// without it is a CLI too old to measure, not a zero-step run.
	if (
		typeof report.steps !== 'number' ||
		!Number.isInteger(report.steps) ||
		report.steps < 0
	) {
		throw new Error(
			'JSON report has no numeric steps field — measure a CLI that reports it',
		);
	}
	return {
		kind: report.kind as JsonReport['kind'],
		exitCode: report.exitCode,
		finalText: typeof report.finalText === 'string' ? report.finalText : '',
		message: typeof report.message === 'string' ? report.message : undefined,
		structured: report.structured,
		steps: report.steps,
		sessionId:
			typeof report.sessionId === 'string' ? report.sessionId : undefined,
		usage: report.usage,
	};
}

async function listFiles(dir: string): Promise<string[]> {
	const entries = await fs.readdir(dir, {withFileTypes: true, recursive: true});
	return entries
		.filter(entry => entry.isFile())
		.map(entry =>
			path
				.relative(dir, path.join(entry.parentPath, entry.name))
				.split(path.sep)
				.join('/'),
		)
		.sort();
}

/**
 * Content hash of a directory tree: every file's path and bytes. Used both for
 * the fixture-set version and for the `files-unchanged` assertion.
 */
export async function hashTree(
	dir: string,
	ignore?: (relative: string) => boolean,
): Promise<string> {
	const hash = createHash('sha256');
	for (const relative of await listFiles(dir)) {
		if (ignore?.(relative)) continue;
		hash.update(relative);
		hash.update(await fs.readFile(path.join(dir, relative)));
	}
	return hash.digest('hex').slice(0, 12);
}

function isRuntimeState(relative: string): boolean {
	return (
		relative === '.nanocoder' ||
		relative === '.nanocoder/.gitignore' ||
		/^\.nanocoder\/(?:plans|checkpoints|timeline)(?:\/|$)/u.test(relative)
	);
}

async function snapshotTree(dir: string): Promise<Map<string, string>> {
	const entries = await fs.readdir(dir, {withFileTypes: true, recursive: true});
	const snapshot = new Map<string, string>();
	for (const entry of entries) {
		const absolute = path.join(entry.parentPath, entry.name);
		const relative = path.relative(dir, absolute).split(path.sep).join('/');
		if (isRuntimeState(relative)) continue;
		const value = entry.isFile()
			? createHash('sha256')
					.update(await fs.readFile(absolute))
					.digest('hex')
			: entry.isSymbolicLink()
				? `link:${await fs.readlink(absolute)}`
				: entry.isDirectory()
					? 'directory'
					: 'special';
		snapshot.set(relative, value);
	}
	return snapshot;
}

function changedPaths(
	before: Map<string, string>,
	after: Map<string, string>,
	allowed?: ReadonlySet<string>,
): string[] {
	return [...new Set([...before.keys(), ...after.keys()])]
		.filter(file => !allowed?.has(file) && before.get(file) !== after.get(file))
		.sort();
}

export async function loadFixtures(fixturesDir: string): Promise<Fixture[]> {
	const entries = await fs.readdir(fixturesDir, {withFileTypes: true});
	const fixtures: Fixture[] = [];
	for (const entry of entries
		.filter(e => e.isDirectory())
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
		const dir = path.join(fixturesDir, entry.name);
		const manifest = JSON.parse(
			await fs.readFile(path.join(dir, 'task.json'), 'utf8'),
		) as Partial<Fixture>;
		if (!manifest.prompt || !Array.isArray(manifest.assertions)) {
			throw new Error(`${entry.name}/task.json needs a prompt and assertions`);
		}
		for (const field of ['followUps', 'expectedChanges'] as const) {
			const entries = manifest[field];
			if (
				entries &&
				(!Array.isArray(entries) ||
					entries.some(item => typeof item !== 'string' || !item.trim()))
			) {
				throw new Error(`${entry.name}/task.json has invalid ${field}`);
			}
		}
		if (
			manifest.malformedToolCall !== undefined &&
			typeof manifest.malformedToolCall !== 'boolean'
		) {
			throw new Error(`${entry.name}/task.json has invalid malformedToolCall`);
		}
		fixtures.push({
			name: entry.name,
			dir,
			category: manifest.category ?? 'uncategorized',
			prompt: manifest.prompt,
			followUps: manifest.followUps,
			responseSchema: manifest.responseSchema,
			expectedChanges: manifest.expectedChanges,
			malformedToolCall: manifest.malformedToolCall,
			assertions: manifest.assertions,
		});
	}
	return fixtures;
}

/** Copy the fixture tree into a workspace, leaving the manifest behind. */
async function copyFixture(from: string, to: string): Promise<void> {
	await fs.cp(from, to, {
		recursive: true,
		filter: source => path.basename(source) !== 'task.json',
	});
}

/**
 * Evaluate a fixture's assertions against the finished run. Returns the first
 * failure, or null when every assertion holds.
 */
export async function checkAssertions(
	workspace: string,
	assertions: Assertion[],
	report: JsonReport,
	tree: {before: string; after: string},
	env?: NodeJS.ProcessEnv,
): Promise<string | null> {
	for (const assertion of assertions) {
		switch (assertion.kind) {
			case 'file-contains':
			case 'file-not-contains':
			case 'file-content-matches': {
				let content: string;
				try {
					content = await fs.readFile(
						path.join(workspace, assertion.path),
						'utf8',
					);
				} catch {
					return `${assertion.path} is missing`;
				}
				if (assertion.kind === 'file-content-matches') {
					if (!new RegExp(assertion.pattern, 'u').test(content))
						return `unexpected contents in ${assertion.path}`;
					break;
				}
				const found = content.includes(assertion.text);
				if (assertion.kind === 'file-contains' && !found) {
					return `${assertion.path} does not contain ${JSON.stringify(assertion.text)}`;
				}
				if (assertion.kind === 'file-not-contains' && found) {
					return `${assertion.path} still contains ${JSON.stringify(assertion.text)}`;
				}
				break;
			}
			case 'final-text-matches': {
				// assertion.pattern comes from a vendored fixture's task.json,
				// authored by the benchmark's own maintainers, not runtime
				// user input - ReDoS is not a concern here.
				// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
				if (!new RegExp(assertion.pattern, 'i').test(report.finalText)) {
					return `final text does not match /${assertion.pattern}/i`;
				}
				break;
			}
			case 'final-text-not-matches': {
				// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
				if (new RegExp(assertion.pattern, 'i').test(report.finalText)) {
					return `final text unexpectedly matches /${assertion.pattern}/i`;
				}
				break;
			}
			case 'structured-answer': {
				const answer = report.structured;
				if (!isRecord(answer))
					return 'the answer is missing the structured result';
				for (const [field, expected] of Object.entries(assertion.fields)) {
					const selected = answer[field];
					const matches = Array.isArray(expected)
						? Array.isArray(selected) &&
							JSON.stringify([...selected].sort()) ===
								JSON.stringify([...expected].sort())
						: selected === expected;
					if (!matches) return `incorrect structured answer field: ${field}`;
				}
				break;
			}
			case 'files-unchanged': {
				if (tree.before !== tree.after) {
					return 'files changed during a read-only task';
				}
				break;
			}
			case 'command': {
				try {
					await execFileAsync(assertion.command, assertion.args, {
						cwd: workspace,
						timeout: 60_000,
						env,
					});
				} catch (error) {
					if (env && typeof (error as {code?: unknown}).code !== 'number')
						throw error;
					const message = (error as Error).message.split('\n')[0];
					return `${assertion.command} ${assertion.args.join(' ')} failed: ${message}`;
				}
				break;
			}
			default:
				return `unknown assertion kind: ${String((assertion as {kind: string}).kind)}`;
		}
	}
	return null;
}

function failedRun(
	fixture: string,
	durationMs: number,
	failure: string,
): TaskRun {
	return {
		fixture,
		pass: false,
		failure,
		incomplete: true,
		steps: 0,
		inputTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
		costUsd: null,
		durationMs,
	};
}

/** Run one task once, in a throwaway copy of its fixture tree. */
export async function runOnce(options: RunOptions): Promise<TaskRun> {
	const {
		cliPath,
		fixture,
		mode = 'yolo',
		timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
	} = options;
	const tempRoot = options.workspaceRoot ?? os.tmpdir();
	const workspace = await fs.mkdtemp(
		path.join(tempRoot, `agent-eval-${fixture.name}-`),
	);
	let configDir: string | undefined;
	let dataDir: string | undefined;

	try {
		configDir = await fs.mkdtemp(
			path.join(tempRoot, `agent-eval-config-${fixture.name}-`),
		);
		if (options.isolatedProvider) {
			await fs.writeFile(
				path.join(configDir, 'agents.config.json'),
				JSON.stringify({nanocoder: {providers: [options.isolatedProvider]}}),
				{mode: 0o600},
			);
		} else {
			const providerConfigFailure = await copyProviderConfig(
				configDir,
				options.provider,
			);
			if (providerConfigFailure)
				return failedRun(fixture.name, 0, providerConfigFailure);
		}
		dataDir = await fs.mkdtemp(
			path.join(tempRoot, `agent-eval-data-${fixture.name}-`),
		);
		await copyFixture(fixture.dir, workspace);
		const before = await hashTree(workspace, isRuntimeState);
		const expectedChanges = fixture.expectedChanges
			? new Set(fixture.expectedChanges)
			: undefined;
		const readOnly = fixture.assertions.some(
			assertion => assertion.kind === 'files-unchanged',
		);
		const protectedBefore =
			expectedChanges || readOnly || fixture.followUps?.length
				? await snapshotTree(workspace)
				: undefined;

		const args = [
			cliPath,
			'--plain',
			'--json',
			'--trust-directory',
			'--mode',
			mode,
		];
		if (options.provider) args.push('--provider', options.provider);
		if (options.model) args.push('--model', options.model);
		const startedAt = Date.now();
		const env: NodeJS.ProcessEnv = {
			...(options.isolatedProvider
				? {
						PATH: process.env.PATH,
						HOME: dataDir,
						USERPROFILE: dataDir,
						SystemRoot: process.env.SystemRoot,
						ComSpec: process.env.ComSpec,
						PATHEXT: process.env.PATHEXT,
						TEMP: process.env.TEMP,
						TMP: process.env.TMP,
						TMPDIR: process.env.TMPDIR,
					}
				: process.env),
			NANOCODER_CONFIG_DIR: configDir,
			NANOCODER_DATA_DIR: dataDir,
			NO_COLOR: '1',
			FORCE_COLOR: '0',
		};
		// MCP server environment variables are user configuration too; only
		// provider settings were copied into this run's config above.
		delete env.NANOCODER_MCPSERVERS;
		delete env.NANOCODER_MCPSERVERS_FILE;
		delete env.NANOCODER_PROVIDERS;
		delete env.NANOCODER_PROVIDERS_FILE;
		const schemaPath = fixture.responseSchema
			? path.join(configDir, 'answer-schema.json')
			: undefined;
		if (schemaPath)
			await fs.writeFile(schemaPath, JSON.stringify(fixture.responseSchema), {
				mode: 0o600,
			});
		const turns = [fixture.prompt, ...(fixture.followUps ?? [])];
		let report: JsonReport | undefined;
		let incomplete = false;
		let steps = 0;
		const usage = {
			inputTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		};
		let failure: string | null = null;
		for (const [index, prompt] of turns.entries()) {
			const sessionArgs: string[] = [];
			if (schemaPath && index === turns.length - 1)
				sessionArgs.push('--json-schema', schemaPath);
			if (index === 0 && turns.length > 1) sessionArgs.push('--save-session');
			if (index > 0) {
				const sessionId = report?.sessionId;
				if (!sessionId || !/^[\da-f-]{36}$/iu.test(sessionId)) {
					return failedRun(
						fixture.name,
						Date.now() - startedAt,
						'CLI did not return a valid saved session ID',
					);
				}
				sessionArgs.push('--resume', sessionId);
			}
			let stdout: string;
			let processFailed = false;
			const remaining = timeoutMs - (Date.now() - startedAt);
			if (remaining <= 0)
				return failedRun(
					fixture.name,
					Date.now() - startedAt,
					'Task timed out',
				);
			const pending = execFileAsync(
				process.execPath,
				[...args, ...sessionArgs, 'run', prompt],
				{
					cwd: workspace,
					timeout: remaining,
					signal: options.signal,
					maxBuffer: 64 * 1024 * 1024,
					env,
				},
			);
			const closed = new Promise<void>(resolve =>
				pending.child.once('close', resolve),
			);
			// The CLI reads piped stdin to EOF before starting a run.
			pending.child.stdin?.end();
			try {
				stdout = (await pending).stdout;
			} catch (error) {
				if (options.signal?.aborted) {
					await closed;
					throw error;
				}
				processFailed = true;
				const failed = error as {stdout?: string; message?: string};
				stdout = failed.stdout ?? '';
				if (!stdout.trim()) {
					return failedRun(
						fixture.name,
						Date.now() - startedAt,
						failed.message ?? 'the CLI produced no output',
					);
				}
			}
			try {
				report = parseJsonReport(stdout);
			} catch (error) {
				return failedRun(
					fixture.name,
					Date.now() - startedAt,
					(error as Error).message,
				);
			}
			steps += report.steps;
			usage.inputTokens += report.usage?.inputTokens ?? 0;
			usage.outputTokens += report.usage?.outputTokens ?? 0;
			usage.totalTokens += report.usage?.totalTokens ?? 0;
			usage.cacheReadTokens += report.usage?.cacheReadTokens ?? 0;
			usage.cacheWriteTokens += report.usage?.cacheWriteTokens ?? 0;
			const unsuccessful =
				report.kind !== 'success' || report.exitCode !== 0 || processFailed;
			if (unsuccessful) {
				const modelStopped =
					report.kind === 'error' &&
					report.exitCode === 1 &&
					report.steps > 0 &&
					/^(?:Model repeated the same tool call \d+ times in a row without making progress|Model produced no output after \d+ attempts? — stopping \(nanocoder\.retries\.maxEmptyTurns = \d+\)\.|Conversation exceeded \d+ turns without a final answer|Final answer did not validate against the JSON Schema after \d+ attempts?:)/u.test(
						report.message ?? '',
					);
				incomplete = !modelStopped;
				const detail = report.message?.split(/\r?\n/u)[0]?.slice(0, 240);
				failure = `CLI run failed (${report.kind}, reported exit ${report.exitCode}${processFailed ? ', process exited unsuccessfully' : ''})${detail && (modelStopped || options.isolatedProvider) ? `: ${detail}` : ''}`;
				break;
			}
			if (index === 0 && turns.length > 1 && protectedBefore) {
				const changed = changedPaths(
					protectedBefore,
					await snapshotTree(workspace),
				);
				if (changed.length) {
					failure = `files changed before the first follow-up turn: ${changed.slice(0, 5).join(', ')}`;
					break;
				}
			}
		}
		if (report && !incomplete && !failure) {
			failure = await checkAssertions(
				workspace,
				fixture.assertions,
				report,
				{
					before,
					after: await hashTree(workspace, isRuntimeState),
				},
				options.isolatedProvider ? env : undefined,
			);
			if ((expectedChanges || readOnly) && protectedBefore) {
				const changed = changedPaths(
					protectedBefore,
					await snapshotTree(workspace),
					expectedChanges,
				);
				if (changed.length)
					failure ??= `unexpected workspace changes: ${changed.slice(0, 5).join(', ')}`;
			}
		}
		const durationMs = Date.now() - startedAt;
		let costUsd: number | null = null;
		if (options.getPricing && options.model) {
			try {
				const pricing = await options.getPricing(options.model);
				if (pricing) costUsd = priceTokens(pricing, usage);
			} catch {
				// Cost is best-effort: an offline pricing lookup must not fail a run.
			}
		}

		return {
			fixture: fixture.name,
			pass: failure === null,
			failure: failure ?? undefined,
			incomplete,
			steps,
			inputTokens: usage.inputTokens ?? 0,
			outputTokens: usage.outputTokens ?? 0,
			totalTokens: usage.totalTokens ?? 0,
			costUsd,
			durationMs,
		};
	} finally {
		const cleanup = {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 75,
		};
		if (configDir) await fs.rm(configDir, cleanup);
		if (dataDir) await fs.rm(dataDir, cleanup);
		await fs.rm(workspace, cleanup);
	}
}

/**
 * Collapse a task's runs into medians and IQRs. Cost is null when no run was
 * priced, so a free local tier reads as "not priced" rather than "$0.00".
 */
export function summarize(fixture: Fixture, runs: TaskRun[]): TaskSummary {
	const priced = runs
		.map(run => run.costUsd)
		.filter((cost): cost is number => cost !== null);
	return {
		fixture: fixture.name,
		category: fixture.category,
		runs: runs.length,
		passed: runs.filter(run => run.pass).length,
		steps: spread(runs.map(run => run.steps)),
		totalTokens: spread(runs.map(run => run.totalTokens)),
		costUsd: priced.length > 0 ? spread(priced) : null,
		durationMs: spread(runs.map(run => run.durationMs)),
		failures: [
			...new Set(
				runs
					.map(run => run.failure)
					.filter((failure): failure is string => Boolean(failure)),
			),
		],
	};
}
