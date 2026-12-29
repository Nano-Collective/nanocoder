import {Box, Text} from 'ink';
import Spinner from 'ink-spinner';
import React, {useMemo} from 'react';
import CancellingIndicator from '@/components/cancelling-indicator';
import QuestionPrompt from '@/components/question-prompt';
import type {VoiceIndicatorInfo} from '@/components/status-bar';
import {TaskListDisplay} from '@/components/task-list-display';
import ToolConfirmation from '@/components/tool-confirmation';
import ToolExecutionIndicator from '@/components/tool-execution-indicator';
import {LiveCompactCounts} from '@/components/tool-result-display';
import UserInput, {type ComposerHandle} from '@/components/user-input';
import {VoiceInstallPrompt} from '@/components/voice-install-prompt';
import {useTheme} from '@/hooks/useTheme';
import type {
	QueuedUserMessage,
	QueueMoveDirection,
	UserMessageQueueDraft,
} from '@/hooks/useUserMessageQueue';
import type {PendingQuestion} from '@/tools/runtime/question-queue';
import type {PendingToolApproval} from '@/tools/runtime/tool-approval-queue';
import type {PendingToolConfirmation} from '@/tools/runtime/tool-confirm-queue';
import type {Task} from '@/tools/tasks/types';
import type {
	ContextSource,
	DevelopmentMode,
	ImageAttachment,
	TaskIndicatorInfo,
	ToolCall,
	TuneConfig,
} from '@/types';
import type {RestoredInputDraft, SubmittedInputDraft} from '@/types/hooks';
import type {PendingVoiceInstall} from '@/utils/voice-install-queue';
import type {ActiveEditorState} from '@/vscode/vscode-server';

export interface ChatInputProps {
	// Execution state
	isCancelling: boolean;
	isToolExecuting: boolean;
	isQuestionMode: boolean;

	// Tool state
	pendingToolCalls: ToolCall[];
	currentToolIndex: number;

	// Question state (ask_question tool)
	pendingQuestion: PendingQuestion | null;
	onQuestionAnswer: (answer: string) => void;

	// Subagent tool approval
	pendingSubagentApproval: PendingToolApproval | null;
	onSubagentToolApproval: (confirmed: boolean) => void;

	// Main agent tool confirmation (the unified inline approval gate)
	pendingToolConfirmation: PendingToolConfirmation | null;
	pendingVoiceInstall?: PendingVoiceInstall | null;
	onVoiceInstallConfirm?: (confirmed: boolean) => void;
	onToolConfirmation: (confirmed: boolean) => void;

	// Client state
	mcpInitialized: boolean;
	client: unknown | null;

	// Input state
	customCommands: string[];
	inputDisabled: boolean;
	onSubmittedDraft?: (draft: SubmittedInputDraft) => void;
	restoreSubmittedDraft?: RestoredInputDraft | null;
	onRestoreSubmittedDraftApplied?: () => void;
	// Set while UserInput is mounted, so Ctrl+C can clear the prompt.
	composerRef?: React.Ref<ComposerHandle>;
	queuedMessages?: QueuedUserMessage[];
	onQueueMessage?: (message: UserMessageQueueDraft) => void;
	onRemoveQueuedMessage?: (id: string) => void;
	onMoveQueuedMessage?: (id: string, direction: QueueMoveDirection) => void;
	// True when in-flight work makes Escape a cancel; lets UserInput defer to
	// the section-level global cancel handler instead of clearing the input.
	isBusy: boolean;
	developmentMode: DevelopmentMode;
	contextPercentUsed: number | null;
	contextSource: ContextSource | null;
	sessionName?: string;

	// Tool display
	compactToolCounts?: Record<string, number> | null;
	onToggleCompactDisplay?: () => void;
	compactToolDisplay?: boolean;
	liveTaskList?: Task[] | null;
	showTaskList?: boolean;
	taskListHasUnread?: boolean;
	onToggleTaskList?: () => void;

	// Handlers
	onSubmit: (
		message: string,
		displayValue: string,
		images?: ImageAttachment[],
	) => Promise<void>;
	onToggleMode: () => void;
	onToggleReasoningExpanded: () => void;
	tune?: TuneConfig;
	currentModel?: string;

	// VS Code active editor pushed from the extension (filename + optional selection)
	activeEditor?: ActiveEditorState | null;
	onDismissActiveEditor?: () => void;

