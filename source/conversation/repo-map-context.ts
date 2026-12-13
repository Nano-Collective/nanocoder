import {getAppConfig} from '@/config/index';
import {getModelContextLimit, getSessionContextLimit} from '@/models/index';
import type {ModelContextLimitOptions} from '@/models/models-dev-client';
import type {RepoMap} from '@/repo-map/index';
import {buildRepoMap, DEFAULT_REPO_MAP_TOKENS} from '@/repo-map/index';
import {defineSessionValue} from '@/services/session-context';
import {getProjectRoot} from '@/services/session-cwd';
import {getLogger} from '@/utils/logging';
import {estimateTokens} from '@/utils/token-calculator';

/**
 * The ranked repository map (`/repomap`) as a system prompt section, opt in
 * with `nanocoder.repoMap.enabled`. The scan starts with the session and its
 * result is frozen per project root, so the section is byte-identical on
 * every turn and the prompt-cache prefix survives.
 */

/** Share of the context window the map may take, whatever `maxTokens` says. */
const REPO_MAP_CONTEXT_SHARE = 0.03;
/** A scan still running after this long is left out of the session. */
const REPO_MAP_SCAN_TIMEOUT_MS = 3000;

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

interface FrozenRepoMap {
	root: string;
	section: string;
	state: RepoMapState;
}

const frozen = defineSessionValue<FrozenRepoMap>();
// A scan's outcome: the map, the error it failed with, or null when it ran
// out of time. The promise never rejects, so a scan nobody waits for (the
// session ended first) cannot surface as an unhandled rejection.
type ScanOutcome = {map: RepoMap} | {error: unknown} | null;

const pendingScan = defineSessionValue<{
	root: string;
	scan: Promise<ScanOutcome>;
}>();

// Bumped whenever a section is frozen, so a prompt memoized before the scan
// finished (the TUI's) knows to rebuild once.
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

function freeze(entry: FrozenRepoMap): void {
	frozen.set(entry);
	version++;
	for (const listener of listeners) listener();
}

/**
 * Start scanning the project root in the background, if the map is enabled
 * and this root has no scan yet. Returns at once; `prepareRepoMapSection`
 * waits for the result.
 */
export function startRepoMapScan(
	timeoutMs: number = REPO_MAP_SCAN_TIMEOUT_MS,
): void {
	const settings = getRepoMapSettings();
	if (!settings.enabled) return;
	const root = getProjectRoot();
	if (frozen.get()?.root === root || pendingScan.get()?.root === root) return;

	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>(resolve => {
		timer = setTimeout(() => resolve(null), timeoutMs);
		timer.unref?.();
	});
	// The scan reads at most maxTokens; the context-window clamp is applied
	// when the section is formatted, once the model is known.
	const build: Promise<ScanOutcome> = buildRepoMap(root, {
		maxTokens: settings.maxTokens,
	}).then(
		map => ({map}),
		(error: unknown) => ({error}),
	);
	const scan = Promise.race([build, timeout]).finally(() => {
		if (timer) clearTimeout(timer);
	});
	pendingScan.set({root, scan});
}

/**
 * Wait for the scan of the project root and freeze its section for the
 * session. A scan that fails or outlives REPO_MAP_SCAN_TIMEOUT_MS freezes an
 * empty section and logs once. Does nothing when the map is off or already
 * frozen for this root.
 */
export async function prepareRepoMapSection(scope: {
	provider?: string;
	model?: string;
	providerConfig?: ModelContextLimitOptions['providerConfig'];
}): Promise<void> {
	const settings = getRepoMapSettings();
	if (!settings.enabled) return;
	const root = getProjectRoot();
	if (frozen.get()?.root === root) return;

	startRepoMapScan();
	const pending = pendingScan.get();
	if (!pending || pending.root !== root) return;

	const outcome = await pending.scan;
	// Another caller for the same root may have frozen it while this one waited.
	if (frozen.get()?.root === root) return;
	if (!outcome) {
		getLogger().warn(
			'Repository map left out of the prompt: the scan did not finish in time',
		);
		freeze({
			root,
			section: '',
			state: {state: 'failed', reason: 'scan timed out'},
		});
		return;
	}
	if ('error' in outcome) {
		getLogger().warn(
			`Repository map left out of the prompt: the scan failed (${String(outcome.error)})`,
		);
		freeze({
			root,
			section: '',
			state: {state: 'failed', reason: 'scan failed'},
		});
		return;
	}
	const {map} = outcome;

	let contextLimit = getSessionContextLimit({
		provider: scope.provider,
		model: scope.model,
	});
	if (contextLimit === null && scope.model) {
		try {
			contextLimit = await getModelContextLimit(scope.model, {
				providerConfig: scope.providerConfig,
			});
		} catch {
			contextLimit = null;
		}
	}
	if (frozen.get()?.root === root) return;

	const {section, files} = formatRepoMapSection(
		map,
		repoMapTokenBudget(settings.maxTokens, contextLimit),
	);
	freeze({
		root,
		section,
		state: section
			? {state: 'included', files, tokens: estimateTokens(section)}
			: {state: 'empty'},
	});
}

/**
 * The frozen section for the current project root, or '' when the map is
 * off or its scan has not been prepared.
 */
export function getRepoMapSection(): string {
	if (!getRepoMapSettings().enabled) return '';
	const entry = frozen.get();
	return entry && entry.root === getProjectRoot() ? entry.section : '';
}

/** Whether the map is in the prompt, for `/status`. */
export function getRepoMapState(): RepoMapState {
	if (!getRepoMapSettings().enabled) return {state: 'off'};
	const entry = frozen.get();
	return entry && entry.root === getProjectRoot()
		? entry.state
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
