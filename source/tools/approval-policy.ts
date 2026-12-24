import {resolve} from 'node:path';
import {getProjectRoot, getSessionCwd} from '@/services/session-cwd';
import {
	type SessionApprovalRule,
	sessionRulesCover,
} from '@/tools/runtime/session-approval-rules';
import {isFileMutationTool} from '@/tools/runtime/tool-approval';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import type {
	DevelopmentMode,
	ExternalToolSource,
	ToolApprovalPolicy,
} from '@/types/core';
import {isPathInside, realResolvedPrefix} from '@/utils/fs/path-validation';

/**
 * Whether external content is in the model's view this run, and whether the
 * user opted into escalating for it (`nanocoder.untrustedContent.escalate`).
 *
 * The caller supplies both: the presence comes from the request view, the
 * switch from config. Keeping them in the context rather than reading a global
 * is what lets the policy stay a pure function of its inputs.
 */
export interface ExternalContentApproval {
	inContext: boolean;
	escalate: boolean;
}

/**
 * Context for an approval decision. `mode` is always explicit so no code path
 * has to consult a mutable global to learn the current development mode.
 */
export interface ApprovalContext {
	mode: DevelopmentMode;
	/**
	 * Tool names the caller has pre-authorized (the top-level
	 * `nanocoder.alwaysAllow` list). Architect still asks for mutations outside
	 * the primary project because its checkpoints cannot restore them.
	 */
	alwaysAllow?: readonly string[];
	/** Set when the model has read text from outside the workspace. */
	externalContent?: ExternalContentApproval;
	/**
	 * "Don't ask again this session" approvals the user granted from the
	 * prompt. Narrower than `alwaysAllow`: see #3b in `resolveToolApproval`.
	 */
	sessionRules?: readonly SessionApprovalRule[];
}

/** The slice of a tool entry the resolver needs to make its decision. */
export interface ApprovalTarget {
	approval?: ToolApprovalPolicy;
	readOnly?: boolean;
	/** Set on tools whose output comes from outside the workspace. */
	externalSource?: ExternalToolSource;
	/** Opt out for benign state tools (`ask_user`, task/plan bookkeeping). */
	escalateWithExternalContent?: boolean;
}

/**
 * The modes where escalating changes an answer: the two that otherwise waive
 * file edits. `normal` already asks, `plan` runs nothing, `headless` has nobody
 * to ask, and `yolo` means "never ask" - the resolver has already returned by
 * the time this is reached.
 */
const ESCALATION_MODES: ReadonlySet<DevelopmentMode> = new Set<DevelopmentMode>(
	['auto-accept', 'architect'],
);

/**
 * Whether a call acts on the world rather than just reading the workspace.
 *
 * Deliberately narrow. Reading is what the model is supposed to do with the
 * page it was asked to summarise, so read-only tools are excluded - with one
 * exception: a read-only tool whose output comes from outside is also the tool
 * that reaches outside (`fetch_url` is exactly this), and an MCP tool's
 * `readOnly` is the server's own claim about itself.
 *
 * File writes are the other half, recognised by the same registry the architect
 * checkpoint uses. Everything else is left alone on purpose: `ask_user`,
 * `write_tasks` and the plan tools declare `approval: false` and are not
 * changes to the workspace, so making the model ask permission to ask the user
 * a question would be a regression, not a guard. `execute_bash` and the git
 * tools already prompt in these modes through their own policy.
 */
const BENIGN_STATE_TOOLS: ReadonlySet<string> = new Set([
	'ask_user',
	'write_tasks',
	'write_plan',
	'update_plan_node',
	'write_walkthrough',
]);

function actsOutsideWorkspace(
	toolName: string,
	target: ApprovalTarget | undefined,
): boolean {
	if (target?.escalateWithExternalContent === false) return false;
	if (BENIGN_STATE_TOOLS.has(toolName)) return false;
	if (target?.externalSource !== undefined) return true;
	if (
		toolName === 'agent' ||
		toolName === 'execute_bash' ||
		toolName === 'git_add'
	) {
		return true;
	}
	if (isFileMutationTool(toolName)) return true;
	// A custom tool that is not read-only can run arbitrary code. Built-ins
	// that are benign state (`ask_user`, tasks, plans) opt out explicitly.
	return target?.approval === false && target?.readOnly !== true;
}

/**
 * Whether reading external content is what is making this call need approval.
 *
 * Exported because the confirmation prompt has to name the reason, and it must
 * only do so when this rule is the one that fired - recomputing the condition
 * separately would let the prompt and the decision drift apart.
 */
export function escalatedByExternalContent(
	toolName: string,
	target: ApprovalTarget | undefined,
	mode: DevelopmentMode,
	ctx: ApprovalContext,
): boolean {
	const external = ctx.externalContent;
	if (!external?.inContext || !external.escalate) return false;
	if (!ESCALATION_MODES.has(mode)) return false;
	return actsOutsideWorkspace(toolName, target);
}

/**
 * Whether the escalation is the *reason* this call needs approval, rather than
 * a call that would have prompted anyway - an irreversible delete, or a bash
 * command. The confirmation prompt names the page only when the page is what
 * changed the answer; otherwise it would blame external content for a prompt
 * the user was going to see regardless.
 */