	/**
	 * Fullscreen (alternate-screen) mode. Controls the footer's left margin:
	 * inline pulls back -1 to sit under the absolutely-positioned <Static>,
	 * while fullscreen stays at the padded column so it lines up with the
	 * transcript and isn't clipped by the scroll viewport's overflow="hidden".
	 */
	fullscreen?: boolean;
	isSaving?: boolean;
	voice?: VoiceIndicatorInfo | null;
	/** Follow-up command offered in the empty prompt after a turn. */
	suggestedCommand?: string | null;
	onDismissSuggestion?: () => void;
	/**
	 * Whether UserInput's `?` shortcuts overlay is open. It sizes itself as if
	 * it had the footer to itself, so the live panels above the prompt hide.
	 */
	shortcutsOverlayOpen?: boolean;
	onShortcutsOverlayChange?: (open: boolean) => void;
}

/**
 * Interactive chat input. Renders user input, tool confirmation prompts,
 * question prompts, and in-flight indicators.
 *
 * Non-interactive (`run`) mode does not route through this component —
 * see NonInteractiveShell.
 *
 * Unlike ChatHistory, this component CAN be conditionally mounted/unmounted.
 * It does not contain ink's Static component, so it's safe to hide when
 * modal dialogs are shown.
 */
export function ChatInput({
	isCancelling,
	isToolExecuting,
	isQuestionMode,
	pendingToolCalls,
	currentToolIndex,
	pendingQuestion,
	onQuestionAnswer,
	pendingSubagentApproval,
	onSubagentToolApproval,
	pendingToolConfirmation,
	pendingVoiceInstall,
	onVoiceInstallConfirm,
	onToolConfirmation,
	mcpInitialized,
	client,
	customCommands,
	inputDisabled,
	onSubmittedDraft,
	restoreSubmittedDraft,
	onRestoreSubmittedDraftApplied,
	composerRef,
	queuedMessages = [],
	onQueueMessage,
	onRemoveQueuedMessage,
	onMoveQueuedMessage,
	isBusy,
	developmentMode,
	contextPercentUsed,
	contextSource,
	sessionName,
	compactToolCounts,
	onToggleCompactDisplay,
	compactToolDisplay,
	liveTaskList,
	showTaskList = true,
	taskListHasUnread = false,
	onToggleTaskList,
	onSubmit,
	onToggleMode,
	onToggleReasoningExpanded,
	tune,
	currentModel,
	activeEditor,
	onDismissActiveEditor,
	fullscreen = false,
	isSaving,
	voice,
	suggestedCommand,
	onDismissSuggestion,
	shortcutsOverlayOpen = false,
	onShortcutsOverlayChange,
}: ChatInputProps): React.ReactElement {
	const {colors} = useTheme();
	const activeToolCall = pendingToolCalls[currentToolIndex];
	const showToolExecutionIndicator =
		isToolExecuting &&
		activeToolCall &&
		activeToolCall.function.name !== 'execute_bash' &&
		activeToolCall.function.name !== 'agent';

	const footerPadding = fullscreen ? 2 : 0;
	const showLivePanels = !shortcutsOverlayOpen;

	// Memoised: StatusBar is memo()'d, so handing it a fresh
	// object on every keystroke would re-render it for nothing.
	const taskInfo = useMemo<TaskIndicatorInfo | null>(() => {
		if (!liveTaskList || liveTaskList.length === 0) return null;
		let completedCount = 0;
		let inProgressCount = 0;
		for (const task of liveTaskList) {
			if (task.status === 'completed') completedCount++;
			else if (task.status === 'in_progress') inProgressCount++;
		}
		return {
			totalCount: liveTaskList.length,
			completedCount,
			inProgressCount,
			isHidden: !showTaskList,
			hasUnread: taskListHasUnread,
		};
	}, [liveTaskList, showTaskList, taskListHasUnread]);

	return (
		<Box flexDirection="column" marginLeft={fullscreen ? 0 : -1}>
			{/* Live compact tool counts - running tally during auto-execution */}
			{showLivePanels &&
				compactToolCounts &&
				Object.keys(compactToolCounts).length > 0 && (
					<Box paddingLeft={footerPadding}>
						<LiveCompactCounts counts={compactToolCounts} />
					</Box>
				)}

			{/* Live task list - updates in-place below tool counts, above spinner */}
			{showLivePanels &&
				showTaskList &&
				liveTaskList &&
				liveTaskList.length > 0 && (
					<Box paddingLeft={footerPadding}>
						<TaskListDisplay tasks={liveTaskList} title="Tasks" />
					</Box>
				)}

			{showLivePanels && isCancelling && (
				<Box paddingLeft={footerPadding}>
					<CancellingIndicator />
				</Box>
			)}

			{showLivePanels && showToolExecutionIndicator && (
				<Box paddingLeft={footerPadding}>
					<ToolExecutionIndicator
						toolName={activeToolCall.function.name}
						currentIndex={currentToolIndex}
						totalTools={pendingToolCalls.length}
					/>
				</Box>
			)}

			{pendingVoiceInstall && onVoiceInstallConfirm ? (
				<VoiceInstallPrompt
					missing={pendingVoiceInstall.missing}
					installDependencies={pendingVoiceInstall.installDependencies}
					onConfirm={() => onVoiceInstallConfirm(true)}
					onDecline={() => onVoiceInstallConfirm(false)}
				/>
			) : pendingSubagentApproval ? (
				<Box paddingLeft={footerPadding}>
					<ToolConfirmation
						// Force a fresh instance per queued request: without a key, React
						// reconciles the same component across queue advances and carries
						// over state (formatterPreview, hasValidationError, ...) from the
						// previous request onto the new one.
						key={pendingSubagentApproval.toolCall.id}
						toolCall={pendingSubagentApproval.toolCall}
						reason={pendingSubagentApproval.reason}
						onConfirm={onSubagentToolApproval}
						onCancel={() => onSubagentToolApproval(false)}
					/>
				</Box>
			) : /* Main agent tool confirmation (unified inline approval gate) */
			pendingToolConfirmation ? (
				<Box paddingLeft={footerPadding}>
					<ToolConfirmation
						key={pendingToolConfirmation.toolCall.id}
						toolCall={pendingToolConfirmation.toolCall}
						reason={pendingToolConfirmation.reason}
						onConfirm={onToolConfirmation}
						onCancel={() => onToolConfirmation(false)}
					/>
				</Box>
			) : /* Question Prompt (ask_question tool) */
			isQuestionMode && pendingQuestion ? (
				<Box paddingLeft={footerPadding}>
					<QuestionPrompt
						question={pendingQuestion}
						onAnswer={onQuestionAnswer}
					/>
				</Box>
			) : /* User Input */
			mcpInitialized && client ? (
				<UserInput
					ref={composerRef}
					// Inline puts the transcript at column 0 (Ink's <Static>), so the
					// prompt box drops its centring to share that left edge.
					centered={fullscreen}
					fullscreen={fullscreen}
					customCommands={customCommands}
					onSubmit={(msg, display, images) =>
						void onSubmit(msg, display, images)
					}
					onSubmittedDraft={onSubmittedDraft}
					restoreSubmittedDraft={restoreSubmittedDraft}
					onRestoreSubmittedDraftApplied={onRestoreSubmittedDraftApplied}
					onQueueMessage={onQueueMessage}
					queuedMessages={queuedMessages}
					onRemoveQueuedMessage={onRemoveQueuedMessage}
					onMoveQueuedMessage={onMoveQueuedMessage}
					disabled={inputDisabled && !isBusy}
					isBusy={isBusy}
					onToggleMode={onToggleMode}
					onToggleReasoningExpanded={onToggleReasoningExpanded}
					onToggleCompactDisplay={onToggleCompactDisplay}
					onToggleTaskList={onToggleTaskList}
					taskInfo={taskInfo}
					compactToolDisplay={compactToolDisplay}
					developmentMode={developmentMode}
					contextPercentUsed={contextPercentUsed}
					contextSource={contextSource}
					sessionName={sessionName}
					tune={tune}
					currentModel={currentModel}
					activeEditor={activeEditor}
					onDismissActiveEditor={onDismissActiveEditor}
					isSaving={isSaving}
					voice={voice}
					suggestedCommand={suggestedCommand}
					onDismissSuggestion={onDismissSuggestion}
					onShortcutsOverlayChange={onShortcutsOverlayChange}
				/>
			) : /* Client Missing */
			mcpInitialized && !client ? (
				<></>
			) : (
				/* Loading */
				<Text color={colors.secondary}>
					<Spinner type="dots" /> Loading...
				</Text>
			)}
		</Box>
	);
}
