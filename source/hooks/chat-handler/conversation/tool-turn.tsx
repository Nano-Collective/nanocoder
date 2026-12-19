import {Text} from 'ink';
import React from 'react';
import type {ToolExecutionOutcome} from '@/agent-loop/turn-engine';
import type {ConversationStateManager} from '@/app/utils/conversation-state';
import {
	observeSuccessfulLifecycleTool,
	type WalkthroughLifecycle,
} from '@/artifacts/walkthrough-lifecycle';
import {ErrorMessage, InfoMessage} from '@/components/message-box';
import {getAppConfig} from '@/config/index';
import {isUntrustedContentEscalationEnabled} from '@/config/untrusted-content';
import {
	TOOL_APPROVAL_REQUIRED_KIND,
	TOOL_APPROVAL_REQUIRED_PREFIX,
} from '@/constants';
import {consultPluginPermission} from '@/plugins/host';
import {CheckpointManager} from '@/services/checkpoint-manager';
import {recordToolOutcome} from '@/services/completion-ledger';
import {runPreToolUseGate} from '@/services/lifecycle-hooks';
import {
	type OpaqueCaptureBaseline,
	OpaqueWorkspaceCapture,
	warnOpaqueCaptureSkipped,
} from '@/services/opaque-capture';
import {getProjectRoot, getSafeSessionCwd} from '@/services/session-cwd';
import {
	type ExternalContentApproval,
	escalationExplainsApproval,
	resolveToolApproval,
} from '@/tools/approval-policy';
import {
	type ExternalContentPresence,
	formatExternalContentReason,
} from '@/tools/runtime/external-content';
import {isFileMutationTool} from '@/tools/runtime/tool-approval';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import {
	createApprovalUnavailableResults,
	createCancellationResults,
} from '@/tools/runtime/tool-cancellation';
import {signalToolConfirm} from '@/tools/runtime/tool-confirm-queue';
import {precheckToolCall} from '@/tools/runtime/tool-validation';
import {loadTasks} from '@/tools/tasks/storage';
import type {Task} from '@/tools/tasks/types';
import type {ToolManager} from '@/tools/tool-manager';
import type {
	DevelopmentMode,
	Message,
	ToolCall,
	ToolResult,
} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {generateKey} from '@/utils/key-generator';
import {notifyWarning} from '@/utils/message-queue-core';
import {closeAllDiffsInVSCode} from '@/vscode/index';
import {buildAutoDiagnosticsMessage} from './auto-diagnostics';
import {
	displayExecutedTool,
	executeApprovedTool,
	executeToolsDirectly,
} from './tool-executor';

/** How a tool turn ended the run early. */
export type ToolTurnStop = 'approval-unavailable' | 'declined' | 'nothing-ran';

export interface ArchitectCheckpointState {
	created: boolean;
	name?: string;
}

/**
 * Paths an architect turn is about to mutate, so they can be checkpointed
 * before the tools run.
 *
 * Membership comes from `isFileMutationTool`, the same registry that decides
 * architect waives approval. A hardcoded list here would drift from that one
 * and leave newly added mutators auto-executing outside the checkpoint.
 *
 * `path` and `destination` cover every file tool's argument shape today; a
 * mutator carrying neither contributes nothing rather than throwing, which
 * only costs the turn a revert for that one file.
 */
function getArchitectMutationPaths(toolCalls: ToolCall[]): string[] {
	const paths = new Set<string>();

	for (const toolCall of toolCalls) {
		if (!isFileMutationTool(toolCall.function.name)) {
			continue;
		}

		const args = toolCall.function.arguments as {
			path?: string;
			destination?: string;
		};

		// Both, not either: a move mutates its source and its destination.
		if (args.path) {
			paths.add(args.path);
		}

		if (args.destination) {
			paths.add(args.destination);
		}
	}

	return [...paths];
}

/**
 * What one tool turn needs from the interactive loop. Everything it reads or
 * writes is named here, rather than reached through the loop's closure.
 */
