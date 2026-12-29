import {Box, Text, useInput} from 'ink';
import React from 'react';
import {ChatHistory} from '@/app/components/chat-history';
import {ChatInput} from '@/app/components/chat-input';
import {ModalSelectors} from '@/app/components/modal-selectors';
import type {SettingsTabId} from '@/app/components/settings-constants';
import {resolveInputOwnership} from '@/app/utils/input-owner';
import {artifactManager} from '@/artifacts/artifact-manager';
import ArchitectReviewPrompt from '@/components/architect-review-prompt';
import {SessionArtifactLinks} from '@/components/artifact-links-display';
import {FileExplorer} from '@/components/file-explorer';
import {IdeSelector} from '@/components/ide-selector';
import PlanReviewPrompt from '@/components/plan-review-prompt';
import type {VoiceIndicatorInfo} from '@/components/status-bar';
import {displayCompactCountsSummary} from '@/components/tool-result-display';
import type {ComposerHandle} from '@/components/user-input';
import {getVoicePreference, subscribeToPreferences} from '@/config/preferences';
import type {useChatHandler} from '@/hooks/chat-handler';
import {lastTurnEditedFiles} from '@/hooks/chat-handler/conversation/auto-diagnostics';
import type {AppHandlers} from '@/hooks/useAppHandlers';
import type {useAppState} from '@/hooks/useAppState';
import type {useModeHandlers} from '@/hooks/useModeHandlers';
import {useTerminalRows} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {UIStateProvider} from '@/hooks/useUIState';
import type {useUserMessageQueue} from '@/hooks/useUserMessageQueue';
import {useVoice} from '@/hooks/useVoice';
import type {useVSCodeServer} from '@/hooks/useVSCodeServer';
import {hasStagedChanges} from '@/tools/git/utils';
import type {PendingToolApproval} from '@/tools/runtime/tool-approval-queue';
import type {PendingToolConfirmation} from '@/tools/runtime/tool-confirm-queue';
import type {ImageAttachment} from '@/types/core';
import type {RestoredInputDraft, SubmittedInputDraft} from '@/types/hooks';

// How long "Press Ctrl+C again to exit" waits for the second press.
const EXIT_HINT_MS = 2000;

/** App's Ctrl+C / Ctrl+D handler asks the chat UI first. */
export type InteractiveAppHandle = {
	/** Returns false when the press should exit the app. */
	handleCtrlC: () => boolean;
	/** The prompt is on screen with nothing in it, so Ctrl+D exits. */
	promptIsEmpty: () => boolean;
};

interface InteractiveAppProps {
	ref?: React.Ref<InteractiveAppHandle>;
	appState: ReturnType<typeof useAppState>;
	chatHandler: ReturnType<typeof useChatHandler>;
	modeHandlers: ReturnType<typeof useModeHandlers>;
	appHandlers: AppHandlers;
	vscodeServer: ReturnType<typeof useVSCodeServer>;
	staticComponents: React.ReactNode[];
	welcomeModulesPending?: boolean;
	hasConversationMessages?: boolean;
	liveComponent: React.ReactNode;
	pendingSubagentApproval: PendingToolApproval | null;
	handleSubagentToolApproval: (confirmed: boolean) => void;
	pendingToolConfirmation: PendingToolConfirmation | null;
	pendingVoiceInstall?:
		| import('@/utils/voice-install-queue').PendingVoiceInstall
		| null;
	onVoiceInstallConfirm?: (confirmed: boolean) => void;
	handleToolConfirmation: (confirmed: boolean) => void;
	handleQuestionAnswer: (answer: string) => void;
	handleUserSubmit: (
		message: string,
		displayValue: string,
		images?: ImageAttachment[],
	) => Promise<void>;
	userMessageQueue: ReturnType<typeof useUserMessageQueue>;
	handleIdeSelect: (ide: string) => void;
	clearKey?: string;
	/**
	 * Whether the terminal is on the alternate screen buffer (set by
	 * cli.tsx). Drives the fullscreen fixed-height layout; false renders
	 * the inline Static-based flow with native scrollback.
	 */
	altScreenActive?: boolean;
	isSaving?: boolean;
}

