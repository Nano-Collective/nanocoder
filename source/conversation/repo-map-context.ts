import {getAppConfig} from '@/config/index';
import {getModelContextLimit} from '@/models/index';
import type {ModelContextLimitOptions} from '@/models/models-dev-client';
import type {RepoMap} from '@/repo-map/index';
import {buildRepoMap} from '@/repo-map/index';
import {defineSessionValue} from '@/services/session-context';
import {getProjectRoot} from '@/services/session-cwd';
import {DEFAULT_REPO_MAP_TOKENS} from '@/types/config';
import {getLogger} from '@/utils/logging';
import {estimateTokens} from '@/utils/token-calculator';

/**
 * The ranked repository map (`/repomap`) as a system prompt section, opt in
 * with `nanocoder.repoMap.enabled`. The scan starts with the session and runs
 * once per project root. Its section is formatted once per model, so the
 * prompt is byte-identical on every turn and the prompt-cache prefix survives.
 */

/** Share of the context window the map may take, whatever `maxTokens` says. */
const REPO_MAP_CONTEXT_SHARE = 0.03;
/**
 * How long startup waits for the scan and the context-window lookup
 * together; a scan still running then is aborted and left out.
 */
const REPO_MAP_DEADLINE_MS = 3000;

const HEADER = '## REPOSITORY MAP';
const NOTE =
	'A ranked overview of the files in this repository and the main symbols each defines, taken at session start. It can be incomplete or out of date: read a file before you edit it.';

export interface RepoMapSettings {
	enabled: boolean;
	maxTokens: number;
}

export type RepoMapState =
	| {state: 'off'}
	| {state: 'pending'}
	| {state: 'waiting'}
	| {state: 'included'; files: number; tokens: number}
	| {state: 'empty'}
	| {state: 'failed'; reason: string};

/** `nanocoder.repoMap` with its defaults filled in. */
export function getRepoMapSettings(): RepoMapSettings {
	const configured = getAppConfig().repoMap;
	return {
		enabled: configured?.enabled === true,
		maxTokens: configured?.maxTokens ?? DEFAULT_REPO_MAP_TOKENS,
	};
}

/**
 * The token budget for the section: `maxTokens`, clamped to
 * REPO_MAP_CONTEXT_SHARE of the context window when the window is known.
 */
export function repoMapTokenBudget(
	maxTokens: number,
	contextLimit: number | null,
): number {
	if (contextLimit === null || contextLimit <= 0) return maxTokens;
	return Math.min(maxTokens, Math.floor(contextLimit * REPO_MAP_CONTEXT_SHARE));
}

/**
 * Format a map as the prompt section, keeping the highest-ranked files that
 * fit in `budget` tokens. `section` is '' when no file fits.
 */
export function formatRepoMapSection(
	map: RepoMap,
	budget: number,
): {section: string; files: number} {
	const lines: string[] = [];
	let used = estimateTokens(`${HEADER}\n\n${NOTE}\n\n`);
	for (const file of map.files) {
		const line = `${file.path}: ${file.symbols.join(', ')}`;
		const cost = estimateTokens(`${line}\n`);
		if (used + cost > budget) break;
		used += cost;
		lines.push(line);
	}
	if (lines.length === 0) return {section: '', files: 0};
	return {
		section: `${HEADER}\n\n${NOTE}\n\n${lines.join('\n')}`,
		files: lines.length,
	};
}

// The scan of one project root. Its raw map is kept rather than a formatted
// section, so a model with a different context window gets its own clamp.
type ScanOutcome = {map: RepoMap} | {error: unknown} | {timedOut: true};

interface RepoMapScan {
	root: string;
	/** Startup waits for the scan and the context-window lookup until then. */
	deadline: number;
	/** Never rejects, so a scan nobody waits for cannot surface as an unhandled rejection. */
	outcome: Promise<ScanOutcome>;
	settled: boolean;
	failureLogged: boolean;
}

interface PreparedSection {
	section: string;
	state: RepoMapState;
}

const scanValue = defineSessionValue<RepoMapScan>();
// Sections formatted for this root so far, by model, and the one in use. A
// model's section is formatted once, so the prompt stays byte-identical for
// as long as the model does.
const prepared = defineSessionValue<{
	root: string;
	byModel: Map<string, PreparedSection>;
	current: PreparedSection;
}>();
// The model most recently asked for. A slower lookup for a model the session
// has already switched away from is kept, but does not become current.
const requestedModel = defineSessionValue<string>();

// TUI only: bumped whenever the section in use changes, so the prompt the TUI
// memoizes is rebuilt once to carry it. The plain and MCP paths wait for
// prepareRepoMapSection before they build a prompt instead.
let version = 0;
const listeners = new Set<() => void>();

