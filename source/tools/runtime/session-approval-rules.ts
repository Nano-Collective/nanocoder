/**
 * "Don't ask again this session" approvals, granted from the approval prompt.
 *
 * Rules live in memory only: never written to config, never saved with the
 * session. They belong to the conversation they were granted in, so `/clear`,
 * `/resume` and `/fork` drop them. Stored as a session value, so the TUI has
 * one set and each ACP session has its own.
 *
 * A rule is deliberately narrow. For `execute_bash` it is the exact command,
 * which needs no shell parsing and cannot cover anything the user did not see.
 * For a file tool it is the tool inside one folder (the parent of the file the
 * call touched, and everything below it). For any other tool it is the tool
 * name, so it covers every later call to that tool, whatever its arguments.
 * Calls a tool flags irreversible (deletes, overwrites) keep asking.
 * `resolveToolApproval` decides where a rule sits relative to the other
 * approval rules.
 */

import {dirname, relative, resolve} from 'node:path';
import {defineSessionValue} from '@/services/session-context';
import {getProjectRoot, getSessionCwd} from '@/services/session-cwd';
import {
	isFileMutationTool,
	isIrreversibleToolCall,
	targetsGitInternalPath,
} from '@/tools/runtime/tool-approval';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import {isPathInside, realResolvedPrefix} from '@/utils/fs/path-validation';

export type SessionApprovalRule =
	| {kind: 'tool'; toolName: string}
	/** A file tool, for paths inside `dir` (absolute, symlinks resolved). */
	| {kind: 'tool-in-dir'; toolName: string; dir: string}
	| {kind: 'bash-command'; command: string};

const BASH_TOOL = 'execute_bash';

const sessionApprovalRules =
	defineSessionValue<readonly SessionApprovalRule[]>();

export function getSessionApprovalRules(): readonly SessionApprovalRule[] {
	return sessionApprovalRules.get() ?? [];
}

export function addSessionApprovalRule(rule: SessionApprovalRule): void {
	const current = getSessionApprovalRules();
	if (current.some(existing => sameRule(existing, rule))) return;
	sessionApprovalRules.set([...current, rule]);
}

/**
 * Removes the rule at `index` (0-based, in the order they were granted) and
 * returns it, or undefined when there is no rule there.
 */
export function revokeSessionApprovalRule(
	index: number,
): SessionApprovalRule | undefined {
	const current = getSessionApprovalRules();
	if (!Number.isInteger(index)) return undefined;
	const rule = current[index];
	if (rule === undefined) return undefined;
	sessionApprovalRules.set(current.filter((_, at) => at !== index));
	return rule;
}

export function clearSessionApprovalRules(): void {
	sessionApprovalRules.reset();
}

/**
 * How a rule reads to the user: the command for bash, the tool (and its folder)
 * otherwise.
 */
export function formatSessionApprovalRule(rule: SessionApprovalRule): string {
	if (rule.kind === 'bash-command') return rule.command;
	if (rule.kind === 'tool') return rule.toolName;
	const fromRoot = relative(realResolvedPrefix(getProjectRoot()), rule.dir);
	return `${rule.toolName} in ${fromRoot === '' ? '.' : fromRoot}/`;
}

interface SuggestContext {
	/** The prompt is up because the model read external content. */
	escalated: boolean;
	/** The call changes files the primary project's checkpoints cannot restore. */
	outsideCheckpoint: boolean;
	/** The tool is registered, so its name means what the rule will say. */
	knownTool: boolean;
}

/**
 * The rule "don't ask again" would add for this call, or undefined when the
 * option must not be offered: an escalated prompt, a change outside the
 * project, an irreversible call, or a bash command that is empty or spans
 * several lines.
 */
export function suggestSessionApprovalRule(
	toolName: string,
	rawArguments: unknown,
	ctx: SuggestContext,
): SessionApprovalRule | undefined {
	if (!ctx.knownTool || ctx.escalated || ctx.outsideCheckpoint) {
		return undefined;
	}
	if (isIrreversibleToolCall(toolName, rawArguments)) return undefined;
	if (toolName === BASH_TOOL) {
		const command = bashCommand(rawArguments);
		return command === undefined ? undefined : {kind: 'bash-command', command};
	}
	if (isFileMutationTool(toolName)) {
		const paths = filePaths(rawArguments);
		if (paths === undefined) return undefined;
		const dir = dirname(paths[0]);
		return paths.every(path => isPathInside(path, dir))
			? {kind: 'tool-in-dir', toolName, dir}
			: undefined;
	}
	return {kind: 'tool', toolName};
}

/**
 * Whether a rule covers this call. Never true for an irreversible call. The
 * caller also keeps changes outside the primary project out: that check lives
 * in approval-policy, which imports this module.
 */
export function sessionRulesCover(
	rules: readonly SessionApprovalRule[],
	toolName: string,
	rawArguments: unknown,
): boolean {
	if (rules.length === 0) return false;
	if (isIrreversibleToolCall(toolName, rawArguments)) return false;
	if (toolName === BASH_TOOL) {
		const command = bashCommand(rawArguments);
		return (
			command !== undefined &&
			rules.some(
				rule => rule.kind === 'bash-command' && rule.command === command,
			)
		);
	}
	if (isFileMutationTool(toolName)) {
		const paths = filePaths(rawArguments);
		return (
			paths !== undefined &&
			rules.some(
				rule =>
					rule.kind === 'tool-in-dir' &&
					rule.toolName === toolName &&
					paths.every(path => isPathInside(path, rule.dir)),
			)
		);
	}
	return rules.some(rule => rule.kind === 'tool' && rule.toolName === toolName);
}

function sameRule(a: SessionApprovalRule, b: SessionApprovalRule): boolean {
	if (a.kind === 'bash-command' && b.kind === 'bash-command') {
		return a.command === b.command;
	}
	if (a.kind === 'tool' && b.kind === 'tool') {
		return a.toolName === b.toolName;
	}
	if (a.kind === 'tool-in-dir' && b.kind === 'tool-in-dir') {
		return a.toolName === b.toolName && a.dir === b.dir;
	}
	return false;
}

/** The command, trimmed, when it is a non-empty single line. */
function bashCommand(rawArguments: unknown): string | undefined {
	try {
		const {command} = parseToolArguments<{command?: unknown}>(rawArguments, {
			strict: true,
		});
		if (typeof command !== 'string') return undefined;
		const trimmed = command.trim();
		return trimmed !== '' && !/[\r\n]/.test(trimmed) ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resolve paths eligible for a folder approval. Git internals always need
 * their own approval, even when the grant covers the repository root.
 */
function filePaths(rawArguments: unknown): string[] | undefined {
	try {
		const args = parseToolArguments<{path?: unknown; destination?: unknown}>(
			rawArguments,
			{strict: true},
		);
		if (targetsGitInternalPath(args)) return undefined;
		const named = [args.path, args.destination].filter(
			(value): value is string => typeof value === 'string' && value !== '',
		);
		if (named.length === 0) return undefined;
		return named.map(path =>
			realResolvedPrefix(resolve(getSessionCwd(), path)),
		);
	} catch {
		return undefined;
	}
}
