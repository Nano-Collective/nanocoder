import {resolve} from 'node:path';
import {getProjectRoot, getSessionCwd} from '@/services/session-cwd';
import {isFileMutationTool} from '@/tools/runtime/tool-approval';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import type {DevelopmentMode, ToolApprovalPolicy} from '@/types/core';
import {isPathInside, realResolvedPrefix} from '@/utils/fs/path-validation';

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
}

/** The slice of a tool entry the resolver needs to make its decision. */
export interface ApprovalTarget {
	approval?: ToolApprovalPolicy;
	readOnly?: boolean;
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
 *   | 1 | toolName in ctx.alwaysAllow        | no approval       |
 *   | 2 | ctx.mode === 'yolo'                | no approval       |
 *   | 3 | approval is boolean                | that boolean      |
 *   | 4 | approval is (args, mode) => bool   | call it           |
 *   | 5 | otherwise (no explicit policy)     | !readOnly         |
 *
 *   - #2 is the global "yolo runs everything" invariant - kept here once
 *     rather than re-implemented in each tool's policy (see CLAUDE.md).
 *   - #5 means read-only tools default to no approval; anything else (or an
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
	// Architect only auto-approves mutations protected by primary checkpoints.
	if (
		ctx.mode === 'architect' &&
		getFileMutationCheckpointWarning(toolName, rawArguments)
	) {
		return true;
	}

	// Caller pre-authorization applies after the checkpoint coverage safeguard.
	if (ctx.alwaysAllow?.includes(toolName)) {
		return false;
	}

	// Yolo executes every tool without exception.
	if (ctx.mode === 'yolo') {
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