export async function escalationExplainsApproval(
	toolName: string,
	target: ApprovalTarget | undefined,
	rawArguments: unknown,
	ctx: ApprovalContext,
): Promise<boolean> {
	if (!escalatedByExternalContent(toolName, target, ctx.mode, ctx))
		return false;
	const withoutEscalation = await resolveToolApproval(
		toolName,
		target,
		rawArguments,
		{
			...ctx,
			externalContent: {inContext: false, escalate: false},
		},
	);
	return !withoutEscalation;
}

/** Warn before mutations the primary project's checkpoints cannot restore. */
export function getFileMutationCheckpointWarning(
	toolName: string,
	rawArguments: unknown,
): string | undefined {
	if (!isFileMutationTool(toolName)) return undefined;
	try {
		const args = parseToolArguments(rawArguments, {strict: true});
		const paths =
			toolName === 'file_op' && args.operation === 'copy'
				? [args.destination]
				: [args.path, args.destination];
		const primary = realResolvedPrefix(getProjectRoot());
		if (
			paths.some(
				path =>
					typeof path === 'string' &&
					!isPathInside(
						realResolvedPrefix(resolve(getSessionCwd(), path)),
						primary,
					),
			)
		) {
			return 'This changes files outside the primary project. Undo and checkpoints will not cover those files.';
		}
	} catch {
		return 'Checkpoint coverage could not be determined. Undo and checkpoints may not cover these files.';
	}
	return undefined;
}

/**
 * Single authority for "does this tool call need user approval?".
 *
 * Every execution path - the interactive conversation loop, subagents, and the
 * plain shell - routes its approval decision through here, so the policy lives
 * in exactly one place and the development mode is always supplied explicitly
 * (never read from a mutable global).
 *
 * Resolution order (first match wins; DO NOT reorder):
 *
 *   | # | Condition                          | Result            |
 *   |---|------------------------------------|-------------------|
 *   | 0 | architect mutation outside primary | approval          |
 *   | 1 | ctx.mode === 'yolo'                | no approval       |
 *   | 2 | external content is in context     | approval          |
 *   | 3 | toolName in ctx.alwaysAllow        | no approval       |
 *   | 3b| a session rule covers the call     | no approval       |
 *   | 4 | approval is boolean                | that boolean      |
 *   | 5 | approval is (args, mode) => bool   | call it           |
 *   | 6 | otherwise (no explicit policy)     | !readOnly         |
 *
 *   - #0 is the architect checkpoint invariant: a mutation outside the primary
 *     project cannot be restored by the turn's checkpoint, so it asks even when
 *     `alwaysAllow` or the mode's waiver would otherwise let it run.
 *   - #1 is the global "yolo runs everything" invariant - kept first among the
 *     mode rules so the mode means what it says: nothing below it can raise a
 *     prompt in yolo.
 *   - #2 covers only auto-accept and architect, and only tools that act outside
 *     the workspace (see `escalatedByExternalContent`). It sits *above* the
 *     pre-authorization list on purpose: `alwaysAllow` was granted before any
 *     attacker-controlled text existed, and it is exactly what an injected
 *     instruction reaches for. This is the same stance `mcp/tool-approval.ts`
 *     takes about a server-supplied `readOnlyHint`. The global switch is the
 *     escape hatch; there is deliberately no per-tool one.
 *   - #3 lets a caller pre-authorize a tool for the calls #0 and #2 do not
 *     escalate.
 *   - #3b is what the user granted from the prompt this session. It is
 *     narrower than #3 on purpose: it never covers a call the tool flags
 *     irreversible (a delete, an overwrite) or a change outside the primary
 *     project, and it does nothing in plan mode. Those keep asking.
 *   - #6 means read-only tools default to no approval; anything else (or an
 *     unknown tool) defaults to requiring it.
 *
 * Fails safe: an unknown tool, or a policy function that throws, requires
 * approval.
 */
export async function resolveToolApproval(
	toolName: string,
	target: ApprovalTarget | undefined,
	rawArguments: unknown,
	ctx: ApprovalContext,
): Promise<boolean> {
	// Architect only auto-approves mutations the turn's checkpoint can restore.
	// This outranks the pre-authorization list: a file outside the primary
	// project is not covered by the checkpoint, so `alwaysAllow` must not turn
	// an unrevertable edit into an automatic one.
	if (
		ctx.mode === 'architect' &&
		getFileMutationCheckpointWarning(toolName, rawArguments)
	) {
		return true;
	}

	// Yolo executes every tool without exception.
	if (ctx.mode === 'yolo') {
		return false;
	}

	// External content is in the model's view: a call that can act on the world
	// waits for the user even where the mode would have waived it.
	if (escalatedByExternalContent(toolName, target, ctx.mode, ctx)) {
		return true;
	}

	// Caller pre-authorization (the alwaysAllow list) wins next.
	if (ctx.alwaysAllow?.includes(toolName)) {
		return false;
	}

	// Approvals granted from the prompt this session.
	if (
		ctx.mode !== 'plan' &&
		ctx.sessionRules &&
		ctx.sessionRules.length > 0 &&
		!getFileMutationCheckpointWarning(toolName, rawArguments) &&
		sessionRulesCover(ctx.sessionRules, toolName, rawArguments)
	) {
		return false;
	}

	const approval = target?.approval;

	if (typeof approval === 'boolean') {
		return approval;
	}

	if (typeof approval === 'function') {
		try {
			const parsedArgs = parseToolArguments(rawArguments);
			return await approval(parsedArgs, ctx.mode);
		} catch {
			// Fail safe: if we can't decide, require approval.
			return true;
		}
	}

	// No explicit policy: read-only tools are safe to run unattended.
	return !target?.readOnly;
}
