import {resolve} from 'node:path';
import {getProjectRoot, getSafeSessionCwd} from '@/services/session-cwd';
import type {TimelineManager} from '@/services/timeline-manager';
import {
	fileMutationPaths,
	isFileMutatingTool,
} from '@/tools/file-ops/file-mutating-tools';
import type {ToolManager} from '@/tools/tool-manager';
import type {Message, ToolCall} from '@/types/core';
import type {TimelineEntryMeta} from '@/types/timeline';
import {formatError} from '@/utils/error-formatter';
import {notifyWarning} from '@/utils/message-queue-core';

/**
 * Tools that are not read-only but touch no workspace file, so there is
 * nothing for a checkpoint to restore.
 */
const NON_WORKSPACE_TOOLS = new Set(['ask_user', 'write_tasks']);

export function isTimelineMutatingTool(
	toolManager: ToolManager,
	toolName: string,
): boolean {
	if (NON_WORKSPACE_TOOLS.has(toolName)) {
		return false;
	}
	return !toolManager.isReadOnly(toolName);
}

/**
 * Exact file paths this tool will touch, or `'opaque'` when we must fall
 * back to a git-status diff (bash, agent, git mutators, custom/MCP).
 * An empty array means skip capture (e.g. `file_op mkdir`).
 */
export function extractTimelineTargets(
	toolName: string,
	args: Record<string, unknown>,
): string[] | 'opaque' {
	if (!isFileMutatingTool(toolName)) {
		return 'opaque';
	}
	return fileMutationPaths(toolName, args);
}

/**
 * Where to cut history so a reverted turn leaves no trace.
 *
 * The stored index is an absolute position captured when the turn ran. It is
 * correct today because nothing rewrites `session.messages`, but locating the
 * assistant message that issued the tool call is self-correcting if anything
 * ever does (compaction, trimming). The stored index is the fallback, clamped
 * so an out-of-range value cannot silently leave the whole turn in history.
 */
export function resolveTruncationPoint(
	messages: Message[],
	entry: TimelineEntryMeta,
): number {
	const byToolCall = messages.findIndex(
		message =>
			message.role === 'assistant' &&
			message.tool_calls?.some(call => call.id === entry.toolCallId),
	);
	if (byToolCall !== -1) {
		return byToolCall;
	}
	return Math.min(entry.truncateToMessageIndex, messages.length);
}

export function assistantToolCallIndex(messages: Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === 'assistant') {
			return i;
		}
	}
	return messages.length;
}

interface OpaqueCaptureContext {
	mode: 'opaque';
	beforeKeys: Set<string>;
	files: Map<string, Buffer | null>;
	/** The HEAD commit the call started from; see `finishTimelineCapture`. */
	headCommit: string | null;
	toolCallId: string;
	toolName: string;
	title: string;
	truncateToMessageIndex: number;
	turnId?: string;
}

interface DirectCaptureContext {
	mode: 'direct';
	entry: TimelineEntryMeta | null;
}

export type TimelineCaptureContext =
	| OpaqueCaptureContext
	| DirectCaptureContext
	| null;

/**
 * The parts of a session a capture needs. The ACP session qualifies, and so
 * does the bare `{timeline}` the TUI passes: the timeline is the only state
 * the capture reads.
 */
export interface TimelineCaptureSource {
	timeline: TimelineManager;
}

export async function beginTimelineCapture(
	session: TimelineCaptureSource,
	toolManager: ToolManager,
	toolCall: ToolCall,
	/** Messages to locate the tool call in, or the index directly. */
	messagesOrIndex: Message[] | number,
	title: string,
	turnId?: string,
): Promise<TimelineCaptureContext> {
	const toolName = toolCall.function.name;
	if (!isTimelineMutatingTool(toolManager, toolName)) {
		return null;
	}

	const args = (toolCall.function.arguments ?? {}) as Record<string, unknown>;
	const targets = extractTimelineTargets(toolName, args);
	if (targets !== 'opaque' && targets.length === 0) {
		return null;
	}

	const truncateToMessageIndex =
		typeof messagesOrIndex === 'number'
			? messagesOrIndex
			: assistantToolCallIndex(messagesOrIndex);
	const meta = {
		toolCallId: toolCall.id,
		toolName,
		title,
		truncateToMessageIndex,
		turnId,
	};

	try {
		if (targets === 'opaque') {
			const scan = session.timeline.getModifiedFiles();
			// A truncated scan makes a dirty file look clean, and
			// finishTimelineCapture would then take its before-image from HEAD
			// and throw away the user's uncommitted work on revert. No
			// checkpoint is safer than a wrong one.
			if (scan.truncated) {
				notifyWarning(
					'Skipping action timeline checkpoint: too many modified files',
					true,
					{context: {toolName, fileCount: scan.files.length}},
				);
				return null;
			}
			if (!scan.available) {
				return null;
			}
			const files = await session.timeline.snapshotPaths(scan.files);
			return {
				mode: 'opaque',
				beforeKeys: new Set(files.keys()),
				files,
				headCommit: session.timeline.getHeadCommit(),
				...meta,
			};
		}

		// Keep paths relative to the timeline's own workspace unless the
		// session changed directories. Git scan paths above are always root-relative.
		const cwd = getSafeSessionCwd();
		const files = await session.timeline.snapshotPaths(
			cwd === getProjectRoot()
				? targets
				: targets.map(target => resolve(cwd, target)),
		);
		const entry = await session.timeline.capture({...meta, files});
		return {mode: 'direct', entry};
	} catch (error) {
		notifyWarning('Failed to capture action timeline checkpoint', true, {
			context: {toolName, error: formatError(error)},
		});
		return null;
	}
}

