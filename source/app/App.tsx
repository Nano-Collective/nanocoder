import {Box, Text, useApp, useInput} from 'ink';
import Spinner from 'ink-spinner';
import React, {useMemo} from 'react';
import {createStaticComponents} from '@/app/components/app-container';
import {NonInteractiveShell} from '@/app/components/non-interactive-shell';
import {shouldDetachSubagentForPrompt} from '@/app/helpers';
import {useAppLogging} from '@/app/hooks/useAppLogging';
import {useGlobalHandlerQueues} from '@/app/hooks/useGlobalHandlerQueues';
import {
	useUserSubmit,
	useVSCodePromptDispatcher,
} from '@/app/hooks/useVSCodePromptHandling';
import {
	InteractiveApp,
	type InteractiveAppHandle,
} from '@/app/sections/interactive-app';
import type {AppProps} from '@/app/types';
import {isExitKeyPress} from '@/app/utils/exit-keys';
import AssistantReasoning from '@/components/assistant-reasoning';
import {SuccessMessage, WarningMessage} from '@/components/message-box';
import {warningMsg} from '@/components/message-factory';
import {setGlobalMessageQueue} from '@/components/message-queue';
import SecurityDisclaimer from '@/components/security-disclaimer';
import StreamingMessage from '@/components/streaming-message';
import StreamingReasoning from '@/components/streaming-reasoning';
import {SubagentView} from '@/components/subagent-view';
import {
	shouldPromptExtensionInstall,
	VSCodeExtensionPrompt,
} from '@/components/vscode-extension-prompt';
import WelcomeMessage from '@/components/welcome-message';
import {getAppConfig, loadDefaultMode} from '@/config/index';
import {
	getPreferencesVersion,
	getPrivacyPreference,
	subscribeToPreferences,
	updateSelectedTheme,
} from '@/config/preferences';
import {getThemeColors} from '@/config/themes';
import {PrivacyContext} from '@/context/privacy-context';
import {useChatHandler} from '@/hooks/chat-handler';
import {loadBannerModules} from '@/hooks/use-banner-modules';
import {useAdditionalDirectories} from '@/hooks/useAdditionalDirectories';
import {useAppHandlers} from '@/hooks/useAppHandlers';
import {
	attachSubagentExecutor,
	useAppInitialization,
} from '@/hooks/useAppInitialization';
import {useAppState} from '@/hooks/useAppState';
import {useContextPercentage} from '@/hooks/useContextPercentage';
import {useDirectoryTrust} from '@/hooks/useDirectoryTrust';
import {useModeHandlers} from '@/hooks/useModeHandlers';
import {useNonInteractiveMode} from '@/hooks/useNonInteractiveMode';
import {useNotifications} from '@/hooks/useNotifications';
import {useSessionAutosave} from '@/hooks/useSessionAutosave';
import {useTerminalTitle} from '@/hooks/useTerminalTitle';
import {useTerminalRows} from '@/hooks/useTerminalWidth';
import {ThemeContext} from '@/hooks/useTheme';
import {TitleShapeContext, updateTitleShape} from '@/hooks/useTitleShape';
import {UIStateProvider} from '@/hooks/useUIState';
import {useUserMessageQueue} from '@/hooks/useUserMessageQueue';
import {useVSCodeServer} from '@/hooks/useVSCodeServer';
import {setAutoCommitClient} from '@/services/auto-commit';
import {CheckpointManager} from '@/services/checkpoint-manager';
import {setNotificationsConfig} from '@/services/notifications';
import {getProjectRoot} from '@/services/session-cwd';
import {getAllSubagentProgress} from '@/services/subagent-events';
import {
	resolveTerminalTitleEnabled,
	type TerminalTitleState,
} from '@/terminal/terminal-title';
import type {ThemePreset, TitleShape} from '@/types/ui';
import {generateKey} from '@/utils/key-generator';
import {createPinoLogger} from '@/utils/logging/pino-logger';
import {getShutdownManager} from '@/utils/shutdown';
import {takeLegacyVscodeDeprecationNotice} from '@/vscode/deprecation';
import {isExtensionInstalled} from '@/vscode/extension-installer';

// Rows the interactive frame keeps for itself in fullscreen: the root box's
// top and bottom padding, plus the input footer below the chat viewport
// (input box, its border and the mode indicator).
const FULLSCREEN_CHROME_ROWS = 7;