export function subscribeRepoMapSection(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getRepoMapSectionVersion(): number {
	return version;
}

function use(root: string, model: string, entry: PreparedSection): void {
	const current = prepared.get();
	const byModel = current?.root === root ? current.byModel : new Map();
	// Two callers for the same model may race; the first one's section wins.
	const kept = byModel.get(model) ?? entry;
	byModel.set(model, kept);
	const sameRoot = current?.root === root;
	if (sameRoot && current.current === kept) return;
	if (sameRoot && requestedModel.get() !== model) return;
	prepared.set({root, byModel, current: kept});
	version++;
	for (const listener of listeners) listener();
}

/**
 * Start scanning the project root in the background, if the map is enabled
 * and this root has no scan yet. Returns at once; `prepareRepoMapSection`
 * waits for the result. A scan still running at the deadline is aborted.
 */
export function startRepoMapScan(
	deadlineMs: number = REPO_MAP_DEADLINE_MS,
): void {
	const settings = getRepoMapSettings();
	if (!settings.enabled) return;
	const root = getProjectRoot();
	if (scanValue.get()?.root === root) return;

	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<ScanOutcome>(resolve => {
		timer = setTimeout(() => {
			controller.abort();
			resolve({timedOut: true});
		}, deadlineMs);
		timer.unref?.();
	});
	// The map is built to `maxTokens`; the context-window clamp is applied
	// per model when the section is formatted.
	const build: Promise<ScanOutcome> = buildRepoMap(root, {
		maxTokens: settings.maxTokens,
		signal: controller.signal,
	}).then(
		map => ({map}),
		(error: unknown) => ({error}),
	);
	const scan: RepoMapScan = {
		root,
		deadline: Date.now() + deadlineMs,
		outcome: Promise.race([build, timeout]).then(outcome => {
			if (timer) clearTimeout(timer);
			scan.settled = true;
			return outcome;
		}),
		settled: false,
		failureLogged: false,
	};
	scanValue.set(scan);
}

/** The model a section is prepared for. */
export interface RepoMapScope {
	model?: string;
	providerConfig?: ModelContextLimitOptions['providerConfig'];
}

/**
 * The model's context window, or null when it is unknown or the lookup does
 * not answer within `timeoutMs`.
 */
async function lookUpContextLimit(
	scope: RepoMapScope,
	timeoutMs: number,
): Promise<number | null> {
	if (!scope.model) return null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>(resolve => {
		timer = setTimeout(() => resolve(null), Math.max(timeoutMs, 0));
		timer.unref?.();
	});
	try {
		return await Promise.race([
			getModelContextLimit(scope.model, {
				providerConfig: scope.providerConfig,
			}).catch(() => null),
			timeout,
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Wait for the scan of the project root and format its section for `scope`'s
 * model, which the prompt then uses until another model is prepared. The
 * first call waits at most until the scan's deadline (REPO_MAP_DEADLINE_MS
 * from the start of the scan) for the scan and the context-window lookup
 * together; a later call, for a model switch, gives the lookup that long
 * again. A scan that fails or runs out of time leaves the map out and logs
 * once. Does nothing when the map is off.
 */
export async function prepareRepoMapSection(
	scope: RepoMapScope,
): Promise<void> {
	const settings = getRepoMapSettings();
	if (!settings.enabled) return;
	const root = getProjectRoot();
	const model = scope.model ?? '';
	requestedModel.set(model);
	const known = prepared.get();
	const formatted = known?.root === root ? known.byModel.get(model) : null;
	if (formatted) {
		use(root, model, formatted);
		return;
	}

	startRepoMapScan();
	const scan = scanValue.get();
	if (!scan || scan.root !== root) return;

	const outcome = await scan.outcome;
	if ('timedOut' in outcome || 'error' in outcome) {
		if (!scan.failureLogged) {
			scan.failureLogged = true;
			if ('timedOut' in outcome) {
				getLogger().warn(
					'Repository map left out of the prompt: the scan did not finish in time',
				);
			} else {
				getLogger().warn(
					'Repository map left out of the prompt: the scan failed',
					{
						error: outcome.error,
					},
				);
			}
		}
		use(root, model, {
			section: '',
			state: {
				state: 'failed',
				reason: 'timedOut' in outcome ? 'scan timed out' : 'scan failed',
			},
		});
		return;
	}

	const remaining = scan.deadline - Date.now();
	const contextLimit = await lookUpContextLimit(
		scope,
		remaining > 0 ? remaining : REPO_MAP_DEADLINE_MS,
	);
	const {section, files} = formatRepoMapSection(
		outcome.map,
		repoMapTokenBudget(settings.maxTokens, contextLimit),
	);
	use(root, model, {
		section,
		state: section
			? {state: 'included', files, tokens: estimateTokens(section)}
			: {state: 'empty'},
	});
}

/**
 * The section in use for the current project root, or '' when the map is
 * off or no section has been prepared yet.
 */
export function getRepoMapSection(): string {
	if (!getRepoMapSettings().enabled) return '';
	const entry = prepared.get();
	return entry && entry.root === getProjectRoot() ? entry.current.section : '';
}

/** Whether the map is in the prompt, for `/status`. */
export function getRepoMapState(): RepoMapState {
	if (!getRepoMapSettings().enabled) return {state: 'off'};
	const root = getProjectRoot();
	const entry = prepared.get();
	if (entry && entry.root === root) return entry.current.state;
	const scan = scanValue.get();
	return scan && scan.root === root && scan.settled
		? {state: 'waiting'}
		: {state: 'pending'};
}

/**
 * The `/status` line for the map, or null when it is off. Under the nano
 * profile the section is never sent, whatever the scan found.
 */
export function formatRepoMapStatus(
	state: RepoMapState,
	nano: boolean,
): string | null {
	switch (state.state) {
		case 'off':
			return null;
		case 'pending':
			return 'Repository map: scanning';
		case 'waiting':
			return 'Repository map: not sent yet (no model)';
		case 'failed':
			return `Repository map: not sent (${state.reason})`;
		case 'empty':
			return 'Repository map: not sent (no file fits the budget)';
		case 'included':
			return nano
				? 'Repository map: not sent (nano profile)'
				: `Repository map: sent (${state.files} files, ~${state.tokens} tokens)`;
	}
}