/**
 * The full interactive render tree: chat history + transient modals + chat
 * input. Lifted out of `App.tsx` so the orchestrator can stay focused on
 * hook composition rather than JSX wiring. Every interactive surface that
 * the user can see during a normal session lives here.
 */
export function InteractiveApp({
	ref,
	appState,
	chatHandler,
	modeHandlers,
	appHandlers,
	vscodeServer,
	staticComponents,
	welcomeModulesPending = false,
	hasConversationMessages = true,
	liveComponent,
	pendingSubagentApproval,
	handleSubagentToolApproval,
	pendingToolConfirmation,
	pendingVoiceInstall,
	onVoiceInstallConfirm,
	handleToolConfirmation,
	handleQuestionAnswer,
	handleUserSubmit,
	userMessageQueue,
	handleIdeSelect,
	clearKey,
	altScreenActive = false,
	isSaving,
}: InteractiveAppProps): React.ReactElement {
	const {colors} = useTheme();
	const nextRestoredDraftIdRef = React.useRef(1);
	// Tune / IDE are launched by closing settings first, so their exit has no way
	// to know it should land back in settings rather than in chat.
	const launchedFromSettingsRef = React.useRef(false);
	// Track which tab was active when launching Tune/IDE so we can return to it.
	const launchedFromTabRef = React.useRef<SettingsTabId | undefined>(undefined);
	const returnFromLaunchedWizard = React.useCallback(
		(exit: () => void) => () => {
			exit();
			if (launchedFromSettingsRef.current) {
				launchedFromSettingsRef.current = false;
				// Return to the tab that was active when the wizard was launched.
				modeHandlers.enterSettingsMode(launchedFromTabRef.current);
				launchedFromTabRef.current = undefined;
			}
		},
		[modeHandlers],
	);
	const [submittedDraft, setSubmittedDraft] =
		React.useState<SubmittedInputDraft | null>(null);
	const [restoredDraft, setRestoredDraft] =
		React.useState<RestoredInputDraft | null>(null);
	// The input box unmounts behind tool confirmations and pickers, so once it
	// has applied a restored draft the draft is dropped here; otherwise every
	// remount would put a long-cancelled prompt back into the input.
	const clearRestoredDraft = React.useCallback(
		() => setRestoredDraft(null),
		[],
	);
	const drainInProgressRef = React.useRef(false);
	const lastFailedDrainIdRef = React.useRef<string | null>(null);
	const [drainAttempt, setDrainAttempt] = React.useState(0);
	const agentBusy =
		appState.isCancelling ||
		chatHandler.isGenerating ||
		appState.isToolExecuting ||
		appState.abortController !== null;
	// One resolution of who owns input. The composer gate, the voice gate, the
	// Escape-cancel gate, the queue drain and transcript scrolling all read it,
	// so voice can't submit a turn behind a modal the composer is hidden for.
	const {
		composerAvailable,
		voiceInputAllowed,
		showModalSelectors,
		transcriptScrollable,
		cancellable,
		queueDrainBlocked,
	} = resolveInputOwnership({
		...appState.inputSurfaces,
		startChat: appState.startChat,
		hasPendingSubagentApproval: pendingSubagentApproval !== null,
		hasPendingToolConfirmation: pendingToolConfirmation !== null,
		agentBusy,
		hasPendingPlanProceed: appState.pendingPlanProceed !== null,
	});

	// Load voice preferences reactively for useVoice via preference store subscription
	const [voicePref, setVoicePref] = React.useState(() => getVoicePreference());

	React.useEffect(() => {
		return subscribeToPreferences(() => {
			setVoicePref(getVoicePreference());
		});
	}, []);

	const {
		state: voiceState,
		startStopRecording,
		unavailableReason: voiceUnavailableReason,
	} = useVoice({
		handleUserSubmit,
		messages: appState.messages,
		addToChatQueue: appState.addToChatQueue,
		voicePreference: voicePref,
		handleCancel: appHandlers.handleCancel,
		client: appState.client,
		isConversationComplete: appState.isConversationComplete,
		developmentMode: appState.developmentMode,
		isInputAvailable: voiceInputAllowed,
		isAgentBusy: agentBusy,
		currentProvider: appState.currentProvider,
		currentModel: appState.currentModel,
	});

	// Voice state for the mode line under the composer. Memoised so the
	// memo()'d indicator only re-renders when the state or hint changes.
	const voiceIndicator = React.useMemo<VoiceIndicatorInfo | null>(
		() =>
			voicePref.enabled
				? {
						state: voiceState,
						idleHint:
							voiceUnavailableReason ??
							(voicePref.activationMode === 'hands-free'
								? 'waiting for speech'
								: 'Ctrl+G to talk'),
					}
				: null,
		[
			voicePref.enabled,
			voicePref.activationMode,
			voiceState,
			voiceUnavailableReason,
		],
	);

	const handleToggleCompactDisplay = () => {
		const expanding = appState.compactToolDisplay;
		appState.setCompactToolDisplay(!expanding);

		// When expanding, flush accumulated counts to static
		if (expanding) {
			const counts = appState.compactToolCountsRef.current;
			if (Object.keys(counts).length > 0) {
				displayCompactCountsSummary(counts, appState.addToChatQueue);
				appState.compactToolCountsRef.current = {};
				appState.setCompactToolCounts(null);
			}
		}
	};

	const handleToggleReasoningExpanded = () => {
		appState.setReasoningExpanded(!appState.reasoningExpanded);
	};

	// After a turn that edited files, suggest a follow-up command in the empty
	// prompt: /commit when changes are already staged (it only reads the staged
	// diff), otherwise /checkpoint create. Keyed on the message count, so a slash
	// command completing - the suggested one included - doesn't bring it back.
	const [suggestedCommand, setSuggestedCommand] = React.useState<string | null>(
		null,
	);
	const suggestionKeyRef = React.useRef<number | null>(null);
	React.useEffect(() => {
		if (!appState.isConversationComplete) return;
		const key = appState.messages.length;
		if (suggestionKeyRef.current === key) return;
		suggestionKeyRef.current = key;
		if (!lastTurnEditedFiles(appState.messages)) {
			setSuggestedCommand(null);
			return;
		}
		void hasStagedChanges().then(staged => {
			if (suggestionKeyRef.current === key) {
				setSuggestedCommand(staged ? '/commit' : '/checkpoint create');
			}
		});
	}, [appState.isConversationComplete, appState.messages]);

	// Show the plan review bar when the chat handler signals that a turn which
	// STARTED in plan mode ran to completion uninterrupted (planTurnCompleted).
	// Consuming this explicit one-shot signal — rather than inferring from
	// isConversationComplete + the current mode — is what makes it correct: the
	// user can toggle modes or interrupt a running turn, and only the chat
	// handler knows whether a plan was actually produced.
	React.useEffect(() => {
		if (!appState.planTurnCompleted) return;
		appState.setPlanTurnCompleted(false);

		// Already showing (shouldn't normally happen) — nothing to do.
		if (appState.planReviewState) return;

		appState.setPlanReviewState({show: true, originalMessage: ''});
	}, [
		appState.planTurnCompleted,
		appState.planReviewState,
		appState.setPlanTurnCompleted,
		appState.setPlanReviewState,
	]);

	// Proceed: once the mode switch to 'normal' (triggered by handlePlanProceed)
	// has propagated, dispatch the "implement the plan" message. Deferring to this
	// effect is essential — dispatching inside the handler would run the turn with
	// the stale plan-mode system prompt and tools, so the model would refuse to
	// edit. The approved prompt embeds the plan loaded from the session artifact.
	React.useEffect(() => {
		if (!appState.pendingPlanProceed) return;
		if (appState.developmentMode !== 'normal') return;
		const approvedPlanMessage = appState.pendingPlanProceed;
		appState.setPendingPlanProceed(null);
		void appHandlers.handleMessageSubmit(approvedPlanMessage);
	}, [
		appState.pendingPlanProceed,
		appState.developmentMode,
		appState.setPendingPlanProceed,
		appHandlers.handleMessageSubmit,
	]);

	// Drain queued prompts only after the previous turn is fully idle and all
	// modal modes have closed (queueDrainBlocked). Command handlers and
	// conversation completion can both signal completion, so keeping the drain
	// here makes it idempotent and prevents nested or duplicate turns.
	const queuedMessageCount = userMessageQueue.queuedMessages.length;
	const queuedMessageId = userMessageQueue.queuedMessages[0]?.id;

	React.useEffect(() => {
		// Re-run after a successful dispatch settles, once its queue update has
		// rendered and the next item can be considered.
		void drainAttempt;
		if (
			queueDrainBlocked ||
			!appState.client ||
			!appState.toolManager ||
			!appState.isConversationComplete ||
			queuedMessageCount === 0 ||
			lastFailedDrainIdRef.current === queuedMessageId ||
			drainInProgressRef.current
		) {
			return;
		}

		drainInProgressRef.current = true;
		let started = false;
		const timeout = setTimeout(() => {
			started = true;
			let drainedMessageId = queuedMessageId ?? null;
			void Promise.resolve()
				.then(() =>
					userMessageQueue.drainNextMessage(async message => {
						drainedMessageId = message.id;
						await handleUserSubmit(
							message.message,
							message.displayValue,
							message.images,
						);
						return true;
					}),
				)
				.then(
					dispatched => {
						drainInProgressRef.current = false;
						if (!dispatched) {
							// Keep a failed head queued, but do not immediately re-enter
							// the effect while it still has the same identity.
							lastFailedDrainIdRef.current = drainedMessageId;
							return;
						}
						lastFailedDrainIdRef.current = null;
						// The queue state update happens before the dispatch resolves. A
						// separate render is needed to notice and drain the next item after
						// the dispatched turn returns to idle.
						setDrainAttempt(attempt => attempt + 1);
					},
					() => {
						drainInProgressRef.current = false;
						lastFailedDrainIdRef.current = drainedMessageId;
					},
				);
		}, 0);

		return () => {
			clearTimeout(timeout);
			if (!started) drainInProgressRef.current = false;
		};
	}, [
		appState.client,
		appState.isConversationComplete,
		appState.toolManager,
		queueDrainBlocked,
		handleUserSubmit,
		userMessageQueue.drainNextMessage,
		queuedMessageCount,
		queuedMessageId,
		drainAttempt,
	]);

	const recallableSubmittedDraft =
		cancellable &&
		chatHandler.isGenerating &&
		chatHandler.streamingContent === '' &&
		!appState.isToolExecuting &&
		submittedDraft !== null;

	// The first turn of a session takes a moment to become cancellable, so "not
	// cancellable" only means the turn is over once it has been, or once the
	// submission settles without starting one (a slash command).
	const draftTurnStartedRef = React.useRef(false);
	const [submitSettled, setSubmitSettled] = React.useState(false);
	React.useEffect(() => {
		if (!submittedDraft) return;

		if (cancellable) draftTurnStartedRef.current = true;
		if (
			(!cancellable && (draftTurnStartedRef.current || submitSettled)) ||
			chatHandler.streamingContent !== ''
		) {
			setSubmittedDraft(null);
		}
	}, [
		cancellable,
		chatHandler.streamingContent,
		submittedDraft,
		submitSettled,
	]);

	const handleComposerSubmit = React.useCallback(
		async (...args: Parameters<typeof handleUserSubmit>) => {
			try {
				await handleUserSubmit(...args);
			} finally {
				setSubmitSettled(true);
			}
		},
		[handleUserSubmit],
	);

	const handleSubmittedDraft = React.useCallback(
		(draft: SubmittedInputDraft) => {
			draftTurnStartedRef.current = false;
			setSubmitSettled(false);
			setSubmittedDraft({
				inputState: {
					displayValue: draft.inputState.displayValue,
					placeholderContent: {...draft.inputState.placeholderContent},
				},
				attachments: [...draft.attachments],
			});
		},
		[],
	);

	const handleRecallSubmittedDraft = React.useCallback(() => {
		if (!submittedDraft) {
			appHandlers.handleCancel();
			return;
		}

		appHandlers.handleCancel();

		if (appState.messages[appState.messages.length - 1]?.role === 'user') {
			appState.updateMessages(appState.messages.slice(0, -1));

			// In fullscreen (alt-screen) mode, the prompt bubble lives in React
			// state only — pop it so it disappears from the viewport.  In inline
			// mode the bubble has already been committed to Ink's <Static>
			// scrollback and cannot be un-printed, so popping the React element
			// would just create a mismatch; leave it in place.
			if (altScreenActive && appState.chatComponents.length > 0) {
				appState.setChatComponents(appState.chatComponents.slice(0, -1));
			}
		}

		appState.setIsCancelling(false);
		appState.setAbortController(null);
		setRestoredDraft({
			id: nextRestoredDraftIdRef.current++,
			inputState: {
				displayValue: submittedDraft.inputState.displayValue,
				placeholderContent: {...submittedDraft.inputState.placeholderContent},
			},
			attachments: [...submittedDraft.attachments],
		});
		setSubmittedDraft(null);
	}, [
		appHandlers.handleCancel,
		altScreenActive,
		appState.messages,
		appState.updateMessages,
		appState.chatComponents,
		appState.setChatComponents,
		appState.setIsCancelling,
		appState.setAbortController,
		submittedDraft,
	]);

	// Single, always-mounted authority for Escape -> cancel. Because this lives
	// at the section level (never swapped out like the ChatInput children), it
	// fires on the FIRST press no matter what is running: an LLM message, a
	// regular tool behind ToolExecutionIndicator, a bash command, or a subagent.
	// `isActive` keeps it dormant when there's nothing to cancel, so idle Escape
	// still drives the clear-input behaviour in UserInput.
	const composerRef = React.useRef<ComposerHandle>(null);
	const cancelInFlight = () => {
		// Text typed since stays where it is; the sent prompt is in history.
		const composerIsFree = composerRef.current?.isEmpty() ?? true;
		if (recallableSubmittedDraft && composerIsFree) {
			handleRecallSubmittedDraft();
			return;
		}

		appHandlers.handleCancel();
	};
	useInput(
		(_input, key) => {
			if (key.escape) {
				cancelInFlight();
			}
		},
		{isActive: cancellable},
	);

	// Ctrl+C cancels a running turn, else clears the prompt, else asks for a
	// second press, so a reflex press can't end the session. Unlike Escape it
	// cancels behind decision prompts too (Escape declines there; a cancelled
	// turn releases them). Once a cancel is in flight it moves on to the exit
	// hint, so a turn that ignores the abort can't trap the user.
	const ctrlCCancels = agentBusy && !appState.isCancelling;
	const [exitHintShown, setExitHintShown] = React.useState(false);
	const exitHintTimerRef = React.useRef<NodeJS.Timeout | null>(null);
	const hideExitHint = React.useCallback(() => {
		if (exitHintTimerRef.current) clearTimeout(exitHintTimerRef.current);
		exitHintTimerRef.current = null;
		setExitHintShown(false);
	}, []);
	// Stop a pending timer on unmount.
	React.useEffect(() => hideExitHint, [hideExitHint]);
	React.useImperativeHandle(ref, () => ({
		handleCtrlC: () => {
			const secondPress = exitHintTimerRef.current !== null;
			hideExitHint();
			if (ctrlCCancels) {
				cancelInFlight();
				return true;
			}
			if (composerRef.current?.clearDraft()) return true;
			if (secondPress) return false;
			setExitHintShown(true);
			exitHintTimerRef.current = setTimeout(hideExitHint, EXIT_HINT_MS);
			return true;
		},
		promptIsEmpty: () => composerRef.current?.isEmpty() ?? false,
	}));
	// Any other key ends the window: a later Ctrl+C is a first press again.
	// Always subscribed and gated on the timer, so the key right after the
	// first press is seen even before an isActive change would take effect.
	useInput((input, key) => {
		if (exitHintTimerRef.current && !(key.ctrl && input === 'c')) {
			hideExitHint();
		}
	});

	const isVoiceInputAppropriate =
		Boolean(voicePref.enabled) && voiceInputAllowed;

	// Push-to-talk keybinding (Ctrl+G) avoids the existing Ctrl+T task-list binding.
	useInput(
		(input, key) => {
			if (key.ctrl && input === 'g') {
				void startStopRecording();
			}
		},
		{isActive: isVoiceInputAppropriate},
	);

	// Fullscreen layout if and only if cli.tsx put us on the alternate
	// screen. Inline mode (--no-alt-screen / alternateScreen:false pref),
	// test renderers, and piped stdout all use the classic flow layout
	// with Static + native scrollback.
	const fullscreen = altScreenActive;
	const terminalRows = useTerminalRows();
	// UserInput's `?` overlay takes over PgUp/PgDn and sizes itself as if it
	// had the footer to itself, so the transcript stops paging and the rows
	// around the composer hide while it is open.
	const [shortcutsOverlayOpen, setShortcutsOverlayOpen] = React.useState(false);
	const [transcriptMode, setTranscriptMode] = React.useState(false);
	const handleDumpTranscript = React.useCallback((text: string) => {
		setTranscriptMode(false);
		if (!process.stdout.isTTY) {
			process.stdout.write(`${text}\n`);
			return;
		}
		// Leave the alternate screen so the dump lands in the real
		// scrollback, then return to the fullscreen UI on the next render.
		process.stdout.write('\u001B[?1049l');
		process.stdout.write(`${text}\n`);
		process.stdout.write('\u001B[?1049h');
	}, []);
	const artifactRefreshKey = `${appState.isConversationComplete}:${
		appState.planReviewState?.show ?? false
	}:${appState.liveTaskList?.map(task => `${task.id}:${task.status}`).join(',') ?? ''}`;
	return (
		// One provider for the whole interactive tree, not just the composer.
		// FileExplorer reads the same context to hand its selection over as
		// pending file mentions, and it renders while ChatInput is unmounted
		// (explorer mode sets activeMode) — a provider scoped to the composer
		// would both throw for the explorer and lose the handoff on the way
		// back.
		<UIStateProvider>
			{/* Fullscreen layout on the alternate screen buffer: the root Box is
			    pinned to the exact terminal height so the frame can never exceed
			    the viewport. The chat area (ChatHistory) flexes and clips at the
			    top; everything below it (modals, status line, input) keeps its
			    natural height, so Yoga shrinks the chat area to make room — the
			    input can never be pushed off-screen. */}
			<Box
				flexDirection="column"
				padding={1}
				width="100%"
				height={fullscreen ? terminalRows : undefined}
			>
				{/* Chat area — fullscreen bottom-anchored viewport */}
				<ChatHistory
					startChat={appState.startChat}
					staticComponents={staticComponents}
					welcomeModulesPending={welcomeModulesPending}
					hasConversationMessages={hasConversationMessages}
					queuedComponents={appState.chatComponents}
					liveComponent={liveComponent}
					renderLastQueuedComponentLive={recallableSubmittedDraft}
					clearKey={clearKey}
					fullscreen={fullscreen}
					scrollActive={transcriptScrollable && !shortcutsOverlayOpen}
					transcriptMode={transcriptMode}
					onTranscriptModeChange={setTranscriptMode}
					onDumpTranscript={handleDumpTranscript}
				/>

				{/* Footer: modals, input. flexShrink=0 so the chat viewport above
			    absorbs ALL vertical shrink — without it Yoga crushes the
			    input box when the transcript is tall. */}
				<Box flexDirection="column" flexShrink={0}>
					{appState.planReviewState?.show && (
						<Box
							marginLeft={fullscreen ? 0 : -1}
							paddingLeft={fullscreen ? 2 : 0}
							flexDirection="column"
						>
							<PlanReviewPrompt
								artifactPath={
									appState.currentSessionId
										? artifactManager.tryGetArtifactPath(
												appState.currentSessionId,
												'implementation_plan',
											)
										: undefined
								}
								onProceed={appHandlers.handlePlanProceed}
								onAskMore={() => void appHandlers.handlePlanAskMore()}
								onModify={appHandlers.handlePlanModify}
								onDismiss={appHandlers.handlePlanModify}
							/>
						</Box>
					)}

					{appState.architectReviewState?.show && (
						<Box
							marginLeft={fullscreen ? 0 : -1}
							paddingLeft={fullscreen ? 2 : 0}
							flexDirection="column"
						>
							<ArchitectReviewPrompt
								filesChanged={appState.architectReviewState.filesChanged}
								filesMissing={appState.architectReviewState.filesMissing}
								onKeep={() => void appHandlers.handleArchitectKeep()}
								onRevert={() => void appHandlers.handleArchitectRevert()}
								// Forward what the user typed. A zero-arg arrow here silently
								// dropped it and sent a fixed string instead, so the revise
								// box collected instructions the model never saw.
								onRevertAndRevise={instructions =>
									void appHandlers.handleArchitectRevertAndRevise(instructions)
								}
							/>
						</Box>
					)}

					{appState.isExplorerMode && (
						<Box
							marginLeft={fullscreen ? 0 : -1}
							paddingLeft={fullscreen ? 2 : 0}
							flexDirection="column"
						>
							<FileExplorer onClose={modeHandlers.handleExplorerCancel} />
						</Box>
					)}

					{appState.isIdeSelectionMode && (
						<Box
							marginLeft={fullscreen ? 0 : -1}
							paddingLeft={fullscreen ? 2 : 0}
							flexDirection="column"
						>
							<IdeSelector
								onSelect={ide => {
									// Completing lands in chat so the result is visible.
									launchedFromSettingsRef.current = false;
									handleIdeSelect(ide);
								}}
								onCancel={returnFromLaunchedWizard(
									modeHandlers.handleIdeSelectionCancel,
								)}
							/>
						</Box>
					)}

					{showModalSelectors && (
						<Box
							marginLeft={fullscreen ? 0 : -1}
							paddingLeft={fullscreen ? 2 : 0}
							flexDirection="column"
						>
							<ModalSelectors
								activeMode={appState.activeMode}
								isSettingsMode={appState.isSettingsMode}
								settingsInitialTab={appState.settingsActiveTab}
								onSettingsTabChange={appState.setSettingsActiveTab}
								showAllSessions={appState.showAllSessions}
								currentModel={appState.currentModel}
								currentProvider={appState.currentProvider}
								checkpointLoadData={appState.checkpointLoadData}
								onModelSelect={modeHandlers.handleModelSelect}
								onModelSelectionCancel={modeHandlers.handleModelSelectionCancel}
								onModelDatabaseCancel={modeHandlers.handleModelDatabaseCancel}
								onConfigWizardComplete={modeHandlers.handleConfigWizardComplete}
								onConfigWizardCancel={modeHandlers.handleConfigWizardCancel}
								onSettingsCancel={modeHandlers.handleSettingsCancel}
								onProvidersChanged={modeHandlers.reloadProviders}
								onMcpChanged={modeHandlers.reloadMcpServers}
								onLaunchTune={() => {
									// Capture the current tab before closing settings.
									launchedFromTabRef.current = appState.settingsActiveTab;
									launchedFromSettingsRef.current = true;
									modeHandlers.handleSettingsCancel();
									modeHandlers.enterTune();
								}}
								onLaunchIde={() => {
									// Capture the current tab before closing settings.
									launchedFromTabRef.current = appState.settingsActiveTab;
									launchedFromSettingsRef.current = true;
									modeHandlers.handleSettingsCancel();
									modeHandlers.enterIdeSelectionMode();
								}}
								tuneConfig={appState.tune}
								onTuneSelect={config => {
									// Tune clears the conversation and prints a summary — land in
									// chat so that output isn't hidden behind the settings panel.
									launchedFromSettingsRef.current = false;
									return modeHandlers.handleTuneSelect(config);
								}}
								onTuneCancel={returnFromLaunchedWizard(
									modeHandlers.handleTuneCancel,
								)}
								onCheckpointSelect={appHandlers.handleCheckpointSelect}
								onCheckpointCancel={appHandlers.handleCheckpointCancel}
								onSessionSelect={sessionId =>
									void appHandlers.handleSessionSelect(sessionId)
								}
								onSessionCancel={appHandlers.handleSessionCancel}
								onSessionDelete={sessionId =>
									appHandlers.deleteSession(sessionId)
								}
								onSessionPin={(sessionId, pinned) =>
									appHandlers.setSessionPinned(sessionId, pinned)
								}
							/>
						</Box>
					)}

					{composerAvailable && (
						<ChatInput
							isCancelling={appState.isCancelling}
							isToolExecuting={appState.isToolExecuting}
							isQuestionMode={appState.isQuestionMode}
							pendingToolCalls={appState.pendingToolCalls}
							currentToolIndex={appState.currentToolIndex}
							pendingQuestion={appState.pendingQuestion}
							onQuestionAnswer={handleQuestionAnswer}
							mcpInitialized={appState.mcpInitialized}
							customCommands={Array.from(appState.customCommandCache.keys())}
							inputDisabled={transcriptMode}
							onSubmittedDraft={handleSubmittedDraft}
							restoreSubmittedDraft={restoredDraft}
							onRestoreSubmittedDraftApplied={clearRestoredDraft}
							composerRef={composerRef}
							queuedMessages={userMessageQueue.queuedMessages}
							onQueueMessage={userMessageQueue.enqueueMessage}
							onRemoveQueuedMessage={userMessageQueue.removeMessage}
							onMoveQueuedMessage={userMessageQueue.moveMessage}
							isBusy={cancellable}
							developmentMode={appState.developmentMode}
							contextPercentUsed={appState.contextPercentUsed}
							contextSource={appState.contextSource}
							sessionName={appState.sessionName || undefined}
							compactToolCounts={appState.compactToolCounts}
							compactToolDisplay={appState.compactToolDisplay}
							liveTaskList={appState.liveTaskList}
							showTaskList={appState.showTaskList}
							taskListHasUnread={appState.taskListHasUnread}
							onToggleTaskList={appState.toggleTaskList}
							onToggleCompactDisplay={handleToggleCompactDisplay}
							pendingSubagentApproval={pendingSubagentApproval}
							onSubagentToolApproval={handleSubagentToolApproval}
							pendingToolConfirmation={pendingToolConfirmation}
							pendingVoiceInstall={pendingVoiceInstall}
							onVoiceInstallConfirm={onVoiceInstallConfirm}
							onToolConfirmation={handleToolConfirmation}
							onSubmit={handleComposerSubmit}
							activeEditor={vscodeServer.activeEditor}
							onDismissActiveEditor={vscodeServer.dismissActiveEditor}
							onToggleMode={appHandlers.handleToggleDevelopmentMode}
							onToggleReasoningExpanded={handleToggleReasoningExpanded}
							tune={appState.tune}
							currentModel={appState.currentModel}
							fullscreen={fullscreen}
							isSaving={isSaving}
							voice={voiceIndicator}
							suggestedCommand={suggestedCommand}
							onDismissSuggestion={() => setSuggestedCommand(null)}
							shortcutsOverlayOpen={shortcutsOverlayOpen}
							onShortcutsOverlayChange={setShortcutsOverlayOpen}
						/>
					)}

					{/* Outside ChatInput so it shows over modals and prompts too. */}
					{exitHintShown && (
						<Box marginLeft={fullscreen ? 2 : 1}>
							<Text color={colors.secondary}>Press Ctrl+C again to exit</Text>
						</Box>
					)}

					{/* Artifact shortcuts sit below the input alongside the mode
				    indicator — everything ambient lives under the composer. The
				    marginLeft mirrors ChatInput's own offset so the row lines up
				    with the mode line rather than sitting one column in. Hidden,
				    not unmounted, under the shortcuts overlay so closing it does
				    not refetch the links. */}
					<Box
						marginLeft={fullscreen ? 0 : -1}
						display={shortcutsOverlayOpen ? 'none' : 'flex'}
					>
						<SessionArtifactLinks
							sessionId={appState.currentSessionId}
							refreshKey={artifactRefreshKey}
						/>
					</Box>
				</Box>
			</Box>
		</UIStateProvider>
	);
}