export interface ToolTurnContext {
	toolManager: ToolManager | null;
	signal: AbortSignal;
	addToChatQueue: (component: React.ReactNode) => void;
	setIsGenerating: (generating: boolean) => void;
	setLiveComponent?: (component: React.ReactNode) => void;
	conversationStateManager: React.MutableRefObject<ConversationStateManager>;
	compactToolDisplayRef?: React.RefObject<boolean>;
	compactToolCountsRef?: React.MutableRefObject<Record<string, number>>;
	onSetCompactToolCounts?: (counts: Record<string, number> | null) => void;
	onSetLiveTaskList?: (tasks: Task[] | null) => void;
	developmentMode: DevelopmentMode;
	developmentModeRef?: React.RefObject<DevelopmentMode>;
	nonInteractiveMode: boolean;
	architectCheckpointState?: ArchitectCheckpointState;
	currentProvider: string;
	currentModel: string;
	sessionId?: string;
	workingDirectory?: string;
	/** Set by the interactive loop: enables per-tool timeline capture. */
	timelineTurnId?: string;
	/** History length when this turn's tools started. */
	timelineMessageIndex?: number;
	onToolExecuted?: (toolName: string) => void;
	walkthroughLifecycle: WalkthroughLifecycle;
	/** History as the turn started, for the architect checkpoint. */
	turnStartMessages: Message[];
	/** The tools this turn's request offered. */
	availableNames: string[];
	/** Why a call can't run under the mode as it is now, if it can't. */
	notOfferedReason: (toolCall: ToolCall) => string | undefined;
	/** Flush compact counts and the live task list to scrollback. */
	flushAll: () => Promise<void>;
	/** A task tool updated the live task list this turn. */
	markLiveTaskUpdates: () => void;
	/** Text from outside the workspace the model can read this turn. */
	externalContent?: ExternalContentPresence;
}

/** Sentinel: the turn aborted while the precheck was still running. */
const PRECHECK_ABORTED = Symbol('precheck-aborted');

/**
 * Schema-check and validate a call, but stop waiting as soon as `signal`
 * aborts. The validator itself is not cancelled. A result that lands
 * afterwards is ignored, so it cannot open a dialog or record a second
 * tool result.
 */
async function precheckOrAbort(
	toolManager: ToolManager | null,
	toolCall: ToolCall,
	signal: AbortSignal,
): Promise<string | null | typeof PRECHECK_ABORTED> {
	if (signal.aborted) return PRECHECK_ABORTED;

	let onAbort: (() => void) | undefined;
	const aborted = new Promise<typeof PRECHECK_ABORTED>(resolve => {
		onAbort = () => resolve(PRECHECK_ABORTED);
		signal.addEventListener('abort', onAbort, {once: true});
	});

	try {
		const result = await Promise.race([
			precheckToolCall(toolManager, toolCall),
			aborted,
		]);
		// Abort wins even when the validator resolved in the same turn: the
		// call is not going to run, and the late string must not be recorded.
		if (result === PRECHECK_ABORTED || signal.aborted) return PRECHECK_ABORTED;
		return result;
	} finally {
		if (onAbort) signal.removeEventListener('abort', onAbort);
	}
}

/**
 * One turn's valid tool calls: hook and plugin gates, approval routing, the
 * architect checkpoint, the auto-approved batch, then interactive
 * confirmation. Returns the results to record, or stops the run (approval
 * unavailable in a non-interactive run, or a declined confirmation).
 */