export default function App({
	vscodeMode = false,
	vscodePort,
	nonInteractivePrompt,
	nonInteractiveMode = false,
	cliProvider,
	cliModel,
	cliMode,
	trustDirectory = false,
	altScreenActive = false,
	terminalTitleDisabled = false,
	initialSession,
	startupNotice,
	openSessionSelectorOnStart = false,
}: AppProps) {
	// Resolve the initial development mode with this precedence:
	// 1. --mode CLI flag (highest priority)
	// 2. Non-interactive (run) mode → auto-accept
	// 3. defaultMode from agents.config.json
	// 4. 'normal' (final fallback)
	// Only consumed once by useAppState's initial state — memoized so we
	// don't re-read agents.config.json on every render.
	const initialDevelopmentMode = useMemo(
		() =>
			cliMode ??
			(nonInteractiveMode ? 'auto-accept' : (loadDefaultMode() ?? 'normal')),
		[cliMode, nonInteractiveMode],
	);
	// Memoize the logger to prevent recreation on every render
	const logger = useMemo(() => createPinoLogger(), []);

	// Use extracted hooks
	const appState = useAppState(initialDevelopmentMode);
	const preferencesVersion = React.useSyncExternalStore(
		subscribeToPreferences,
		getPreferencesVersion,
	);

	const privacyEnabled = React.useMemo(() => {
		void preferencesVersion;
		return getPrivacyPreference();
	}, [preferencesVersion]);
	const userMessageQueue = useUserMessageQueue();
	const {exit} = useApp();
	const {isTrusted, handleConfirmTrust, isTrustLoading, isTrustedError} =
		useDirectoryTrust();

	// Ephemeral trust override for non-interactive `--trust-directory` runs.
	// Bypasses the disclaimer without touching the preferences file.
	const primaryTrusted = isTrusted || (nonInteractiveMode && trustDirectory);
	const additionalTrust = useAdditionalDirectories(
		primaryTrusted,
		nonInteractiveMode && trustDirectory,
	);
	const isEffectivelyTrusted = primaryTrusted && additionalTrust.ready;

	// VS Code extension installation prompt state
	const [showExtensionPrompt, setShowExtensionPrompt] = React.useState(
		() => vscodeMode && shouldPromptExtensionInstall(),
	);
	const [extensionPromptComplete, setExtensionPromptComplete] =
		React.useState(false);

	// Conversation ID to force re-render of all content on /clear
	const [conversationId, setConversationId] = React.useState(() =>
		crypto.randomUUID(),
	);

	// Track whether we should show welcome (reset on /clear to clear banner)
	const [showWelcome, setShowWelcome] = React.useState(true);

	// Exit WITHOUT unmounting Ink first: the shutdown manager's
	// 'tui-exit-render' handler (cli.tsx) erases the live region and prints
	// the farewell — ink's clear() only works while still mounted. A second
	// Ctrl+C while shutdown is in flight force-quits immediately.
	const isExitingRef = React.useRef(false);
	const handleExit = () => {
		if (isExitingRef.current) {
			exit();
			process.exit(0);
		}
		isExitingRef.current = true;
		void getShutdownManager().gracefulShutdown(0);
	};

	// Mirror of attachedAgentId that updates synchronously, so rapid Ctrl+S
	// presses cycle correctly even before React commits the previous change.
	const attachedAgentIdRef = React.useRef(appState.attachedAgentId);
	React.useEffect(() => {
		attachedAgentIdRef.current = appState.attachedAgentId;
	}, [appState.attachedAgentId]);

	// Attach/cycle/detach the subagent inspector. The transcript renders
	// through <Static> (append-only, permanent scrollback), so switching
	// views needs the same treatment as /clear: wipe the real terminal, then
	// let the remounted <Static> (keyed by agentId / conversationId) reprint.
	const changeAttachedAgent = React.useCallback(
		(nextAgentId: string | null) => {
			if (attachedAgentIdRef.current === nextAgentId) {
				return;
			}
			attachedAgentIdRef.current = nextAgentId;
			if (!altScreenActive && process.stdout.isTTY) {
				process.stdout.write('\x1B[2J\x1B[3J\x1B[H');
			}
			appState.setAttachedAgentId(nextAgentId);
		},
		[altScreenActive, appState.setAttachedAgentId],
	);

	const hasPendingPromptRef = React.useRef(false);

	// Ink's built-in exitOnCtrlC is disabled (cli.tsx) so Ctrl+C can run
	// the same graceful path as /exit instead of abandoning the last frame.
	// isExitKeyPress decides when Ctrl+C / Ctrl+D exit.
	const interactiveAppRef = React.useRef<InteractiveAppHandle>(null);
	useInput((input, key) => {
		if (
			isExitKeyPress(input, key, {
				exiting: isExitingRef.current,
				// The rendered value, not attachedAgentIdRef: SubagentView may
				// detach (and clear the ref) earlier in this same keypress.
				subagentAttached: appState.attachedAgentId !== null,
				chat: interactiveAppRef.current,
			})
		) {
			handleExit();
		}
		if (key.ctrl && input === 's') {
			if (hasPendingPromptRef.current) {
				return;
			}
			const progresses = Array.from(getAllSubagentProgress().entries());
			const runningAgents = progresses
				.filter(([_, p]) => p.status !== 'complete' && p.status !== 'error')
				.map(([id]) => id);

			const current = attachedAgentIdRef.current;
			if (runningAgents.length === 0) {
				changeAttachedAgent(null);
			} else if (!current) {
				changeAttachedAgent(runningAgents[0]);
			} else {
				const currentIndex = runningAgents.indexOf(current);
				changeAttachedAgent(
					currentIndex === -1
						? runningAgents[0]
						: runningAgents[(currentIndex + 1) % runningAgents.length],
				);
			}
		}
	});

	// VS Code → chat plumbing. The dispatcher is created up front because
	// useVSCodeServer needs `onPrompt` immediately, and `handleUserSubmit`
	// is bound after appHandlers exists (it needs handleMessageSubmit).
	const vscodePromptDispatcher = useVSCodePromptDispatcher({logger});

	const effectiveVscodeEnabled = vscodeMode || appState.isVscodeEnabled;

	const vscodeServer = useVSCodeServer({
		enabled: effectiveVscodeEnabled,
		port: vscodePort,
		currentModel: appState.currentModel,
		currentProvider: appState.currentProvider,
		onPrompt: vscodePromptDispatcher.handleVSCodePrompt,
	});

	// Create theme context value (memoized to prevent unnecessary re-renders)
	const themeContextValue = React.useMemo(
		() => ({
			currentTheme: appState.currentTheme,
			colors: getThemeColors(appState.currentTheme),
			setCurrentTheme: (theme: ThemePreset) => {
				appState.setCurrentTheme(theme);
				updateSelectedTheme(theme);
			},
		}),
		[appState.currentTheme, appState.setCurrentTheme],
	);

	// Create title shape context value (memoized to prevent unnecessary re-renders)
	// `setCurrentTitleShape` is a preview-only update (no persistence); `commitTitleShape`
	// persists. Decoupling the two lets a selector navigate/highlight without writing to
	// disk — the shape is only saved when the user confirms (Enter).
	const titleShapeContextValue = React.useMemo(
		() => ({
			currentTitleShape: appState.currentTitleShape,
			setCurrentTitleShape: (shape: TitleShape) => {
				appState.setCurrentTitleShape(shape);
			},
			commitTitleShape: (shape: TitleShape) => {
				appState.setCurrentTitleShape(shape);
				updateTitleShape(shape);
			},
		}),
		[appState.currentTitleShape, appState.setCurrentTitleShape],
	);

	// Initialize global message queue on component mount
	React.useEffect(() => {
		setGlobalMessageQueue(appState.addToChatQueue);

		logger.debug('Global message queue initialized', {
			chatQueueFunction: 'addToChatQueue',
		});
	}, [appState.addToChatQueue, logger]);

	// Question + subagent tool approval queues plumbed through global handlers.
	const {
		handleQuestionAnswer,
		pendingSubagentApproval,
		handleSubagentToolApproval,
		pendingToolConfirmation,
		handleToolConfirmation,
		pendingVoiceInstall,
		handleVoiceInstallConfirm,
	} = useGlobalHandlerQueues({
		setPendingQuestion: appState.setPendingQuestion,
		setIsQuestionMode: appState.setIsQuestionMode,
		nonInteractiveMode,
	});

	// Detach from SubagentView whenever an approval, confirmation, or question
	// prompt becomes pending: those prompts render inside InteractiveApp, which
	// is unmounted while attached.
	const hasPendingPrompt = shouldDetachSubagentForPrompt({
		pendingSubagentApproval,
		pendingToolConfirmation,
		isQuestionMode: appState.isQuestionMode,
		pendingVoiceInstall,
	});
	hasPendingPromptRef.current = hasPendingPrompt;
	React.useEffect(() => {
		if (appState.attachedAgentId !== null && hasPendingPrompt) {
			changeAttachedAgent(null);
		}
	}, [appState.attachedAgentId, hasPendingPrompt, changeAttachedAgent]);

	// Auto-commit writes its commit messages with the session's current client.
	// Synced here rather than at each setClient call so /model, /provider and
	// mode-provider switches are all picked up.
	React.useEffect(() => {
		setAutoCommitClient(appState.client);
	}, [appState.client]);

	// Same for the subagents that inherit the session's provider and model.
	React.useEffect(() => {
		if (appState.client && appState.toolManager) {
			attachSubagentExecutor(
				appState.toolManager,
				appState.client,
				appState.developmentModeRef,
			);
		}
	}, [appState.client, appState.toolManager, appState.developmentModeRef]);

	// Initialize notifications config from app config (once)
	React.useEffect(() => {
		const config = getAppConfig();
		if (config.notifications) {
			setNotificationsConfig(config.notifications);
		}
	}, []);

	const handleApiCallComplete = React.useCallback(
		(record: import('@/types').ApiCallRecord) => {
			appState.setApiCallHistory(prev => [...prev, record]);
			// Lifetime /stats: tokens + estimated cost (never blocks UI).
			void import('@/stats/record')
				.then(({recordApiCallForStats}) => recordApiCallForStats(record))
				.catch(() => {
					/* ignore */
				});
		},
		[appState.setApiCallHistory],
	);

	// Setup chat handler
	const chatHandler = useChatHandler({
		client: appState.client,
		toolManager: appState.toolManager,
		customCommandLoader: appState.customCommandLoader,
		messages: appState.messages,
		setMessages: appState.updateMessages,
		currentProvider: appState.currentProvider,
		currentModel: appState.currentModel,
		setIsCancelling: appState.setIsCancelling,
		addToChatQueue: appState.addToChatQueue,
		abortController: appState.abortController,
		setAbortController: appState.setAbortController,
		developmentMode: appState.developmentMode,
		developmentModeRef: appState.developmentModeRef,
		nonInteractiveMode,
		onConversationComplete: () => {
			appState.setIsConversationComplete(true);
			appState.setCompactToolCounts(null);
			appState.compactToolCountsRef.current = {};
			appState.setLiveTaskList(null);
		},
		// A turn that started in plan mode finished uninterrupted — a plan was
		// produced. Flag it so the interactive UI can show the plan review bar.
		onPlanTurnComplete: () => {
			appState.setPlanTurnCompleted(true);
		},
		onArchitectTurnComplete: async checkpointName => {
			// Nothing awaits this callback, so an unhandled rejection here would
			// surface as a process-level warning and the gate would simply never
			// appear - the turn's changes silently unreviewed. Fall back to
			// showing the bar with the name we already have.
			try {
				const checkpointManager = new CheckpointManager(getProjectRoot());
				// List what the turn actually changed, not every path it set out
				// to touch: a rejected or no-op edit is still checkpointed.
				const {filesChanged, filesMissing} =
					await checkpointManager.getChangesSince(checkpointName);

				// Every mutation failed or was a no-op: there is nothing to
				// review, so release the checkpoint instead of opening an empty
				// gate that blocks the prompt.
				if (filesChanged.length === 0 && filesMissing.length === 0) {
					await checkpointManager
						.deleteCheckpoint(checkpointName)
						.catch(() => {});
					return;
				}

				appState.setArchitectReviewState({
					show: true,
					checkpointName,
					filesChanged,
					filesMissing,
				});
			} catch {
				appState.setArchitectReviewState({
					show: true,
					checkpointName,
					filesChanged: [],
					filesMissing: [],
				});
			}
		},
		reasoningExpandedRef: appState.reasoningExpandedRef,
		compactToolDisplayRef: appState.compactToolDisplayRef,
		onSetCompactToolCounts: appState.setCompactToolCounts,
		compactToolCountsRef: appState.compactToolCountsRef,
		onSetLiveTaskList: appState.setLiveTaskList,
		setLiveComponent: appState.setLiveComponent,
		setLastApiUsage: appState.setLastApiUsage,
		onApiCallComplete: handleApiCallComplete,
		tune: appState.tune,
		subagentsReady: appState.subagentsReady,
		privacySessionMapRef: appState.privacySessionMapRef,
		privacyEnabled,
		ensureCurrentSessionId: appState.ensureCurrentSessionId,
	});

	// Desktop notifications on state transitions. The unified tool flow drives
	// confirmation through pendingToolConfirmation (not appState.isToolConfirmationMode),
	// so derive the signal from it — otherwise the "tool needs approval"
	// notification never fires and "generation complete" misfires when a prompt
	// appears. Execution runs with isGenerating=true, so isToolExecuting is no
	// longer a distinct signal here.
	useNotifications({
		isToolConfirmationMode: pendingToolConfirmation !== null,
		isQuestionMode: appState.isQuestionMode,
		isGenerating: chatHandler.isGenerating,
		isToolExecuting: false,
	});

	// Mirror the project/session name and state into the terminal title, so a
	// tab waiting for approval is visible from the tab bar. Off when the run is
	// not interactive (the title would flash and be restored immediately) or
	// when `--no-title` / `NANOCODER_TERMINAL_TITLE` / `nanocoder.terminalTitle`
	// turns it off.
	const terminalTitleEnabled = React.useMemo(
		() =>
			!nonInteractiveMode &&
			resolveTerminalTitleEnabled({
				configured: getAppConfig().terminalTitle,
				noTitle: terminalTitleDisabled,
			}),
		[nonInteractiveMode, terminalTitleDisabled],
	);
	const terminalTitleState: TerminalTitleState =
		pendingToolConfirmation !== null || pendingSubagentApproval !== null
			? 'needs-approval'
			: appState.isQuestionMode
				? 'needs-answer'
				: chatHandler.isGenerating || appState.isToolExecuting
					? 'working'
					: 'idle';
	useTerminalTitle({
		enabled: terminalTitleEnabled,
		sessionName: appState.sessionName,
		state: terminalTitleState,
	});

	// Track context window usage percentage
	useContextPercentage({
		currentModel: appState.currentModel,
		currentProvider: appState.currentProvider,
		currentProviderConfig: appState.currentProviderConfig,
		messages: appState.messages,
		tokenizer: appState.tokenizer,
		getMessageTokens: appState.getMessageTokens,
		toolManager: appState.toolManager,
		streamingTokenCount: chatHandler.tokenCount,
		contextLimit: appState.contextLimit,
		lastApiUsage: appState.lastApiUsage,
		setContextPercentUsed: appState.setContextPercentUsed,
		setContextLimit: appState.setContextLimit,
		setContextSource: appState.setContextSource,
		developmentMode: appState.developmentMode,
		tune: appState.tune,
	});

	// All app-level structured logging lives in this hook so the orchestrator
	// stays focused on render/state composition.
	useAppLogging({
		logger,
		vscodeMode,
		vscodePort,
		developmentMode: appState.developmentMode,
		client: appState.client,
		currentProvider: appState.currentProvider,
		currentModel: appState.currentModel,
		toolManager: appState.toolManager,
		mcpInitialized: appState.mcpInitialized,
		mcpServersStatus: appState.mcpServersStatus,
		updateInfo: appState.updateInfo,
		activeMode: appState.activeMode,
		isToolExecuting: appState.isToolExecuting,
		isToolConfirmationMode: appState.isToolConfirmationMode,
		pendingToolCallsLength: appState.pendingToolCalls.length,
		isGenerating: chatHandler.isGenerating,
	});

	// Setup initialization
	const appInitialization = useAppInitialization({
		setClient: appState.setClient,
		setCurrentModel: appState.setCurrentModel,
		setCurrentProvider: appState.setCurrentProvider,
		setCurrentProviderConfig: appState.setCurrentProviderConfig,
		setToolManager: appState.setToolManager,
		setCustomCommandLoader: appState.setCustomCommandLoader,
		setCustomCommandExecutor: appState.setCustomCommandExecutor,
		setCustomCommandCache: appState.setCustomCommandCache,
		setStartChat: appState.setStartChat,
		setMcpInitialized: appState.setMcpInitialized,
		setUpdateInfo: appState.setUpdateInfo,
		setMcpServersStatus: appState.setMcpServersStatus,
		setLspServersStatus: appState.setLspServersStatus,
		setPreferencesLoaded: appState.setPreferencesLoaded,
		setCustomCommandsCount: appState.setCustomCommandsCount,
		setSubagentsReady: appState.setSubagentsReady,
		addToChatQueue: appState.addToChatQueue,
		customCommandCache: appState.customCommandCache,
		setActiveMode: appState.setActiveMode,
		cliProvider,
		cliModel,
		nonInteractiveMode,
		developmentModeRef: appState.developmentModeRef,
		// Nothing initializes until the trust disclaimer is accepted: the
		// conditional `<SecurityDisclaimer />` return below runs after every
		// hook, so it cannot gate this on its own.
		isTrusted: isEffectivelyTrusted,
	});

	// Setup mode handlers
	const modeHandlers = useModeHandlers({
		client: appState.client,
		currentModel: appState.currentModel,
		currentProvider: appState.currentProvider,
		setClient: appState.setClient,
		setCurrentModel: appState.setCurrentModel,
		setCurrentProvider: appState.setCurrentProvider,
		setCurrentProviderConfig: appState.setCurrentProviderConfig,
		setMessages: appState.updateMessages,
		messages: appState.messages,
		getMessageTokens: appState.getMessageTokens,
		setActiveMode: appState.setActiveMode,
		setIsSettingsMode: appState.setIsSettingsMode,
		setSettingsActiveTab: appState.setSettingsActiveTab,
		addToChatQueue: appState.addToChatQueue,
		reinitializeMCPServers: appInitialization.reinitializeMCPServers,
		setTune: appState.setTune,
	});

	// IDE selection handler
	const handleIdeSelect = React.useCallback(
		(ide: string) => {
			appState.setActiveMode(null);
			if (ide === 'vscode') {
				appState.setIsVscodeEnabled(true);

				// Check if extension needs installing
				void (async () => {
					if (!(await isExtensionInstalled())) {
						setShowExtensionPrompt(true);
						setExtensionPromptComplete(false);
					} else {
						appState.addToChatQueue(
							<SuccessMessage
								key={generateKey('ide-vscode-enabled')}
								message="VS Code integration enabled. Starting server..."
								hideBox={true}
							/>,
						);
					}
				})();
			}
		},
		[
			appState.setActiveMode,
			appState.setIsVscodeEnabled,
			appState.addToChatQueue,
		],
	);

	// Show confirmation once VS Code server is ready with its port
	const prevVscodePortRef = React.useRef(vscodeServer.actualPort);
	React.useEffect(() => {
		const prevPort = prevVscodePortRef.current;
		prevVscodePortRef.current = vscodeServer.actualPort;

		// Only show message when port transitions from null to a value
		// and it was triggered by /ide (not the --vscode CLI flag)
		if (
			prevPort === null &&
			vscodeServer.actualPort !== null &&
			appState.isVscodeEnabled
		) {
			appState.addToChatQueue(
				<SuccessMessage
					key={generateKey('ide-vscode-ready')}
					message={`VS Code server listening on port ${vscodeServer.actualPort}`}
					hideBox={true}
				/>,
			);
		}
	}, [
		vscodeServer.actualPort,
		appState.isVscodeEnabled,
		appState.addToChatQueue,
	]);

	// The WebSocket companion is deprecated in favour of the ACP-based
	// extension. Warn the first time it is enabled, by the flag or by /ide.
	React.useEffect(() => {
		if (!effectiveVscodeEnabled) return;
		const notice = takeLegacyVscodeDeprecationNotice();
		if (!notice) return;
		logger.warn(notice);
		appState.addToChatQueue(
			<WarningMessage
				key={generateKey('vscode-companion-deprecated')}
				message={notice}
				hideBox={true}
			/>,
		);
	}, [effectiveVscodeEnabled, appState.addToChatQueue, logger]);

	// Setup session autosave
	const {isSaving, renameSession, cancelPending, flush} = useSessionAutosave({
		messages: appState.messages,
		currentProvider: appState.currentProvider,
		currentModel: appState.currentModel,
		currentSessionId: appState.currentSessionId,
		setCurrentSessionId: appState.setCurrentSessionId,
		isTrusted: isEffectivelyTrusted,
	});

	const {setSessionName} = appState;
	const handleRenameSession = React.useCallback(
		(name: string) => {
			setSessionName(name);
			renameSession(name);
		},
		[setSessionName, renameSession],
	);

	// Setup app handlers
	const appHandlers = useAppHandlers({
		messages: appState.messages,
		currentProvider: appState.currentProvider,
		currentProviderConfig: appState.currentProviderConfig,
		currentModel: appState.currentModel,
		currentTheme: appState.currentTheme,
		developmentMode: appState.developmentMode,
		tune: appState.tune,
		lastApiUsage: appState.lastApiUsage,
		apiCallHistory: appState.apiCallHistory,
		onApiCallComplete: handleApiCallComplete,
		abortController: appState.abortController,
		updateInfo: appState.updateInfo,
		mcpServersStatus: appState.mcpServersStatus,
		lspServersStatus: appState.lspServersStatus,
		preferencesLoaded: appState.preferencesLoaded,
		customCommandsCount: appState.customCommandsCount,
		customCommandCache: appState.customCommandCache,
		customCommandLoader: appState.customCommandLoader,
		customCommandExecutor: appState.customCommandExecutor,
		currentSessionId: appState.currentSessionId,
		ensureCurrentSessionId: appState.ensureCurrentSessionId,
		cancelSessionAutosave: cancelPending,
		flushSessionAutosave: flush,
		onClearCounterIncrement: () => {
			// Inline mode: /clear must wipe the real terminal (screen +
			// native scrollback + home) like Claude Code's classic renderer,
			// otherwise the old transcript stays above the fresh banner. The
			// fullscreen path repaints its whole fixed-height frame anyway.
			if (!altScreenActive && process.stdout.isTTY) {
				process.stdout.write('\x1B[2J\x1B[3J\x1B[H');
			}
			setConversationId(crypto.randomUUID());
			setShowWelcome(true);
		},
		updateMessages: appState.updateMessages,
		appendMessages: appState.appendMessages,
		setIsCancelling: appState.setIsCancelling,
		setDevelopmentMode: appState.setDevelopmentMode,
		setIsConversationComplete: appState.setIsConversationComplete,
		setIsToolExecuting: appState.setIsToolExecuting,
		setLiveComponentCapturesInput: appState.setLiveComponentCapturesInput,
		setActiveMode: appState.setActiveMode,
		setCheckpointLoadData: appState.setCheckpointLoadData,
		setShowAllSessions: appState.setShowAllSessions,
		setCurrentSessionId: appState.setCurrentSessionId,
		setSessionName: handleRenameSession,
		setLiveTaskList: appState.setLiveTaskList,
		setPlanReviewState: appState.setPlanReviewState,
		setArchitectReviewState: appState.setArchitectReviewState,
		architectReviewState: appState.architectReviewState,
		setPendingPlanProceed: appState.setPendingPlanProceed,
		addToChatQueue: appState.addToChatQueue,
		setChatComponents: appState.setChatComponents,
		setLiveComponent: appState.setLiveComponent,
		setBtwPanel: appState.setBtwPanel,
		client: appState.client,
		getMessageTokens: appState.getMessageTokens,
		enterModelSelectionMode: modeHandlers.enterModelSelectionMode,
		enterModelDatabaseMode: modeHandlers.enterModelDatabaseMode,
		enterSettingsMode: modeHandlers.enterSettingsMode,
		enterExplorerMode: modeHandlers.enterExplorerMode,
		enterIdeSelectionMode: modeHandlers.enterIdeSelectionMode,
		enterTune: modeHandlers.enterTune,
		handleModelSelect: modeHandlers.handleModelSelect,
		handleChatMessage: chatHandler.handleChatMessage,
		dismissActiveEditor: vscodeServer.dismissActiveEditor,
	});

	// Apply a session resolved by cli.tsx from --continue/--resume <id> (or open
	// the picker for a bare --resume), once on mount. Reuses the same
	// applySession path as the in-app /resume command so messages, sessionId,
	// key-generator reseed, and scrollback replay all stay in sync. Provider
	// and model come from init, which creates the client after this runs; the
	// in-app /resume switches the client itself (resumeSession), which would
	// race init here. Guarded by a ref (not an empty dep array) so a re-render
	// before the effect fires — e.g. from the vscode-prompt-dispatcher bind
	// above — can't apply it twice.
	const startupSessionAppliedRef = React.useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: startup-only effect, guarded by the ref above
	React.useEffect(() => {
		if (startupSessionAppliedRef.current) return;
		startupSessionAppliedRef.current = true;
		if (initialSession) {
			appHandlers.applySession(initialSession);
		} else if (startupNotice) {
			appState.addToChatQueue(warningMsg(startupNotice, 'startup-notice'));
		} else if (openSessionSelectorOnStart) {
			appState.setActiveMode('sessionSelector');
		}
	}, []);

	// Bind the chat-input submit handler into the VS Code prompt dispatcher
	// now that appHandlers exists. The dispatcher was created earlier (before
	// appHandlers) because useVSCodeServer needs `onPrompt` immediately.
	React.useEffect(() => {
		vscodePromptDispatcher.bindMessageSubmit(appHandlers.handleMessageSubmit);
	}, [appHandlers.handleMessageSubmit, vscodePromptDispatcher]);

	// Wraps the user's typed message with the VS Code active-editor pill.
	// File-focused-only sends just the filename hint; an active selection
	// inlines the code too.
	const handleUserSubmit = useUserSubmit({
		handleMessageSubmit: appHandlers.handleMessageSubmit,
		activeEditor: vscodeServer.activeEditor,
	});

	// Setup non-interactive mode
	const {nonInteractiveLoadingMessage} = useNonInteractiveMode({
		nonInteractivePrompt,
		nonInteractiveMode,
		mcpInitialized: appState.mcpInitialized,
		client: appState.client,
		appState: {
			isToolExecuting: appState.isToolExecuting,
			isToolConfirmationMode: appState.isToolConfirmationMode,
			isConversationComplete: appState.isConversationComplete,
			messages: appState.messages,
		},
		setDevelopmentMode: appState.setDevelopmentMode,
		handleMessageSubmit: appHandlers.handleMessageSubmit,
		developmentMode: initialDevelopmentMode,
	});

	// Prepare the banner before committing it to Ink's <Static>.
	// Static items cannot repaint after their first render.
	const shouldShowWelcome = showWelcome && !nonInteractiveMode;
	const [welcomeModulesSettled, setWelcomeModulesSettled] =
		React.useState(false);
	const welcomeModulesPending = shouldShowWelcome && !welcomeModulesSettled;

	React.useEffect(() => {
		if (!shouldShowWelcome) return;

		let active = true;

		void loadBannerModules().then(
			() => {
				if (active) setWelcomeModulesSettled(true);
			},
			() => {
				// On failure, allow the plain-text fallback to render.
				if (active) setWelcomeModulesSettled(true);
			},
		);

		return () => {
			active = false;
		};
	}, [shouldShowWelcome]);

	// Memoize static components. We pin the run-mode header to the
	// initial development mode so it never changes during the run — the
	// boot line represents what the agent *started* under, not a live
	// indicator.
	// Fullscreen clips the banner at the chat viewport, which is the terminal
	// minus the interactive frame: the root box's padding rows plus the input
	// footer beneath it. Inline mode prints into scrollback and clips nothing.
	const terminalRows = useTerminalRows();
	const welcomeRows = altScreenActive
		? Math.max(0, terminalRows - FULLSCREEN_CHROME_ROWS)
		: terminalRows;

	// Pin the provider/model the run started under, but only once
	// initialization has resolved them: on the first render they are still the
	// placeholder defaults (no model), which blanked the boot line's provider
	// segment and, on narrow terminals, the whole line. The transcript only
	// mounts once startChat is true, so nothing renders before this is set.
	const bootIdentity = React.useRef<{provider: string; model: string} | null>(
		null,
	);
	if (!bootIdentity.current && appState.startChat) {
		bootIdentity.current = {
			provider: appState.currentProvider,
			model: appState.currentModel,
		};
	}
	const {startChat} = appState;
	const staticComponents = React.useMemo(() => {
		if (welcomeModulesPending) {
			return [];
		}

		return createStaticComponents({
			shouldShowWelcome,
			currentProvider: startChat ? (bootIdentity.current?.provider ?? '') : '',
			currentModel: startChat ? (bootIdentity.current?.model ?? '') : '',
			nonInteractiveMode,
			developmentMode: initialDevelopmentMode,
			availableRows: welcomeRows,
		});
	}, [
		shouldShowWelcome,
		welcomeModulesPending,
		nonInteractiveMode,
		initialDevelopmentMode,
		welcomeRows,
		startChat,
	]);

	// Handle loading state for directory trust check
	if (isTrustLoading) {
		logger.debug('Directory trust check in progress');

		return (
			<ThemeContext.Provider value={themeContextValue}>
				<Box flexDirection="column" padding={1}>
					<Text color={themeContextValue.colors.secondary}>
						<Spinner type="dots" /> Checking directory trust...
					</Text>
				</Box>
			</ThemeContext.Provider>
		);
	}

	// Handle error state for directory trust
	if (isTrustedError || additionalTrust.error) {
		logger.error('Directory trust check failed', {
			error: isTrustedError,
			suggestion: 'restart_application_or_check_permissions',
		});

		return (
			<ThemeContext.Provider value={themeContextValue}>
				<Box flexDirection="column" padding={1}>
					<Text color={themeContextValue.colors.error}>
						⚠️ Error checking directory trust:{' '}
						{isTrustedError ?? additionalTrust.error}
					</Text>
					<Text color={themeContextValue.colors.secondary}>
						Please restart the application or check your permissions.
					</Text>
				</Box>
			</ThemeContext.Provider>
		);
	}

	// Show security disclaimer if directory is not trusted
	if (!isEffectivelyTrusted && (!primaryTrusted || additionalTrust.pending)) {
		logger.info('Directory not trusted, showing security disclaimer');

		return (
			<ThemeContext.Provider value={themeContextValue}>
				<TitleShapeContext.Provider value={titleShapeContextValue}>
					<SecurityDisclaimer
						directory={additionalTrust.pending?.path}
						onConfirm={
							additionalTrust.pending
								? additionalTrust.confirm
								: handleConfirmTrust
						}
						onExit={handleExit}
					/>
				</TitleShapeContext.Provider>
			</ThemeContext.Provider>
		);
	}

	if (!isEffectivelyTrusted) return null;

	// Directory is trusted - application can proceed
	logger.debug('Directory trusted, proceeding with application initialization');

	// Show VS Code extension installation prompt if needed
	if (showExtensionPrompt && !extensionPromptComplete) {
		logger.info('Showing VS Code extension installation prompt', {
			vscodeMode,
			extensionPromptComplete,
		});

		return (
			<ThemeContext.Provider value={themeContextValue}>
				<TitleShapeContext.Provider value={titleShapeContextValue}>
					<Box flexDirection="column" padding={1}>
						<WelcomeMessage />
						<VSCodeExtensionPrompt
							onComplete={() => {
								logger.info('VS Code extension prompt completed');
								setShowExtensionPrompt(false);
								setExtensionPromptComplete(true);
							}}
							onSkip={() => {
								logger.info('VS Code extension prompt skipped');
								setShowExtensionPrompt(false);
								setExtensionPromptComplete(true);
							}}
						/>
					</Box>
				</TitleShapeContext.Provider>
			</ThemeContext.Provider>
		);
	}

	const streamingComponent =
		chatHandler.isGenerating &&
		(chatHandler.streamingContent || chatHandler.streamingReasoning) ? (
			<>
				{chatHandler.streamingReasoning && !chatHandler.streamingContent && (
					<StreamingReasoning
						reasoning={chatHandler.streamingReasoning}
						expand={appState.reasoningExpanded}
					/>
				)}
				{/* Reasoning stream is complete when text streaming begins */}
				{chatHandler.streamingReasoning && chatHandler.streamingContent && (
					<AssistantReasoning
						reasoning={chatHandler.streamingReasoning}
						expand={appState.reasoningExpanded}
					/>
				)}
				{chatHandler.streamingContent && (
					<StreamingMessage
						message={chatHandler.streamingContent}
						model={appState.currentModel}
					/>
				)}
			</>
		) : null;
	const liveComponent =
		appState.liveComponent || appState.btwPanel || streamingComponent ? (
			<>
				{appState.btwPanel}
				{appState.liveComponent}
				{streamingComponent}
			</>
		) : null;

	// Non-interactive render tree — minimal transcript + one status line,
	// no interactive affordances.
	if (nonInteractiveMode) {
		return (
			<ThemeContext.Provider value={themeContextValue}>
				<TitleShapeContext.Provider value={titleShapeContextValue}>
					<UIStateProvider>
						<NonInteractiveShell
							startChat={appState.startChat}
							staticComponents={staticComponents}
							queuedComponents={appState.chatComponents}
							liveComponent={liveComponent}
							statusMessage={nonInteractiveLoadingMessage}
						/>
					</UIStateProvider>
				</TitleShapeContext.Provider>
			</ThemeContext.Provider>
		);
	}

	// Main application render
	return (
		<ThemeContext.Provider value={themeContextValue}>
			<TitleShapeContext.Provider value={titleShapeContextValue}>
				<PrivacyContext.Provider
					value={{
						privacyEnabled,
						privacySessionMapRef: appState.privacySessionMapRef,
					}}
				>
					{appState.attachedAgentId ? (
						<SubagentView
							agentId={appState.attachedAgentId}
							onDetach={() => changeAttachedAgent(null)}
							onCancel={appHandlers.handleCancel}
							reasoningExpanded={appState.reasoningExpanded}
							altScreenActive={altScreenActive}
						/>
					) : (
						<InteractiveApp
							ref={interactiveAppRef}
							altScreenActive={altScreenActive}
							appState={appState}
							chatHandler={chatHandler}
							modeHandlers={modeHandlers}
							appHandlers={appHandlers}
							vscodeServer={vscodeServer}
							staticComponents={staticComponents}
							welcomeModulesPending={welcomeModulesPending}
							hasConversationMessages={appState.messages.length > 0}
							clearKey={conversationId}
							liveComponent={liveComponent}
							pendingSubagentApproval={pendingSubagentApproval}
							handleSubagentToolApproval={handleSubagentToolApproval}
							pendingToolConfirmation={pendingToolConfirmation}
							handleToolConfirmation={handleToolConfirmation}
							pendingVoiceInstall={pendingVoiceInstall}
							onVoiceInstallConfirm={handleVoiceInstallConfirm}
							handleQuestionAnswer={handleQuestionAnswer}
							handleUserSubmit={handleUserSubmit}
							userMessageQueue={userMessageQueue}
							handleIdeSelect={handleIdeSelect}
							isSaving={isSaving}
						/>
					)}
				</PrivacyContext.Provider>
			</TitleShapeContext.Provider>
		</ThemeContext.Provider>
	);
}
