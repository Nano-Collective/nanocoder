import {posix, resolve} from 'node:path';
import {isNanocoderToolAlwaysAllowed} from '@/config/nanocoder-tools-config';
import {getSafeSessionCwd} from '@/services/session-cwd';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import type {DevelopmentMode} from '@/types/core';
import {realResolvedPrefix} from '@/utils/fs/path-validation';

/**
 * `.git` as a path segment, in any case and in the spellings Windows opens as
 * the same folder (the 8.3 name, trailing dots or spaces, a stream suffix).
 * `.gitignore`, `.gitattributes`, `.gitmodules` and `.github/` don't match.
 */
const GIT_DIR_SEGMENT = /^(?:\.git|git~\d)[. ]*(?::.*)?$/i;

function hasGitDirSegment(path: string): boolean {
	return posix
		.normalize(path.replaceAll('\\', '/'))
		.split('/')
		.some(segment => GIT_DIR_SEGMENT.test(segment));
}

/**
 * True when a path points to `.git` or anything inside `.git/`, as written or
 * through a symlink. Git runs commands named by its config and hooks, so a
 * write there is worth as much as a shell command.
 */
function isGitInternalPath(value: unknown): boolean {
	if (typeof value !== 'string' || value.length === 0) return false;
	if (hasGitDirSegment(value)) return true;
	try {
		return hasGitDirSegment(
			realResolvedPrefix(resolve(getSafeSessionCwd(), value)),
		);
	} catch {
		// A symlink loop: the tool itself refuses the path.
		return false;
	}
}

export function targetsGitInternalPath(args: unknown): boolean {
	if (!args || typeof args !== 'object') return false;
	const {path, file_path, destination} = args as Record<string, unknown>;
	return [path, file_path, destination].some(isGitInternalPath);
}

/**
 * Every tool whose approval runs through `createFileToolApproval`, which is
 * the same thing as every tool that mutates files.
 *
 * Architect mode reads this to decide what to checkpoint or explicitly approve. Keeping one set for
 * both questions is the point: architect waives approval for this exact group,
 * so anything added to it is auto-executed inside the primary project, and a hand-maintained capture list
 * would silently leave new members unrevertable. `lsp_format_document` and
 * every custom file tool joined the group this way.
 */
const fileMutationToolNames = new Set<string>();

/**
 * The `isIrreversible` check of every file tool that declares one, so callers
 * outside the tool's own policy (session approvals) can tell a delete or an
 * overwrite apart from an ordinary edit without knowing each tool's arguments.
 */
const irreversibleChecks = new Map<string, (args: unknown) => boolean>();

/**
 * Whether `toolName` mutates files, by virtue of having been registered
 * through `createFileToolApproval`.
 *
 * Only true once the tool's module has been imported. Built-ins are pulled in
 * by the tool manager and custom tools register as they are built, both of
 * which happen before a conversation turn can call them.
 */
export function isFileMutationTool(toolName: string): boolean {
	return fileMutationToolNames.has(toolName);
}

/**
 * Whether `toolName` has calls it flags irreversible (a delete, an overwrite),
 * so a label can say those still ask.
 */
export function hasIrreversibleCalls(toolName: string): boolean {
	return irreversibleChecks.has(toolName);
}

/**
 * Whether this call is one its tool flags irreversible. Fails safe: arguments
 * that cannot be parsed, or a check that throws, count as irreversible.
 */
export function isIrreversibleToolCall(
	toolName: string,
	rawArguments: unknown,
): boolean {
	const check = irreversibleChecks.get(toolName);
	if (!check) return false;
	try {
		return check(parseToolArguments(rawArguments, {strict: true}));
	} catch {
		return true;
	}
}

interface FileToolApprovalOptions<Args> {
	/**
	 * Whether a call destroys something that cannot be reviewed or undone, such
	 * as a delete or an overwrite of an existing file. Auto-accept waives
	 * approval for file edits, but these calls still prompt there, the same as
	 * `execute_bash` (an `rm` through bash already asks). Headless has no one to
	 * ask, and architect checkpoints every file mutation before it runs, so
	 * neither is affected.
	 */
	isIrreversible?: (args: Args) => boolean;
}

/**
 * Creates an approval policy for file-mutation tools.
 * Returns false (no approval) if the tool is always-allowed or the current
 * mode is auto-accept/headless/architect; otherwise requires approval. A call
 * that writes under `.git/` still asks in auto-accept and architect, which both
 * ask before bash too (headless doesn't, so there it would guard nothing), and
 * auto-accept also asks for a call `isIrreversible` flags.
 * `alwaysAllow` deliberately wins over `isIrreversible`: pre-authorizing a
 * tool covers all of its calls. resolveToolApproval checks the list before it
 * reaches this policy, and the check here covers callers that skip it. (Yolo
 * is bypassed centrally by resolveToolApproval.)
 *
 * Mode is supplied by the caller (the central approval resolver), never read
 * from a global.
 */
export function createFileToolApproval<Args = unknown>(
	toolName: string,
	{isIrreversible}: FileToolApprovalOptions<Args> = {},
): (args: Args, mode: DevelopmentMode) => boolean {
	fileMutationToolNames.add(toolName);
	if (isIrreversible) {
		irreversibleChecks.set(
			toolName,
			isIrreversible as (args: unknown) => boolean,
		);
	}

	return (args, mode) => {
		if (isNanocoderToolAlwaysAllowed(toolName)) return false;
		if (mode === 'headless') return false;
		if (mode === 'architect') return targetsGitInternalPath(args);
		if (mode === 'auto-accept') {
			return targetsGitInternalPath(args) || (isIrreversible?.(args) ?? false);
		}
		return true;
	};
}