/**
 * Whether two snapshots of a path hold the same bytes. `null` (missing) only
 * matches `null`, and `undefined` (not snapshotted) matches nothing.
 */
function sameSnapshot(
	a: Buffer | null | undefined,
	b: Buffer | null | undefined,
): boolean {
	if (a === undefined || b === undefined) {
		return false;
	}
	if (a === null || b === null) {
		return a === b;
	}
	return a.equals(b);
}

/**
 * Complete a capture once the call is over, including anything that rewrites its
 * files on its behalf (formatters, post-tool-use hooks): whatever is on disk now
 * is what a later revert will recognise as the agent's own work.
 */
export async function finishTimelineCapture(
	session: TimelineCaptureSource,
	context: TimelineCaptureContext,
): Promise<TimelineEntryMeta | null> {
	if (!context) return null;
	if (context.mode === 'direct') {
		if (!context.entry) return null;
		try {
			return await session.timeline.recordAfter(context.entry.id);
		} catch (error) {
			notifyWarning('Failed to finalize action timeline checkpoint', true, {
				context: {error: formatError(error)},
			});
			return context.entry;
		}
	}

	try {
		const after = session.timeline.getModifiedFiles();
		if (after.truncated || !after.available) {
			return null;
		}

		const afterKeys = new Set<string>();
		for (const filePath of after.files) {
			const relative = session.timeline.toRelativePath(filePath);
			if (relative) {
				afterKeys.add(relative);
			}
		}

		// A path recorded before the call is only the tool's doing if its bytes
		// moved during the call. Every such path is compared, not just the ones
		// still dirty afterwards: `git add`, `git commit`, `git reset --soft`
		// and `git stash` can make a path clean without changing its content,
		// and leaving its before-image behind would make a later `/rewind` undo
		// a change the command never made. Comparing also drops the entry for a
		// user edit made between the command finishing and the rewind, which the
		// pre-command snapshot would otherwise overwrite.
		if (context.beforeKeys.size > 0) {
			const now = await session.timeline.snapshotPaths([...context.beforeKeys]);
			for (const relative of context.beforeKeys) {
				if (
					now.has(relative) &&
					sameSnapshot(now.get(relative), context.files.get(relative))
				) {
					context.files.delete(relative);
				}
			}
		}

		// HEAD is a before-image only while it still names the commit the call
		// started from. After a commit, reset or checkout it describes a state
		// the command created, so using it would "restore" a file the command
		// never changed (or the wrong side of a reset).
		if (session.timeline.getHeadCommit() === context.headCommit) {
			for (const relative of afterKeys) {
				if (context.beforeKeys.has(relative)) {
					continue;
				}
				// Clean before the call, dirty after it. HEAD is the before-image
				// only if the path was already tracked; a path absent from HEAD is
				// either the tool's new file or one the user created while the
				// call ran, and the two cannot be told apart. Recording it as
				// created would delete a user's file on revert, so leave it alone.
				const head = session.timeline.readHeadSnapshot(relative);
				if (head.kind !== 'text') {
					continue;
				}
				context.files.set(relative, head.content);
			}
		}

		return await session.timeline.capture({
			toolCallId: context.toolCallId,
			toolName: context.toolName,
			title: context.title,
			truncateToMessageIndex: context.truncateToMessageIndex,
			turnId: context.turnId,
			files: context.files,
			finished: true,
		});
	} catch (error) {
		notifyWarning('Failed to finalize action timeline checkpoint', true, {
			context: {toolName: context.toolName, error: formatError(error)},
		});
		return null;
	}
}