export async function runToolTurn(
	validToolCalls: ToolCall[],
	context: ToolTurnContext,
): Promise<ToolExecutionOutcome<ToolTurnStop>> {
	const {
		toolManager,
		signal,
		addToChatQueue,
		setIsGenerating,
		setLiveComponent,
		conversationStateManager,
		compactToolDisplayRef,
		compactToolCountsRef,
		onSetCompactToolCounts,
		onSetLiveTaskList,
		developmentMode,
		developmentModeRef,
		nonInteractiveMode,
		architectCheckpointState,
		currentProvider,
		currentModel,
		sessionId,
		workingDirectory,
		timelineTurnId,
		timelineMessageIndex,
		onToolExecuted,
		walkthroughLifecycle,
		turnStartMessages,
		availableNames,
		notOfferedReason,
		flushAll,
		markLiveTaskUpdates,
		externalContent: externalContentPresence = {inContext: false},
	} = context;

	// The switch is read once per turn rather than per call: it is a config
	// value, and every tool this turn is judged against the same answer.
	const externalContent: ExternalContentApproval = {
		inContext: externalContentPresence.inContext,
		escalate: isUntrustedContentEscalationEnabled(),
	};

	// The SDK never auto-executes tools (execute is stripped). We evaluate
	// needsApproval ourselves, then run every tool through one routine that
	// gates each call: auto-approved tools execute immediately, the rest
	// suspend on a confirmation prompt before executing. No second code path.
	const autoTools: ToolCall[] = [];
	const confirmTools: ToolCall[] = [];
	// Why a call is being confirmed, when reading external content is the
	// reason. Filled during classification, read when the prompt is raised, so
	// the prompt cannot name a reason the decision did not use.
	const escalationReasons = new Map<string, string>();
	// Results for tools a pre-tool-use hook refused. They skip execution
	// entirely but still need a result to pair with their tool call.
	const blockedResults: ToolResult[] = [];
	const refuseToolCall = (toolCall: ToolCall, reason: string) => {
		blockedResults.push({
			tool_call_id: toolCall.id,
			role: 'tool',
			name: toolCall.function.name,
			content: `Error: ${reason}`,
			isError: true,
		});
		addToChatQueue(
			<ErrorMessage
				key={generateKey('hook-blocked-tool')}
				message={reason}
				hideBox={true}
			/>,
		);
	};

	for (const toolCall of validToolCalls) {
		// Lifecycle gate, ahead of the approval decision. Every execution path
		// gates again at its own boundary, but only here is it in front of the
		// confirmation prompt — so a "never touch .env" hook refuses the call
		// instead of rendering a diff preview, collecting an approval, and
		// vetoing afterwards. runPreToolUseGate fires the hook once per tool
		// call, so the downstream gates cost nothing after this one.
		// Lenient: malformed arguments are the handler's error to report,
		// and the hook should still see what the model actually sent.
		const parsedArgs = parseToolArguments<Record<string, unknown>>(
			toolCall.function.arguments,
		);
		const gate = await runPreToolUseGate(toolCall, parsedArgs);
		if (gate.blocked) {
			refuseToolCall(
				toolCall,
				gate.reason ?? 'Blocked by a pre-tool-use hook.',
			);
			continue;
		}

		const toolEntry = toolManager?.getToolEntry(toolCall.function.name);
		const currentMode = developmentModeRef?.current ?? developmentMode;
		const approvalContext = {
			// Prefer the live ref so a mode switch made while this turn's
			// tools are still executing takes effect on the next call.
			mode: currentMode,
			// The top-level alwaysAllow list applies in interactive
			// sessions too; plan mode stays safe because a call to a tool
			// its mode excludes is refused before it gets here.
			alwaysAllow: getAppConfig().alwaysAllow ?? [],
			externalContent,
		};
		const needsApproval = await resolveToolApproval(
			toolCall.function.name,
			toolEntry,
			toolCall.function.arguments,
			approvalContext,
		);

		if (needsApproval) {
			const vote = await consultPluginPermission(
				toolCall.function.name,
				parsedArgs,
			);
			if (vote.decision === 'deny') {
				refuseToolCall(toolCall, vote.reason);
				continue;
			}
			if (
				await escalationExplainsApproval(
					toolCall.function.name,
					toolEntry,
					toolCall.function.arguments,
					approvalContext,
				)
			) {
				escalationReasons.set(
					toolCall.id,
					formatExternalContentReason(externalContentPresence),
				);
			}
			confirmTools.push(toolCall);
		} else {
			autoTools.push(toolCall);
		}
	}

	// Display/tally options shared by auto and post-approval execution so a
	// tool renders identically however it was approved.
	const displayOptions = {
		compactDisplay: compactToolDisplayRef?.current,
		onCompactToolCount: (toolName: string) => {
			if (compactToolCountsRef) {
				const counts = compactToolCountsRef.current;
				counts[toolName] = (counts[toolName] ?? 0) + 1;
				onSetCompactToolCounts?.({...counts});
			}
		},
		onLiveTaskUpdate: (tasks?: Task[]) => {
			markLiveTaskUpdates();
			if (tasks) {
				onSetLiveTaskList?.(tasks);
			} else {
				loadTasks(sessionId).then(loaded => {
					onSetLiveTaskList?.(loaded);
				});
			}
		},
		nonInteractiveMode,
	};

	const turnResults: ToolResult[] = [...blockedResults];
	// Set when beforeExecute stops the auto batch, which then accounts for
	// the tools behind it itself (cancelled, or moved to confirmTools).
	let batchStoppedByGate = false;

	// Refuse `toolCall` and cancel the rest of the auto batch behind it.
	const stopBatchAt = (toolCall: ToolCall, reason: string) => {
		batchStoppedByGate = true;
		refuseToolCall(toolCall, reason);
		turnResults.push(
			blockedResults[blockedResults.length - 1],
			...createCancellationResults(
				autoTools.slice(autoTools.indexOf(toolCall) + 1),
			),
		);
		return false;
	};

	const inArchitectMode =
		developmentModeRef?.current === 'architect' ||
		developmentMode === 'architect';

	/**
	 * Record what a set of file mutations is about to touch, before they run.
	 *
	 * Called at turn start for the auto-approved batch, and again when an
	 * escalated mutation is approved: architect used to waive every file edit,
	 * so the batch was the whole set and the checkpoint could be built once. A
	 * taint-escalated write is approved later than that, and without this second
	 * call it would run outside the checkpoint - breaking "one keypress undoes
	 * the whole turn" exactly where the risk is highest.
	 */
	const checkpointMutations = async (paths: string[]): Promise<void> => {
		if (paths.length === 0 || !architectCheckpointState) return;
		// A failure here must not take the turn down with it: the tools below
		// have not run yet, so the user would lose the whole turn over a
		// checkpoint they never asked for. Warn and carry on unprotected rather
		// than abort - the review gate reads `created` and simply will not offer
		// revert.
		try {
			const sessionCwd = getSafeSessionCwd();
			const checkpointManager = new CheckpointManager(getProjectRoot());

			if (!architectCheckpointState.created) {
				const checkpointMetadata = await checkpointManager.saveCheckpoint(
					`architect-${new Date().toISOString().replace(/[:.]/g, '-')}`,
					turnStartMessages,
					currentProvider,
					currentModel,
					paths,
					sessionCwd,
				);

				architectCheckpointState.created = true;
				architectCheckpointState.name = checkpointMetadata.name;
			} else if (architectCheckpointState.name) {
				await checkpointManager.extendCheckpoint(
					architectCheckpointState.name,
					paths,
					sessionCwd,
				);
			}
		} catch (error) {
			notifyWarning('Could not checkpoint architect turn', true, {
				context: {
					error: formatError(error),
					paths: paths.join(', '),
				},
			});
		}
	};

	/**
	 * Record snapshots captured around an opaque call (execute_bash) in the
	 * architect turn checkpoint. Until this runs the checkpoint did not include
	 * the bash-modified paths, so architect review/revert would miss them.
	 */
	const checkpointOpaqueChanges = async (
		changes: Map<string, Buffer | null>,
	): Promise<void> => {
		if (changes.size === 0 || !architectCheckpointState) return;
		try {
			const checkpointManager = new CheckpointManager(getProjectRoot());
			if (!architectCheckpointState.created) {
				const checkpointMetadata =
					await checkpointManager.saveCheckpointWithSnapshots(
						`architect-${new Date().toISOString().replace(/[:.]/g, '-')}`,
						turnStartMessages,
						currentProvider,
						currentModel,
						changes,
					);
				architectCheckpointState.created = true;
				architectCheckpointState.name = checkpointMetadata.name;
			} else if (architectCheckpointState.name) {
				await checkpointManager.extendCheckpointWithSnapshots(
					architectCheckpointState.name,
					changes,
				);
			}
		} catch (error) {
			notifyWarning('Could not checkpoint architect turn', true, {
				context: {
					error: formatError(error),
					paths: [...changes.keys()].join(', '),
				},
			});
		}
	};

	/**
	 * Snapshot the workspace around execute_bash in architect mode so the
	 * turn's checkpoint can restore files the command edited and delete files
	 * it created. Other tools keep their path-based checkpoints.
	 */
	const aroundArchitectTool = async <T,>(
		toolCall: ToolCall,
		run: () => Promise<T>,
	): Promise<T> => {
		if (
			!inArchitectMode ||
			!architectCheckpointState ||
			toolCall.function.name !== 'execute_bash'
		) {
			return run();
		}

		const capture = new OpaqueWorkspaceCapture(getProjectRoot());
		let baseline: OpaqueCaptureBaseline | null = null;
		try {
			const began = await capture.begin();
			if (began.kind === 'skipped') {
				warnOpaqueCaptureSkipped(
					toolCall.function.name,
					began.reason,
					began.fileCount !== undefined
						? {fileCount: began.fileCount}
						: undefined,
				);
			} else {
				baseline = began.baseline;
			}
		} catch (error) {
			warnOpaqueCaptureSkipped(toolCall.function.name, 'unavailable');
			notifyWarning('Could not capture execute_bash file changes', true, {
				context: {error: formatError(error)},
			});
		}

		try {
			return await run();
		} finally {
			if (baseline) {
				try {
					const finished = await capture.finish(baseline);
					if (finished.skipReason) {
						warnOpaqueCaptureSkipped(
							toolCall.function.name,
							finished.skipReason,
						);
					} else {
						await checkpointOpaqueChanges(finished.files);
					}
				} catch (error) {
					warnOpaqueCaptureSkipped(toolCall.function.name, 'unavailable');
					notifyWarning('Could not capture execute_bash file changes', true, {
						context: {error: formatError(error)},
					});
				}
			}
		}
	};

	if (inArchitectMode) {
		await checkpointMutations(getArchitectMutationPaths(autoTools));
	}

	// 1) Auto-approved tools execute as a batch (parallelizes consecutive
	//    read-only / agent runs).
	if (autoTools.length > 0) {
		const directResults = await executeToolsDirectly(
			autoTools,
			toolManager,
			conversationStateManager,
			addToChatQueue,
			{
				...displayOptions,
				setLiveComponent,
				signal: signal,
				executionContext: {
					sessionId,
					workingDirectory,
					externalContentTouched: externalContentPresence.inContext,
					turnId: timelineTurnId,
					timelineMessageIndex,
				},
				aroundTool: aroundArchitectTool,
				beforeExecute: async toolCall => {
					// A mode switch since this batch was classified can hide the
					// tool; alwaysAllow must not run it under the new mode.
					const notOffered = notOfferedReason(toolCall);
					if (notOffered) {
						return stopBatchAt(toolCall, notOffered);
					}
					const needsApproval = await resolveToolApproval(
						toolCall.function.name,
						toolManager?.getToolEntry(toolCall.function.name),
						toolCall.function.arguments,
						{
							mode: developmentModeRef?.current ?? developmentMode,
							alwaysAllow: getAppConfig().alwaysAllow ?? [],
							externalContent,
						},
					);
					if (!needsApproval) return true;
					const vote = await consultPluginPermission(
						toolCall.function.name,
						parseToolArguments<Record<string, unknown>>(
							toolCall.function.arguments,
						),
					);
					if (vote.decision === 'deny') {
						return stopBatchAt(toolCall, vote.reason);
					}
					// The decision changed since classification (a mode switch),
					// so record the reason here too; the prompt reads this map.
					if (
						await escalationExplainsApproval(
							toolCall.function.name,
							toolManager?.getToolEntry(toolCall.function.name),
							toolCall.function.arguments,
							{
								mode: developmentModeRef?.current ?? developmentMode,
								alwaysAllow: getAppConfig().alwaysAllow ?? [],
								externalContent,
							},
						)
					) {
						escalationReasons.set(
							toolCall.id,
							formatExternalContentReason(externalContentPresence),
						);
					}
					batchStoppedByGate = true;
					confirmTools.unshift(...autoTools.slice(autoTools.indexOf(toolCall)));
					return false;
				},
			},
		);
		turnResults.push(...directResults);
		for (const [index, result] of directResults.entries()) {
			const toolCall = autoTools[index];
			if (toolCall) {
				recordToolOutcome(walkthroughLifecycle.ledger, toolCall, result);
			}
			if (!result.isError) {
				onToolExecuted?.(result.name);
				if (toolCall) {
					observeSuccessfulLifecycleTool(walkthroughLifecycle, toolCall);
				}
			}
		}
		// The batch stopped short on an abort: the tools it never started
		// still need a result each to pair with their tool call.
		if (!batchStoppedByGate && directResults.length < autoTools.length) {
			turnResults.push(
				...createCancellationResults(autoTools.slice(directResults.length)),
			);
		}
	}

	// 2) Non-interactive mode can't prompt, so exit when approval is needed.
	if (confirmTools.length > 0 && nonInteractiveMode) {
		await flushAll();
		const toolNames = confirmTools.map(tc => tc.function.name).join(', ');
		const errorMsg = `${TOOL_APPROVAL_REQUIRED_PREFIX}${toolNames}. Exiting non-interactive mode`;
		addToChatQueue(
			<ErrorMessage
				key={generateKey(TOOL_APPROVAL_REQUIRED_KIND)}
				message={errorMsg}
				hideBox={true}
			/>,
		);
		// The assistant message already announces confirmTools' tool_calls;
		// pair each with a result so the saved history keeps the
		// provider-required 1:1 call/result mapping.
		return {
			kind: 'stop',
			payload: 'approval-unavailable',
			results: [
				...turnResults,
				...createApprovalUnavailableResults(confirmTools),
			],
			messages: [{role: 'assistant', content: errorMsg, displayOnly: true}],
		};
	}

	// 3) Interactive confirmation: gate each remaining tool, execute on
	//    approval. A decline cancels the rest and returns control to the user.
	if (confirmTools.length > 0) {
		// Flush accumulated auto-exec output before any prompt. Stay
		// generating through the precheck so a slow validator does not look
		// like a finished turn. Idle only once a dialog is about to show.
		await flushAll();
		const {processToolUse} = await import('@/message-handler');
		const processToolWithContext = (toolCall: ToolCall) =>
			processToolUse(toolCall, {
				abortSignal: signal,
				sessionId,
				workingDirectory,
				externalContentTouched: externalContentPresence.inContext,
				turnId: timelineTurnId,
				timelineMessageIndex,
			});

		// Decline, abort during the prompt, and abort during the precheck
		// all end here. This call and every one after it get the cancellation
		// results, and the model is not asked again.
		const stopDeclined = (fromIndex: number) => {
			// Close any VS Code diff previews the formatter opened for the
			// declined tools (the approve path self-closes post-execution).
			closeAllDiffsInVSCode();
			turnResults.push(
				...createCancellationResults(confirmTools.slice(fromIndex)),
			);
			addToChatQueue(
				<InfoMessage
					key={generateKey('tool-cancelled')}
					message="Tool execution cancelled by user."
					hideBox={true}
				/>,
			);
			// A precheck abort never reached the dialog, so the spinner is
			// still up. A declined turn does not clear it on the way out.
			setIsGenerating(false);
			return {
				kind: 'stop' as const,
				payload: 'declined' as const,
				results: turnResults,
			};
		};

		for (let i = 0; i < confirmTools.length; i++) {
			const toolCall = confirmTools[i];
			if (signal.aborted) return stopDeclined(i);
			// Don't ask about a tool a mode switch has since hidden.
			const notOffered = notOfferedReason(toolCall);
			if (notOffered) {
				refuseToolCall(toolCall, notOffered);
				turnResults.push(blockedResults[blockedResults.length - 1]);
				continue;
			}
			// Reject a call that cannot run before asking. Checked here, after
			// the auto batch, so a read_file earlier in this turn still counts.
			// Subagent approvals (tool-approval-queue.ts) do not use this loop.
			// A previous dialog idled the spinner; checking the next call is
			// still this turn, so keep it busy until that dialog is next.
			setIsGenerating(true);
			const validationError = await precheckOrAbort(
				toolManager,
				toolCall,
				signal,
			);
			if (validationError === PRECHECK_ABORTED) return stopDeclined(i);
			if (validationError) {
				turnResults.push({
					tool_call_id: toolCall.id,
					role: 'tool',
					name: toolCall.function.name,
					content: validationError,
					isError: true,
				});
				addToChatQueue(
					<Text key={generateKey('tool-rejected')} dimColor>
						{`${toolCall.function.name} rejected: ${validationError.split('\n')[0]}`}
					</Text>,
				);
				continue;
			}
			// The dialog replaces the spinner. Idle only once this call can
			// run. The not-offered check is repeated after the idle
			// transition: that is when a mode switch made as the prompt comes
			// up becomes visible, and that switch must still skip the dialog.
			setIsGenerating(false);
			const hiddenNow = notOfferedReason(toolCall);
			if (hiddenNow) {
				refuseToolCall(toolCall, hiddenNow);
				turnResults.push(blockedResults[blockedResults.length - 1]);
				continue;
			}
			// Escape answers the prompt directly, but a turn aborted any
			// other way must also release it - otherwise the loop stays
			// parked here and the confirmation for a dead turn stays on
			// screen. An abort settles this as "declined".
			const approved = await signalToolConfirm(
				{toolCall, reason: escalationReasons.get(toolCall.id)},
				signal,
			);

			// Approved, but the turn was cancelled while the prompt was up:
			// treat it like a decline rather than running the tool.
			if (!approved || signal.aborted) return stopDeclined(i);

			// Approved: execute + display through the same primitives the auto
			// batch uses. isGenerating is true so the live area renders and the
			// global Escape handler stays armed during execution.
			setIsGenerating(true);
			// A file mutation the taint rule escalated is approved here, after
			// the turn-start checkpoint was written, so extend it now - before
			// the write lands and escapes the undo.
			if (inArchitectMode && isFileMutationTool(toolCall.function.name)) {
				await checkpointMutations(getArchitectMutationPaths([toolCall]));
			}
			const execution = await aroundArchitectTool(toolCall, () =>
				executeApprovedTool(
					toolCall,
					toolManager,
					processToolWithContext,
					setLiveComponent,
					signal,
					{
						sessionId,
						workingDirectory,
						turnId: timelineTurnId,
						timelineMessageIndex,
					},
				),
			);
			turnResults.push(execution.result);
			recordToolOutcome(
				walkthroughLifecycle.ledger,
				toolCall,
				execution.result,
			);
			if (!execution.result.isError) {
				onToolExecuted?.(execution.result.name);
				observeSuccessfulLifecycleTool(walkthroughLifecycle, toolCall);
			}
			await displayExecutedTool(
				execution,
				toolManager,
				addToChatQueue,
				conversationStateManager,
				displayOptions,
			);

			// Escape during execution: stop prompting further tools; the abort
			// unwinds on the continuation's next LLM call (same as the auto
			// path), surfacing as "Interrupted by user.". Cancel the tools we
			// never reached so the saved history keeps the provider-required
			// 1:1 tool_call/result pairing.
			if (signal.aborted) {
				turnResults.push(
					...createCancellationResults(confirmTools.slice(i + 1)),
				);
				break;
			}
		}
	}

	// 4) Feed all results back to the model and continue the loop.
	if (turnResults.length === 0) {
		return {kind: 'stop', payload: 'nothing-ran'};
	}
	let autoDiagnosticsMessage: Message | null = null;
	if (availableNames.includes('lsp_get_diagnostics')) {
		const {processToolUse} = await import('@/message-handler');
		autoDiagnosticsMessage = await buildAutoDiagnosticsMessage(
			validToolCalls,
			turnResults,
			processToolUse,
		);
	}
	return {
		kind: 'continue',
		results: turnResults,
		messages: autoDiagnosticsMessage ? [autoDiagnosticsMessage] : [],
	};
}
