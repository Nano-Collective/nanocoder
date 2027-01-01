import {createHash} from 'node:crypto';
import path from 'node:path';
import type {
	Agent,
	AgentSideConnection,
	AuthenticateRequest,
	AuthenticateResponse,
	CancelNotification,
	ClientCapabilities,
	CloseSessionRequest,
	CloseSessionResponse,
	DeleteSessionRequest,
	DeleteSessionResponse,
	DidFocusDocumentNotification,
	InitializeRequest,
	InitializeResponse,
	ListProvidersRequest,
	ListProvidersResponse,
	ListSessionsRequest,
	ListSessionsResponse,
	LoadSessionRequest,
	LoadSessionResponse,
	McpServer,
	NewSessionRequest,
	NewSessionResponse,
	PromptRequest,
	PromptResponse,
	ResumeSessionRequest,
	ResumeSessionResponse,
	SessionConfigOption,
	SessionModeState,
	SetSessionConfigOptionRequest,
	SetSessionConfigOptionResponse,
	SetSessionModeRequest,
	SetSessionModeResponse,
} from '@agentclientprotocol/sdk';
import {RequestError} from '@agentclientprotocol/sdk';
import {getAlwaysAllowedTools} from '@/acp/acp-approval';
import {
	ACP_DISABLED_TOOLS_META,
	ACP_EXT_ALIASES,
	ACP_EXT_METHODS,
	ACP_EXT_PREFIX,
	ACP_SESSION_TITLE_NOTIFICATION,
	ACP_TRUST_REQUIRED_ERROR_CODE,
	acpMcpServersToConfig,
	acpModeToDevelopmentMode,
	developmentModeToAcpMode,
	getAgentCapabilities,
	getAvailableModes,
	isVsCodeClient,
	negotiateProtocolVersion,
	parseDisabledTools,
	parseStartSelection,
} from '@/acp/acp-capabilities';
import {acpContentToUserMessage} from '@/acp/acp-content';
import {clearAcpReadStubs, runAcpConversation} from '@/acp/acp-conversation';
import {
	acpCustomCommandText,
	builtinCommandReply,
} from '@/acp/acp-custom-command';
import {type FolderTools, loadFolderTools} from '@/acp/acp-folder-tools';
import {
	buildReasoningOption,
	parseReasoningChoice,
	REASONING_CONFIG_ID,
	reasoningApplies,
} from '@/acp/acp-reasoning';
import {AcpSession} from '@/acp/acp-session';
import {resolveTruncationPoint} from '@/acp/acp-timeline';
import type {AcpInitContext, AcpPendingStart} from '@/acp/acp-types';
import {appendProvider} from '@/acp/add-provider';
import {appendToolDefinitionsToPrompt} from '@/ai-sdk-client/tools/system-prompt-assembler';
import {artifactManager} from '@/artifacts/artifact-manager';
import {isInternalWalkthroughMessage} from '@/artifacts/walkthrough-lifecycle';
import {createLLMClient} from '@/client-factory';
import {
	getAppConfig,
	loadAdditionalDirectoriesConfig,
	loadDefaultMode,
	reloadAppConfig,
} from '@/config/index';
import {getConfigPath} from '@/config/paths';
import {
	getLastUsedModel,
	getProjectContextPreferences,
	loadPreferences,
	updateLastUsed,
} from '@/config/preferences';
import {
	directoryTrustReport,
	ensureDirectoryTrust,
	grantTrustIfUnchanged,
	revokeSavedTrust,
	untrustedReason,
} from '@/config/trust/directory-trust';
import {resolveTune} from '@/config/tune';
import {
	buildSystemPrompt,
	modeTurnContext,
	setLastBuiltPrompt,
	shouldIncludeAgentsMd,
} from '@/conversation/prompt-builder';
import {settleUnansweredToolCalls} from '@/conversation/settle-tool-calls';
import {resolveStartupProvider} from '@/hooks/startup-provider';
import {buildProjectContextSection} from '@/memory/project-context';
import {getModelSupportsReasoning} from '@/models/models-dev-client';
import {appendActivePlanContext, planTurnContext} from '@/plans/context';
import {withTrustedProjectPlugins} from '@/plugins/host';
import {bashExecutor} from '@/services/bash-executor';
import {type HookContext, runLifecycleHooks} from '@/services/lifecycle-hooks';
import {
	createSessionContext,
	runInSessionContext,
	runOutsideSessionContext,
	type SessionContext,
} from '@/services/session-context';
import {cancelSubagentRun} from '@/services/subagent-events';
import {TimelineManager} from '@/services/timeline-manager';
import {
	addWorkingDirectory,
	formatWorkingDirectoriesContext,
	getCliDirectories,
	setCliDirectories,
} from '@/services/working-directories';
import {maybeGenerateTitle} from '@/session/maybe-generate-title';
import {type Session, sessionManager} from '@/session/session-manager';
import {forkTitle} from '@/session/session-merge';
import {
	ACTIVE_FILE_PREFIX,
	deriveTitleFromFirstMessage,
} from '@/session/title-generator';
import type {ToolManager} from '@/tools/tool-manager';
import {getTuneToolMode} from '@/types/config';
import type {LLMClient, Message} from '@/types/core';
import {normalizeForCompare} from '@/utils/fs/path-validation';
import {getLogger} from '@/utils/logging';
import {appendTurnContext, stripTurnContext} from '@/utils/turn-context';

const logger = getLogger();

// Stable id for the model selector config option (category `model`).
const MODEL_CONFIG_ID = 'model';

/**
 * How long a shutdown waits for a cancelled turn to save. Leaves room for the
 * session-end hooks (2 s) within the shutdown budget (5 s by default).
 */
const SHUTDOWN_TURN_TIMEOUT_MS = 2_000;

async function listSessionArtifacts(sessionId: string) {
	try {
		return await artifactManager.listArtifacts(sessionId);
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.startsWith('Invalid session ID:')
		) {
			return [];
		}
		throw error;
	}
}

export class AcpAgent implements Agent {
	/**
	 * The in-flight background titling run. Exposed only so tests can await
	 * work that production deliberately fires and forgets - asserting on it
	 * with a fixed sleep goes flaky the moment CI is loaded.
	 */
	private pendingTitleGeneration: Promise<void> = Promise.resolve();

	private sessions = new Map<string, AcpSession>();
	/** Unset only while `pendingStart` is: nothing reads it before the start. */
	private initContext!: AcpInitContext;
	private pendingStart?: AcpPendingStart;
	private starting?: Promise<void>;
	/**
	 * The launch folder's trust was revoked over this connection, so its startup
	 * check no longer counts and it is checked like any other folder.
	 */
	private launchTrustRevoked = false;
	private conn: AgentSideConnection;
	private appVersion: string;
	private clientCapabilities?: ClientCapabilities;
	private clientInfo?: InitializeRequest['clientInfo'];
	/** Bare extension method names already reported as deprecated. */
	private warnedExtAliases = new Set<string>();
	/**
	 * Tools of the sessions that brought MCP servers of their own. Every other
	 * session uses the shared set in `initContext`.
	 */
	private sessionToolManagers = new Map<string, ToolManager>();
	/**
	 * Tools and commands of the project folders sessions run in other than the
	 * launch folder, by folder, set up on first use and shared by its sessions.
	 */
	private folderTools = new Map<string, Promise<FolderTools>>();
	/** The folder tools each session in such a folder uses. */
	private sessionFolders = new Map<string, FolderTools>();

	constructor(
		initContext: AcpInitContext | AcpPendingStart,
		conn: AgentSideConnection,
		appVersion = '0.0.0',
	) {
		if ('start' in initContext) this.pendingStart = initContext;
		else this.initContext = initContext;
		this.conn = conn;
		this.appVersion = appVersion;
	}

	async initialize(params: InitializeRequest): Promise<InitializeResponse> {
		logger.info(`ACP initialize: protocolVersion=${params.protocolVersion}`);

		// Client capabilities arrive here and nowhere else; retain them so each
		// session knows whether it may use client-side fs reads (e.g. for
		// `@`-mentioned files that carry their live editor buffer).
		this.clientCapabilities = params.clientCapabilities;
		// Which client this is decides how built-in slash commands are worded.
		this.clientInfo = params.clientInfo;

		return {
			protocolVersion: negotiateProtocolVersion(params.protocolVersion),
			agentCapabilities: getAgentCapabilities(),
			agentInfo: {
				name: 'nanocoder',
				title: 'Nanocoder',
				version: this.appVersion,
			},
			authMethods: [],
			// Read from the folder's config, so not reported until it is trusted.
			_meta: this.pendingStart
				? {}
				: {'nanocoder/retention': sessionManager.getRetention()},
		};
	}

	// Every request that acts on one session runs inside that session's context,
	// so the config it reads (getAppConfig and the loaders behind it) is its own
	// folder's, not the folder the agent was started in.
	async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		await this.assertDirectoryTrusted(params.cwd);
		const context = createSessionContext(params.cwd);
		this.initializeWorkingDirectories(context);
		return runInSessionContext(context, () =>
			this.openNewSession(params, context),
		);
	}

	private async openNewSession(
		params: NewSessionRequest,
		context: SessionContext,
	): Promise<NewSessionResponse> {
		const sessionId = crypto.randomUUID();
		logger.info(`ACP newSession: ${sessionId} cwd=${params.cwd}`);

		const session = this.registerSession(
			sessionId,
			params.cwd,
			parseDisabledTools(params._meta),
			context,
		);
		await this.startOnFolderDefault(session);
		await this.applyStartSelection(session, params._meta);
		await this.attachFolderTools(session);
		await this.applyMcpServers(session, params.mcpServers);

		await sessionManager.initialize();
		await this.saveAcpSessionToDisk(session);

		// Emit available slash commands
		const availableCommands = (
			this.baseToolsFor(sessionId).customCommandLoader?.getAllCommands() || []
		).map(c => ({
			name: `/${c.fullName}`,
			description: c.metadata.description || '',
		}));
		this.conn.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: 'available_commands_update',
				availableCommands,
			},
		});

		return {
			sessionId,
			_meta: {
				...(await this.buildApprovalMeta(session)),
				...this.buildDisabledToolsMeta(session),
			},
			modes: this.buildModeState(session),
			configOptions: await this.buildConfigOptions(session),
		};
	}

	async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		const existing = this.sessions.get(params.sessionId);
		const context = existing?.context ?? createSessionContext(params.cwd);
		if (!existing) {
			await this.assertDirectoryTrusted(params.cwd);
			this.initializeWorkingDirectories(context);
		}
		return runInSessionContext(context, () =>
			this.openLoadedSession(params, existing, context),
		);
	}

	private async openLoadedSession(
		params: LoadSessionRequest,
		existing: AcpSession | undefined,
		context: SessionContext,
	): Promise<LoadSessionResponse> {
		let session = existing;
		let modelFallback: Awaited<ReturnType<typeof this.restoreSavedModel>>;

		if (!session) {
			// Try loading from disk first so history persists across process restarts.
			await sessionManager.initialize();
			const persisted = await sessionManager.loadSession(params.sessionId);
			if (!persisted) {
				// Same error as resumeSession so clients can tell a missing session apart.
				throw new Error(`Session not found on disk: ${params.sessionId}`);
			}
			await this.assertDirectoryTrusted(params.cwd);
			session = this.registerSession(
				params.sessionId,
				params.cwd,
				parseDisabledTools(params._meta),
				context,
			);
			await this.startOnFolderDefault(session);
			clearAcpReadStubs(params.sessionId);
			session.messages = persisted.messages;
			session.savedHistory = historyDigest(persisted.messages);
			modelFallback = await this.restoreSavedModel(session, persisted);
		} else {
			// The client sends the list on every load, so a live session takes the new one.
			session.disabledTools = parseDisabledTools(params._meta);
			this.buildSystemPromptForSession(session);
		}

		logger.info(
			`ACP loadSession: ${params.sessionId} cwd=${params.cwd} restored=${Boolean(existing)}`,
		);
		await this.attachFolderTools(session);
		await this.applyMcpServers(session, params.mcpServers);

		// Replay history so the client can rebuild the thread.
		await this.replaySessionHistory(session);

		return {
			_meta: {
				...(await this.buildApprovalMeta(session)),
				...this.buildDisabledToolsMeta(session),
				'nanocoder/artifacts': await listSessionArtifacts(params.sessionId),
				...(modelFallback ? {'nanocoder/modelFallback': modelFallback} : {}),
			},
			modes: this.buildModeState(session),
			configOptions: await this.buildConfigOptions(session),
		};
	}

	async prompt(params: PromptRequest): Promise<PromptResponse> {
		const session = this.sessions.get(params.sessionId);
		if (!session) {
			throw new Error(`Session not found: ${params.sessionId}`);
		}
		return runInSessionContext(session.context, () =>
			this.runPrompt(params, session),
		);
	}

	private async runPrompt(
		params: PromptRequest,
		session: AcpSession,
	): Promise<PromptResponse> {
		// Wait for any in-flight turn. Rejecting overlap made the VS Code
		// webview toast `RequestError: Internal error` whenever a follow-up
		// was submitted mid-turn. Acquire before the first await so two
		// concurrent calls cannot both pass an idle check.
		const ticket = session.acquireTurn();
		if (ticket.immediate) {
			session.beginTurn();
		}
		await ticket.ready;
		if (!ticket.immediate) {
			session.beginTurn();
		}

		// A prompt queued behind a turn that session/close cancelled must not
		// start once the lock frees up: the client has already let go of it.
		if (session.closed) {
			session.releaseTurn();
			return {stopReason: 'cancelled'};
		}

		// Both the cancel early-return below and the rethrow after it still run
		// the finally, so a clean turn has to be tracked explicitly rather than
		// inferred from getting there.
		let turnSucceeded = false;
		const turnStart = Date.now();

		try {
			// A model picked during the previous turn applies from this one.
			if (session.promptStale) {
				session.promptStale = false;
				this.buildSystemPromptForSession(session);
			}

			const {
				text: userText,
				typedText,
				sections,
				images,
			} = await acpContentToUserMessage(params.prompt, {
				conn: this.conn,
				sessionId: params.sessionId,
				canReadTextFile: this.clientCapabilities?.fs?.readTextFile ?? false,
			});
			logger.info(
				`ACP prompt: session=${params.sessionId} text=${userText.slice(0, 100)} images=${images.length}`,
			);

			// Prepend active workspace context (e.g. the file focused in VS Code) so
			// the model always knows what the user is looking at.
			let contextualUserText = userText;
			// What user-prompt-submit sees: the typed prompt, or for a custom
			// command the text it expanded to.
			let gatedText = userText;
			let isGatedCommand = false;

			// Slash command interception
			const trimmedUserText = userText.trim();
			if (trimmedUserText.startsWith('/')) {
				const commandName = trimmedUserText.split(/\s+/)[0].substring(1);

				// If the 'command name' contains a slash, it's likely a file path (e.g. /home/user/file.ts)
				// not a slash command. Skip command interception.
				if (!commandName.includes('/')) {
					const command = this.baseToolsFor(
						session.sessionId,
					).customCommandLoader?.getCommand(commandName);

					if (command) {
						contextualUserText = acpCustomCommandText(
							typedText,
							command,
							sections,
						);
						gatedText = contextualUserText;
						isGatedCommand = true;
					} else {
						// Check for built-in commands that have special ACP handling
						const sendBuiltinReply = (msg: string) => {
							session.messages = [
								...session.messages,
								{
									role: 'user',
									content: contextualUserText,
									displayOnly: true,
									sentAt: turnStart,
								},
								{role: 'assistant', content: msg, displayOnly: true},
							];
							this.conn.sessionUpdate({
								sessionId: params.sessionId,
								update: {
									sessionUpdate: 'agent_message_chunk',
									content: {type: 'text', text: msg},
								},
							});
							return {stopReason: 'end_turn' as const};
						};

						if (commandName === 'clear') {
							// Clear the conversation history and action timeline
							session.messages = [];
							clearAcpReadStubs(params.sessionId);
							await session.timeline.clear();
							const msg = 'Conversation cleared.';
							this.conn.sessionUpdate({
								sessionId: params.sessionId,
								update: {
									sessionUpdate: 'agent_message_chunk',
									content: {type: 'text', text: msg},
								},
							});
							return {stopReason: 'end_turn'};
						}

						const reply = builtinCommandReply(
							commandName,
							isVsCodeClient(this.clientInfo),
							this.baseToolsFor(
								session.sessionId,
							).customCommandLoader?.getAllCommands() ?? [],
						);
						if (reply) {
							return sendBuiltinReply(reply);
						}

						// Truly unrecognized command
						const errorMsg = `Unrecognized slash command: \`/${commandName}\`. Type \`/help\` to see available commands.`;
						return sendBuiltinReply(errorMsg);
					}
				}
			}

			// user-prompt-submit gates what goes to the model as the user's own
			// words, as in the TUI: a custom slash command is gated on the text it
			// expands to; built-in commands never reach this point.
			const isCommand =
				trimmedUserText.startsWith('/') &&
				!trimmedUserText.split(/\s+/)[0].substring(1).includes('/');
			if (!isCommand || isGatedCommand) {
				const gate = await this.runSessionHooks(session, 'user-prompt-submit', {
					prompt: gatedText,
				});
				if (gate.blocked) {
					const reason = gate.reason ?? 'Prompt blocked by a hook.';
					// Neither the prompt nor the reason ever reaches the model.
					session.messages = [
						...session.messages,
						{
							role: 'user',
							content: gatedText,
							displayOnly: true,
							sentAt: turnStart,
						},
						{role: 'assistant', content: reason, displayOnly: true},
					];
					this.conn.sessionUpdate({
						sessionId: params.sessionId,
						update: {
							sessionUpdate: 'agent_message_chunk',
							content: {type: 'text', text: reason},
						},
					});
					return {stopReason: 'refusal'};
				}
				// Whatever session-start left for this session, plus this hook's
				// own stdout.
				const startOutput = session.startHookOutput
					? await session.startHookOutput
					: '';
				session.startHookOutput = null;
				const hookContext = [startOutput, gate.output]
					.filter(Boolean)
					.join('\n\n');
				if (hookContext) {
					contextualUserText = `<hook-context>\n${hookContext}\n</hook-context>\n\n${contextualUserText}`;
				}
			}

			if (session.activeFile) {
				contextualUserText = `[Active file: ${session.activeFile}]\n\n${contextualUserText}`;
			}

			// Recalled memories ride at the end of the user message rather than
			// being appended to the system prompt, so the system block stays
			// byte-stable across turns for KV-cache reuse (#1574). The session
			// keeps serving baseSystemMessage, which no longer needs a per-turn
			// rebuild.
			const projectContext = await buildProjectContextSection(
				userText,
				session.getMemoryFinder(),
				getProjectContextPreferences(),
			);
			if (projectContext.memoryCount > 0) {
				logger.info(
					`ACP recall: session=${params.sessionId} count=${projectContext.memoryCount}`,
				);
			}
			contextualUserText = appendTurnContext(contextualUserText, [
				// Under `promptLanes` the mode's guidance rides here rather than
				// in the system prompt, so session/set_mode adds to the cached
				// prefix instead of rewriting it (#1574). Empty without the flag.
				this.modeContextForSession(session),
				// The plan block travels with the message too under the flag, so an
				// `update_plan_node` no longer rewrites the system prompt and every
				// schema after it (#1574). Empty without the flag.
				await planTurnContext(),
				formatWorkingDirectoriesContext(),
				projectContext.content,
			]);

			const previousAssistant = findLastAssistantMessage(session);
			session.messages = [
				...session.messages,
				{
					role: 'user',
					content: contextualUserText,
					sentAt: turnStart,
					...(images.length > 0 ? {images} : {}),
				},
			];

			if (session.baseSystemMessage) {
				// Recall no longer rebuilds this message — it rides in the user
				// text above (#1574). The plan block still does: plan graphs are
				// project state that changes between turns. This runs inside the
				// session's context, so an editor session sees the plan for its
				// own workspace, not the agent's launch directory.
				//
				// With no active plan the result equals baseSystemMessage, so the
				// system block stays byte-identical for the whole session.
				const systemPrompt = await appendActivePlanContext(
					session.baseSystemMessage.content,
				);
				session.systemMessage = {
					role: 'system',
					content: systemPrompt,
				};
				setLastBuiltPrompt(systemPrompt);
			}

			const config = getAppConfig();
			const nonInteractiveAlwaysAllow = config.alwaysAllow ?? [];

			// The model is offered the tools its calls will run against.
			const sessionTools =
				this.sessionToolManagers.get(session.sessionId) ??
				this.sessionFolders.get(session.sessionId)?.toolManager;
			const response = await runAcpConversation({
				session,
				client: this.clientFor(session),
				toolManager: sessionTools ?? this.initContext.toolManager,
				sessionTools,
				conn: this.conn,
				nonInteractiveAlwaysAllow,
			});
			const turnDurationMs = Date.now() - turnStart;
			const cancelled = response.stopReason === 'cancelled';
			this.attachResponseUsage(
				session,
				response,
				previousAssistant,
				// The notice below carries a cancelled turn's duration and outcome.
				cancelled ? undefined : turnDurationMs,
			);
			if (cancelled) {
				this.addCancelNotice(session, turnDurationMs);
			}
			// A turn cancelled part way through returns rather than throws. It is
			// still not a clean turn, so it must not be titled from.
			turnSucceeded = !cancelled;
			return response;
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : String(error);
			// The turn keeps what it already did; only a batch it was part way
			// through needs closing off.
			session.messages = settleUnansweredToolCalls(session.messages);

			// A user-initiated cancellation isn't a failure: surface it inline in
			// the chat and resolve cleanly instead of rejecting the ACP `prompt`
			// call, otherwise the VS Code client's catch handler shows a
			// "RequestError: Internal error" toast on top of the cancel notice.
			//
			// Told by the turn's own signal, which session/cancel and close
			// abort, not by the error's wording: whatever threw once the user
			// stopped the turn (a tool, compaction, a dropped client write) is
			// the cancellation, and a timeout that happens to say "cancelled"
			// is not.
			if (session.abortController.signal.aborted) {
				this.addCancelNotice(session, Date.now() - turnStart);
				return {stopReason: 'cancelled'};
			}

			logger.error(`Error during ACP prompt: ${errorMsg}`);

			// Relay the error to the chat UI so the user sees it inline
			const formattedError = `\n\n**Error:** ${errorMsg}\n`;

			this.conn.sessionUpdate({
				sessionId: params.sessionId,
				update: {
					sessionUpdate: 'agent_message_chunk',
					content: {type: 'text', text: formattedError},
				},
			});

			session.messages.push({
				role: 'assistant',
				content: formattedError,
				displayOnly: true,
				durationMs: Date.now() - turnStart,
				outcome: 'failed',
			});

			throw error;
		} finally {
			stampTurnReplies(session, turnStart);
			await this.saveAcpSessionToDisk(session).catch(err => {
				logger.error(`Failed to save ACP session ${session.sessionId}: ${err}`);
			});

			// Fire and forget: the turn must return to idle immediately, and a
			// cosmetic title landing a moment later is fine. The promise is kept
			// only so tests can await it instead of sleeping; nothing in
			// production reads it.
			if (turnSucceeded) {
				this.pendingTitleGeneration = maybeGenerateTitle({
					sessionId: session.sessionId,
					messages: session.messages,
					client: this.clientFor(session),
					onTitle: title => {
						// notify(), not the deprecated extNotification() alias.
						// The client receives it as extNotification(method, params).
						// Lands after the turn went idle, so the client may already be
						// gone; an unhandled rejection here would kill the agent.
						void this.conn
							.notify(ACP_SESSION_TITLE_NOTIFICATION, {
								sessionId: session.sessionId,
								title,
							})
							.catch(() => {});
					},
				}).catch(() => {});
			}
			session.releaseTurn();
		}
	}

	async cancel(params: CancelNotification): Promise<void> {
		const session = this.sessions.get(params.sessionId);
		if (session) {
			logger.info(`ACP cancel: session=${params.sessionId}`);
			session.cancel();
		}
	}

	/**
	 * Cancels any in-flight turn and frees the session's in-memory state. The
	 * session stays on disk, so the client can load or resume it later.
	 */
	async closeSession(
		params: CloseSessionRequest,
	): Promise<CloseSessionResponse> {
		logger.info(`ACP closeSession: session=${params.sessionId}`);
		await this.evictSession(params.sessionId, async session => {
			await session.timeline.dispose();
		});
		return {};
	}

	/**
	 * Takes a live session out of service: cancels its turn, drops it from the
	 * map, and waits for the turn (and any prompts queued behind it, which bail
	 * out on `closed`) to give up the turn lock. `whileIdle` then runs with the
	 * lock held, followed by releasing the session's MCP servers, which the
	 * turn may still have been calling.
	 *
	 * Every path that retires a session goes through here. A turn left running
	 * would save the session to disk from its finally after a delete, bringing
	 * it back, or keep writing checkpoints after its timeline lock is gone.
	 * Returns false when no live session had this id. `runEndHooks` is false
	 * when the folder has just lost its trust: its commands must not run again.
	 */
	private async evictSession(
		sessionId: string,
		whileIdle: (session: AcpSession) => Promise<void>,
		{runEndHooks = true}: {runEndHooks?: boolean} = {},
	): Promise<boolean> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			return false;
		}
		session.close();
		this.sessions.delete(sessionId);
		this.sessionFolders.delete(sessionId);
		clearAcpReadStubs(sessionId);
		const ticket = session.acquireTurn();
		await ticket.ready;
		try {
			await whileIdle(session);
			await this.releaseMcpServers(sessionId);
			// Background jobs belong to the session, so closing it stops them.
			await bashExecutor.stopSessionJobs(sessionId);
		} finally {
			session.releaseTurn();
		}
		// Close, delete and a resume that replaces the live copy all end it.
		if (runEndHooks) await this.endSession(session);
		return true;
	}

	/**
	 * Ends every session still open, for a shutdown: its turn is cancelled and
	 * given a moment to save what it did, then `session-end` runs. The hooks of
	 * each are bounded by their own short default timeout, and sessions end side
	 * by side so a few open chats still fit the shutdown budget.
	 */
	async endAllSessions(): Promise<void> {
		const open = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.all(
			open.map(async session => {
				session.close();
				await this.waitForTurnToSave(session);
				await this.endSession(session);
			}),
		);
		// The MCP servers of the other folders sessions ran in.
		const folders = [...this.folderTools.values()];
		this.folderTools.clear();
		this.sessionFolders.clear();
		await Promise.all(
			folders.map(async tools => {
				try {
					await (await tools).toolManager.disconnectMCP();
				} catch (error) {
					logger.warn(`ACP folder MCP disconnect failed: ${String(error)}`);
				}
			}),
		);
	}

	/** Waits for a cancelled turn to save its history, up to a limit. */
	private async waitForTurnToSave(session: AcpSession): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const saved = session.acquireTurn().ready.then(() => {
			session.releaseTurn();
		});
		const timedOut = new Promise<void>(resolve => {
			timer = setTimeout(() => {
				logger.warn(
					`ACP session ${session.sessionId}: its turn did not stop in time for the shutdown`,
				);
				resolve();
			}, SHUTDOWN_TURN_TIMEOUT_MS);
		});
		await Promise.race([saved, timedOut]);
		clearTimeout(timer);
	}

	/** Runs `session-end` for a session that is going away. Never throws. */
	private async endSession(session: AcpSession): Promise<void> {
		await this.runSessionHooks(session, 'session-end').catch(error => {
			logger.warn(
				`ACP session ${session.sessionId}: session-end hooks failed: ${String(error)}`,
			);
		});
	}

	/**
	 * Lifecycle hooks for one session run where its turns run: in its working
	 * directory, with its project's trusted plugins.
	 */
	private runSessionHooks(
		session: AcpSession,
		event: 'session-start' | 'user-prompt-submit' | 'session-end',
		context: HookContext = {},
	) {
		return runInSessionContext(session.context, () =>
			withTrustedProjectPlugins(session.cwd, () =>
				runLifecycleHooks(event, context),
			),
		);
	}

	async setSessionMode(
		params: SetSessionModeRequest,
	): Promise<SetSessionModeResponse> {
		const session = this.sessions.get(params.sessionId);
		if (!session) {
			throw new Error(`Session not found: ${params.sessionId}`);
		}
		return runInSessionContext(session.context, () =>
			this.applySessionMode(params, session),
		);
	}

	private async applySessionMode(
		params: SetSessionModeRequest,
		session: AcpSession,
	): Promise<SetSessionModeResponse> {
		session.developmentMode = acpModeToDevelopmentMode(params.modeId);
		logger.info(
			`ACP setSessionMode: session=${params.sessionId} mode=${params.modeId}`,
		);

		// Rebuild system prompt for the new mode
		this.buildSystemPromptForSession(session);

		await this.conn.sessionUpdate({
			sessionId: params.sessionId,
			update: {
				sessionUpdate: 'current_mode_update',
				currentModeId: params.modeId,
			},
		});

		return {};
	}

	async setSessionConfigOption(
		params: SetSessionConfigOptionRequest,
	): Promise<SetSessionConfigOptionResponse> {
		const session = this.sessions.get(params.sessionId);
		if (!session) {
			throw new Error(`Session not found: ${params.sessionId}`);
		}
		return runInSessionContext(session.context, async () => {
			await this.applySessionConfigOption(params, session);
			return {configOptions: await this.buildConfigOptions(session)};
		});
	}

	private async applySessionConfigOption(
		params: SetSessionConfigOptionRequest,
		session: AcpSession,
		{
			sessionOnly = false,
			preferredModel,
		}: {sessionOnly?: boolean; preferredModel?: string} = {},
	): Promise<void> {
		if (params.configId === 'provider') {
			const providerId = params.value;
			if (typeof providerId !== 'string') {
				throw new Error(`Invalid provider value: ${String(providerId)}`);
			}
			const config = getAppConfig();
			const validProviders = (config.providers ?? []).map(p => p.name);
			if (!validProviders.includes(providerId)) {
				throw new Error(`Unknown provider: ${providerId}`);
			}

			const {client: newClient} = await createLLMClient(
				providerId,
				undefined,
				undefined,
				{strictProvider: true},
			);

			const availableModels = await newClient.getAvailableModels();
			let model =
				preferredModel && availableModels.includes(preferredModel)
					? preferredModel
					: session.model;
			if (availableModels.includes(model)) {
				newClient.setModel(model);
			} else if (availableModels.length > 0) {
				model = availableModels[0];
				newClient.setModel(model);
			} else {
				// A provider may list no models. The previous provider's model means
				// nothing there, so the session takes the model the new client has
				// (none, for such a provider) rather than keep a pair that was never
				// valid.
				model = newClient.getCurrentModel();
			}
			this.selectModel(session, providerId, model, newClient, sessionOnly);
			session.reasoningEffort = undefined;

			logger.info(
				`ACP setSessionConfigOption: session=${params.sessionId} configId=${params.configId} value=${providerId}`,
			);
			return;
		}

		if (params.configId === REASONING_CONFIG_ID) {
			const choice = parseReasoningChoice(
				this.clientFor(session).getProviderConfig().sdkProvider,
				params.value,
			);
			if (!choice || !(await this.reasoningAppliesTo(session))) {
				throw new Error(`Invalid reasoning effort: ${String(params.value)}`);
			}
			session.reasoningEffort = choice.effort;
			return;
		}

		if (params.configId !== MODEL_CONFIG_ID) {
			throw new Error(`Unknown config option: ${params.configId}`);
		}

		// The model selector is a string-valued select; reject the boolean shape
		// the request union also permits.
		const modelId = params.value;
		if (typeof modelId !== 'string') {
			throw new Error(`Invalid model value: ${String(modelId)}`);
		}

		const available = await this.clientFor(session).getAvailableModels();
		if (!available.includes(modelId)) {
			throw new Error(`Unknown model: ${modelId}`);
		}

		// A client is never re-pointed: another session may still be on it, or
		// in the middle of a turn that started with it.
		const {client} = await createLLMClient(
			session.provider,
			undefined,
			undefined,
			{strictProvider: true},
		);
		client.setModel(modelId);
		this.selectModel(session, session.provider, modelId, client, sessionOnly);
		session.reasoningEffort = undefined;
		logger.info(
			`ACP setSessionConfigOption: session=${params.sessionId} configId=${params.configId} value=${modelId}`,
		);
	}

	/**
	 * Moves one session to a provider, model and client of its own. The choice
	 * also becomes what sessions created from now on start with, if the launch
	 * folder configures that provider the same way, and the user's last-used
	 * selection, unless `sessionOnly` (a choice the client made for one new
	 * session). Auto-commit in this session writes its messages with
	 * the session's client, which each turn passes to its tool calls, so it no
	 * longer follows whichever session picked a model last.
	 */
	private selectModel(
		session: AcpSession,
		provider: string,
		model: string,
		client: LLMClient,
		sessionOnly: boolean,
	): void {
		session.provider = provider;
		session.model = model;
		session.client = client;
		if (!sessionOnly) {
			// Another folder's provider, and its key, must not become the default
			// of the launch folder, which may not configure it at all.
			if (this.sharesLaunchProvider(session.cwd, provider)) {
				this.initContext.provider = provider;
				this.initContext.model = model;
				this.initContext.client = client;
			}
			// A provider with no model is not a selection worth remembering.
			if (model) {
				updateLastUsed(provider, model);
			}
		}

		// A running turn keeps the prompt and client it started with.
		if (session.turnActive) {
			session.promptStale = true;
		} else {
			this.buildSystemPromptForSession(session);
		}
	}

	/**
	 * Whether `cwd` is the launch folder, or configures the provider exactly as
	 * the launch folder does. Must run in the folder's session context.
	 */
	private sharesLaunchProvider(cwd: string, name: string): boolean {
		const {launchDirectory} = this.initContext;
		if (launchDirectory === undefined) return true;
		if (path.resolve(cwd) === path.resolve(launchDirectory)) return true;
		const find = () => getAppConfig().providers?.find(p => p.name === name);
		const folder = find();
		const launch = runOutsideSessionContext(find);
		return (
			folder !== undefined &&
			launch !== undefined &&
			JSON.stringify(folder) === JSON.stringify(launch)
		);
	}

	private clientFor(session: AcpSession): LLMClient {
		return session.client ?? this.initContext.client;
	}

	/**
	 * Puts a resumed session back on the provider and model it was saved with.
	 * Returns the saved choice when it can no longer be used, so the response
	 * can say the session stayed on the process default.
	 */
	private async restoreSavedModel(
		session: AcpSession,
		saved: {provider: string; model: string},
	): Promise<{provider: string; model: string} | undefined> {
		if (saved.provider === session.provider && saved.model === session.model) {
			return undefined;
		}
		// Saved with no model to name (a provider that lists none): nothing to
		// go back to, so the session stays on the default without a fallback.
		if (!saved.provider || !saved.model) {
			return undefined;
		}
		try {
			const {client} = await createLLMClient(
				saved.provider,
				undefined,
				undefined,
				{strictProvider: true},
			);
			if (!(await client.getAvailableModels()).includes(saved.model)) {
				throw new Error(`model ${saved.model} is not available`);
			}
			client.setModel(saved.model);
			session.provider = saved.provider;
			session.model = saved.model;
			session.client = client;
			this.buildSystemPromptForSession(session);
			return undefined;
		} catch (error) {
			logger.warn(
				`ACP session ${session.sessionId} stays on ${session.provider}/${session.model}: saved ${saved.provider}/${saved.model} is unavailable (${error instanceof Error ? error.message : String(error)})`,
			);
			return {provider: saved.provider, model: saved.model};
		}
	}

	async listSessions(
		params: ListSessionsRequest,
	): Promise<ListSessionsResponse> {
		await this.openSessionStore();
		const sessions = await sessionManager.listSessions(
			params.cwd ? {workingDirectory: params.cwd} : undefined,
		);
		logger.info(`ACP listSessions: found=${sessions.length}`);
		return {
			sessions: sessions.map(s => ({
				sessionId: s.id,
				cwd: s.workingDirectory,
				title: s.title,
				updatedAt: s.lastAccessedAt,
				_meta: {'nanocoder/pinned': s.pinned === true},
			})),
		};
	}

	async deleteSession(
		params: DeleteSessionRequest,
	): Promise<DeleteSessionResponse> {
		await this.openSessionStore();
		// The turn's own save to disk lands before the delete below, not after.
		const evicted = await this.evictSession(params.sessionId, async session => {
			await session.timeline.clear();
		});
		if (!evicted) {
			const persisted = await sessionManager.loadSession(params.sessionId);
			if (persisted) {
				await new TimelineManager(
					persisted.workingDirectory,
					params.sessionId,
				).clear();
			}
			clearAcpReadStubs(params.sessionId);
			await this.releaseMcpServers(params.sessionId);
		}
		await sessionManager.deleteSession(params.sessionId);
		// Evict from in-memory map if present
		this.sessions.delete(params.sessionId);
		clearAcpReadStubs(params.sessionId);
		await this.releaseMcpServers(params.sessionId);
		// A deleted session leaves no reason to keep its background jobs alive.
		await bashExecutor.stopSessionJobs(params.sessionId);
		logger.info(`ACP deleteSession: ${params.sessionId}`);
		return {};
	}

	async resumeSession(
		params: ResumeSessionRequest,
	): Promise<ResumeSessionResponse> {
		await this.openSessionStore();
		const saved = await sessionManager.loadSession(params.sessionId);
		// A session is written to disk once it has something to keep, so one
		// resumed straight after session/new exists only in memory.
		const live = this.sessions.get(params.sessionId);
		const workingDirectory = saved?.workingDirectory ?? live?.cwd;
		if (workingDirectory === undefined) {
			throw new Error(`Session not found on disk: ${params.sessionId}`);
		}
		// Refused before anything is retired: a live copy keeps running.
		await this.assertDirectoryTrusted(workingDirectory);
		const context = createSessionContext(workingDirectory);
		this.initializeWorkingDirectories(context);
		return runInSessionContext(context, () =>
			this.reopenSession(params, context, live),
		);
	}

	private async reopenSession(
		params: ResumeSessionRequest,
		context: SessionContext,
		live: AcpSession | undefined,
	): Promise<ResumeSessionResponse> {
		// Retire any live copy first, so one id never has two sessions running,
		// and read the history after its turn has saved its last messages.
		const evicted = await this.evictSession(params.sessionId, async session => {
			await session.timeline.dispose();
		});
		if (!evicted) {
			await this.releaseMcpServers(params.sessionId);
		}
		// Its turn saves on the way out, so the disk is read after the eviction.
		// Still nothing there: the live copy had nothing worth saving, and is
		// resumed as it was.
		const persisted =
			(await sessionManager.loadSession(params.sessionId)) ??
			(live && {
				workingDirectory: live.cwd,
				messages: live.messages,
				...this.savedModelOf(live),
			});
		if (!persisted) {
			throw new Error(`Session not found on disk: ${params.sessionId}`);
		}
		const session = this.registerSession(
			params.sessionId,
			persisted.workingDirectory,
			parseDisabledTools(params._meta),
			context,
		);
		await this.startOnFolderDefault(session);
		await this.attachFolderTools(session);
		await this.applyMcpServers(session, params.mcpServers);
		session.messages = persisted.messages;
		session.savedHistory = historyDigest(persisted.messages);
		clearAcpReadStubs(params.sessionId);
		const modelFallback = await this.restoreSavedModel(session, persisted);
		logger.info(
			`ACP resumeSession: ${params.sessionId} messages=${persisted.messages.length}`,
		);

		// Replay history so the client rebuilds the thread view.
		await this.replaySessionHistory(session);

		return {
			_meta: {
				...(await this.buildApprovalMeta(session)),
				...this.buildDisabledToolsMeta(session),
				'nanocoder/artifacts': await listSessionArtifacts(params.sessionId),
				...(modelFallback ? {'nanocoder/modelFallback': modelFallback} : {}),
			},
			modes: this.buildModeState(session),
			configOptions: await this.buildConfigOptions(session),
		};
	}

	/**
	 * ACP's core methods don't include a way for the client to rename a
	 * session (title is otherwise agent-driven, from the latest message).
	 * `extMethod` is the protocol's sanctioned escape hatch for exactly this.
	 *
	 * Methods are named `_nanocoder/<name>`. The bare `<name>` still works as a
	 * deprecated alias; anything else is "Method not found" so a client can
	 * tell an unsupported method from a failed one.
	 */
	async extMethod(
		requested: string,
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const method = requested.startsWith(ACP_EXT_PREFIX)
			? requested.slice(ACP_EXT_PREFIX.length)
			: requested;
		const known = method === requested ? ACP_EXT_ALIASES : ACP_EXT_METHODS;
		if (!(known as readonly string[]).includes(method)) {
			throw RequestError.methodNotFound(requested);
		}
		if (method === requested && !this.warnedExtAliases.has(method)) {
			this.warnedExtAliases.add(method);
			logger.warn(
				`ACP extMethod "${method}" is deprecated; use "${ACP_EXT_PREFIX}${method}"`,
			);
		}

		if (method === 'providers/setup') {
			const {cwd, ...entry} = params;
			if (typeof cwd !== 'string' || !path.isAbsolute(cwd))
				throw new Error('Invalid folder');
			await this.assertDirectoryTrusted(cwd, true);
			return runInSessionContext(createSessionContext(cwd), async () => {
				const {setupProvider} = await import('@/acp/provider-setup');
				const result = await setupProvider(cwd, entry, {
					beforeSave: () => this.assertDirectoryTrusted(cwd, true),
				});
				if (result.added) {
					reloadAppConfig();
					if (this.pendingStart?.needsProvider)
						this.pendingStart.needsProvider = false;
				}
				return {...result};
			});
		}
		if (method === 'providers/add') {
			const {cwd, ...entry} = params;
			if (typeof cwd !== 'string' || !path.isAbsolute(cwd))
				throw new Error('Invalid folder');
			await this.assertDirectoryTrusted(cwd);
			return runInSessionContext(createSessionContext(cwd), async () => {
				if (getAppConfig().providers?.some(p => p.name === entry.preset))
					throw new Error('Provider already configured');
				appendProvider(path.join(getConfigPath(), 'agents.config.json'), entry);
				reloadAppConfig();
				return {added: entry.preset};
			});
		}
		if (method === 'models/list') {
			return this.listModels(params);
		}

		if (method === 'renameSession') {
			const sessionId = params.sessionId;
			const title = params.title;
			if (typeof sessionId !== 'string' || typeof title !== 'string') {
				throw new Error(
					'renameSession requires string sessionId and title params',
				);
			}

			await this.openSessionStore();
			const updated = await sessionManager.renameSession(sessionId, title);
			if (!updated) {
				throw new Error(`Session not found on disk: ${sessionId}`);
			}
			logger.info(`ACP extMethod renameSession: ${sessionId} -> "${title}"`);
			return {title: updated.title};
		}

		if (method === 'pinSession') {
			const sessionId = params.sessionId;
			const pinned = params.pinned;
			if (typeof sessionId !== 'string' || typeof pinned !== 'boolean') {
				throw new Error(
					'pinSession requires a string sessionId and a boolean pinned',
				);
			}

			await this.openSessionStore();
			if (!(await sessionManager.setPinned(sessionId, pinned))) {
				throw new Error(`Session not found on disk: ${sessionId}`);
			}
			logger.info(`ACP extMethod pinSession: ${sessionId} pinned=${pinned}`);
			return {pinned};
		}

		if (method === 'timeline/list') {
			const sessionId = params.sessionId;
			if (typeof sessionId !== 'string') {
				throw new Error('timeline/list requires a string sessionId');
			}
			const session = this.requireSession(sessionId);
			return {entries: await session.timeline.list()};
		}

		if (method === 'timeline/read') {
			const {sessionId, checkpointId, path} = params;
			if (
				typeof sessionId !== 'string' ||
				typeof checkpointId !== 'string' ||
				typeof path !== 'string'
			) {
				throw new Error(
					'timeline/read requires string sessionId, checkpointId and path',
				);
			}
			const session = this.requireSession(sessionId);
			return {...(await session.timeline.readBefore(checkpointId, path))};
		}

		if (method === 'timeline/revert') {
			const sessionId = params.sessionId;
			const checkpointId = params.checkpointId;
			if (typeof sessionId !== 'string' || typeof checkpointId !== 'string') {
				throw new Error(
					'timeline/revert requires string sessionId and checkpointId',
				);
			}
			const session = this.requireSession(sessionId);
			if (session.turnActive) {
				throw new Error(
					'Cannot revert the timeline while a prompt is in progress',
				);
			}

			const result = await session.timeline.revertKeepingChanges(
				checkpointId,
				params.overwriteChanged === true ? 'all' : [],
			);
			session.messages = session.messages.slice(
				0,
				resolveTruncationPoint(session.messages, result.revertedTo),
			);
			clearAcpReadStubs(sessionId);
			// Harness chrome, not model output: it tells the user what the revert
			// did. The model learns about the revert from the truncated history
			// itself, so this must never come back as its own past turn.
			session.messages.push({
				role: 'assistant',
				content: `Reverted to before step ${result.revertedTo.seq} (${result.revertedTo.toolName}). ${
					result.filesKept.length > 0
						? `Left as they are, because they may hold changes the agent did not make: ${result.filesKept.join(', ')}. `
						: ''
				}How should we proceed instead?`,
				displayOnly: true,
				sentAt: Date.now(),
			});
			await this.saveAcpSessionToDisk(session);
			await this.replaySessionHistory(session);
			if (result.filesFailed.length > 0) {
				// The conversation is truncated and the entries are gone either way,
				// so the client must learn which paths did not land instead of
				// reporting a clean revert.
				logger.warn(
					`ACP extMethod timeline/revert: ${result.filesFailed.length} file(s) could not be restored: ${result.filesFailed.join(', ')}`,
				);
			}
			logger.info(
				`ACP extMethod timeline/revert: session=${sessionId} checkpoint=${checkpointId}`,
			);
			return {
				revertedTo: result.revertedTo,
				filesRestored: result.filesRestored,
				filesFailed: result.filesFailed,
				filesKept: result.filesKept,
			};
		}

		if (method === 'cancelSubagent') {
			const sessionId = params.sessionId;
			const childRunId = params.childRunId;
			if (typeof sessionId !== 'string' || typeof childRunId !== 'string') {
				throw new Error(
					'cancelSubagent requires string sessionId and childRunId',
				);
			}
			this.requireSession(sessionId);
			// False, not an error, when the run already ended: that race is normal.
			return {cancelled: cancelSubagentRun(sessionId, childRunId)};
		}

		if (
			method === 'trust/status' ||
			method === 'trust/grant' ||
			method === 'trust/revoke'
		) {
			return this.trustMethod(method, params);
		}

		if (method === 'retryTurn') {
			const sessionId = params.sessionId;
			if (typeof sessionId !== 'string') {
				throw new Error('retryTurn requires string sessionId');
			}
			const session = this.requireSession(sessionId);
			if (session.turnActive) {
				throw new Error('Cannot retry turn while a prompt is in progress');
			}
			const promptText =
				typeof params.promptText === 'string'
					? params.promptText.trim()
					: undefined;
			let targetUserIdx = -1;
			if (promptText) {
				for (let i = session.messages.length - 1; i >= 0; i--) {
					const m = session.messages[i];
					if (m.role !== 'user') continue;
					// The stored message carries the per-turn context block, but
					// the client only ever saw the text the user typed, so the
					// block has to come off before comparing — otherwise the
					// exact match misses and the fallback below silently retries
					// the most recent turn instead of the named one.
					const contentStr =
						typeof m.content === 'string'
							? stripTurnContext(m.content).trim()
							: '';
					if (contentStr === promptText) {
						targetUserIdx = i;
						break;
					}
				}
			}
			if (targetUserIdx < 0) {
				for (let i = session.messages.length - 1; i >= 0; i--) {
					if (session.messages[i].role === 'user') {
						targetUserIdx = i;
						break;
					}
				}
			}
			if (targetUserIdx >= 0) {
				session.messages = session.messages.slice(0, targetUserIdx);
				clearAcpReadStubs(sessionId);
				await this.saveAcpSessionToDisk(session);
				await session.timeline.truncateAfter(targetUserIdx);
			}
			logger.info(
				`ACP extMethod retryTurn: session=${sessionId} truncatedTo=${session.messages.length}`,
			);
			return {ok: true, messagesCount: session.messages.length};
		}

		throw RequestError.methodNotFound(requested);
	}

	async unstable_listProviders(
		_params: ListProvidersRequest,
	): Promise<ListProvidersResponse> {
		// The provider list comes from the folder's config, so it waits for trust too.
		await this.startOnceTrusted();
		const config = getAppConfig();
		const providers = (config.providers ?? []).map(p => ({
			id: p.name,
			providerId: p.name,
			required: false,
			supported: ['openai' as const],
		}));
		return {providers};
	}

	async unstable_didFocusDocument(
		params: DidFocusDocumentNotification,
	): Promise<void> {
		const session = this.sessions.get(params.sessionId);
		if (!session) return;
		session.activeFile = params.uri;
		logger.info(
			`ACP didFocusDocument: session=${params.sessionId} uri=${params.uri}`,
		);
	}

	async authenticate(
		_params: AuthenticateRequest,
	): Promise<AuthenticateResponse> {
		return {};
	}

	private initializeWorkingDirectories(context: SessionContext): void {
		const cliDirectories = getCliDirectories();
		runInSessionContext(context, () => {
			setCliDirectories(cliDirectories);
			for (const directory of [
				...loadAdditionalDirectoriesConfig(),
				...cliDirectories,
			]) {
				addWorkingDirectory(
					directory,
					this.initContext.trustDirectory ?? false,
					(cwd, bypass) => this.requireDirectoryTrust(cwd, bypass),
				);
			}
		});
	}

	/**
	 * A session's tools, bash and AGENTS.md all come from its own `cwd`, and
	 * its project plugins load from there. The server checked only the folder
	 * it was started in, so any other folder must be trusted on its own.
	 */
	private async assertDirectoryTrusted(
		cwd: string,
		allowSetup = false,
	): Promise<void> {
		await this.startOnceTrusted(allowSetup);
		if (this.pendingStart) {
			if (path.resolve(cwd) !== path.resolve(this.pendingStart.launchDirectory))
				throw new Error('Set up the launch folder first');
			return;
		}
		const {launchDirectory, trustDirectory} = this.initContext;
		if (launchDirectory === undefined) return;
		const resolved = path.resolve(cwd);
		const isLaunch = resolved === path.resolve(launchDirectory);
		if (isLaunch && (trustDirectory || !this.launchTrustRevoked)) return;
		this.requireDirectoryTrust(resolved);
		if (isLaunch) this.launchTrustRevoked = false;
	}

	/**
	 * With `--wait-for-trust` the server starts without loading its folder.
	 * Every request that would read that folder's config - opening a session or
	 * the saved-session store - gets the trust-required error until the folder
	 * is trusted, then the first one loads it. A failed load is tried again.
	 */
	private async startOnceTrusted(allowSetup = false): Promise<void> {
		const pending = this.pendingStart;
		if (!pending) return;
		this.requireDirectoryTrust(pending.launchDirectory, pending.trustDirectory);
		if (!pending.needsProvider) {
			this.starting ??= pending.start().then(
				context => {
					if (context) {
						this.initContext = context;
						this.pendingStart = undefined;
					} else {
						pending.needsProvider = true;
						this.starting = undefined;
					}
				},
				error => {
					this.starting = undefined;
					throw error;
				},
			);
			await this.starting;
		}
		if (pending.needsProvider && !allowSetup)
			throw new Error('Add a provider before starting a session');
	}

	/** Opens the saved-session store, whose settings come from the folder's config. */
	private async openSessionStore(): Promise<void> {
		await this.startOnceTrusted();
		await sessionManager.initialize();
	}

	private requireDirectoryTrust(cwd: string, bypass = false) {
		const resolved = path.resolve(cwd);
		const trust = ensureDirectoryTrust(resolved, bypass);
		if (trust.trusted) return trust;
		const status =
			trust.recheck === 'changed'
				? 'changed'
				: trust.recheck === 'upgrade'
					? 'needs-re-approval'
					: 'not-trusted';
		logger.warn(`ACP session refused: ${resolved} is ${status}`);
		throw new RequestError(
			ACP_TRUST_REQUIRED_ERROR_CODE,
			`Directory ${resolved} ${untrustedReason(trust.recheck)}. Trust it by running nanocoder there once, or with "nanocoder trust --status" and "nanocoder trust --grant <fingerprint>" in that folder.`,
			{'nanocoder/trustRequired': {cwd: resolved, status}},
		);
	}

	/**
	 * Directory trust for a client that stays connected: the same report,
	 * fingerprint-checked grant and removal as `nanocoder trust`, for the folder
	 * in `cwd`. Nothing the folder defines is loaded or run. A revoke ends the
	 * sessions open in that folder, without running its hooks, and shuts down
	 * its MCP servers. A server started in that folder opens no more sessions
	 * there until it is trusted again (unless run with `--trust-directory`), and
	 * keeps what it loaded at startup until it restarts.
	 */
	private async trustMethod(
		method: 'trust/status' | 'trust/grant' | 'trust/revoke',
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const {cwd, fingerprint} = params;
		if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
			throw new Error(`${method} requires an absolute string cwd`);
		}
		const directory = path.resolve(cwd);

		if (method === 'trust/status') return directoryTrustReport(directory);

		if (method === 'trust/grant') {
			if (typeof fingerprint !== 'string') {
				throw new Error('trust/grant requires a string fingerprint');
			}
			const result = grantTrustIfUnchanged(directory, fingerprint);
			if (result === 'changed') {
				throw new Error(
					`Not trusted: ${directory} changed since that fingerprint was taken. Ask for trust/status again and review it.`,
				);
			}
			if (result === 'not-saved') {
				throw new Error(`Could not save trust for ${directory}.`);
			}
			logger.info(`ACP trust/grant: ${directory}`);
			return directoryTrustReport(directory);
		}

		const result = revokeSavedTrust(directory);
		if (result === 'not-saved') {
			throw new Error(`Could not remove trust for ${directory}.`);
		}
		const normalized = normalizeForCompare(directory); // nosemgrep
		const {launchDirectory} = this.initContext ?? this.pendingStart;
		if (
			launchDirectory !== undefined &&
			normalizeForCompare(launchDirectory) === normalized // nosemgrep
		) {
			this.launchTrustRevoked = true;
		}
		const closedSessions: string[] = [];
		for (const session of [...this.sessions.values()]) {
			if (normalizeForCompare(session.cwd) !== normalized) continue; // nosemgrep
			closedSessions.push(session.sessionId);
			await this.evictSession(
				session.sessionId,
				async closing => {
					await closing.timeline.dispose();
				},
				{runEndHooks: false},
			);
		}
		// Folder tools outlive the sessions that used them, MCP servers included.
		for (const [root, tools] of [...this.folderTools]) {
			if (normalizeForCompare(root) !== normalized) continue; // nosemgrep
			this.folderTools.delete(root);
			try {
				const {toolManager, mcpConnecting} = await tools;
				// A server still connecting would otherwise outlive the revoke.
				await mcpConnecting;
				await toolManager.disconnectMCP();
			} catch (error) {
				logger.warn(`ACP folder MCP disconnect failed: ${String(error)}`);
			}
		}
		logger.info(
			`ACP trust/revoke: ${directory} (${closedSessions.length} sessions closed)`,
		);
		return {path: directory, revoked: result === 'revoked', closedSessions};
	}

	private requireSession(sessionId: string): AcpSession {
		const session = this.sessions.get(sessionId);
		if (!session) {
			throw new Error(`Session not found: ${sessionId}`);
		}
		return session;
	}

	/** The tools and commands a session starts from: its folder's, or the launch folder's. */
	private baseToolsFor(sessionId: string): FolderTools {
		return (
			this.sessionFolders.get(sessionId) ?? {
				toolManager: this.initContext.toolManager,
				customCommandLoader: this.initContext.customCommandLoader,
			}
		);
	}

	/**
	 * Gives a session in a folder other than the launch folder that folder's
	 * tools, commands, skills and MCP servers, set up the first time a session
	 * opens there. Runs in the session's context, so they come from its config.
	 */
	private async attachFolderTools(session: AcpSession): Promise<void> {
		const {launchDirectory} = this.initContext;
		if (launchDirectory === undefined) return;
		const root = path.resolve(session.cwd);
		if (root === path.resolve(launchDirectory)) return;

		let tools = this.folderTools.get(root);
		if (!tools) {
			tools = loadFolderTools(root);
			this.folderTools.set(root, tools);
		}
		const folder = await tools;
		this.sessionFolders.set(session.sessionId, folder);
		// Servers still connecting: their tools join the prompt from the first
		// turn after they are up.
		void folder.mcpConnecting?.then(() => {
			session.promptStale = true;
		});
		// The prompt lists the tools the session has.
		this.buildSystemPromptForSession(session);
	}

	private toolManagerFor(sessionId: string): ToolManager {
		return (
			this.sessionToolManagers.get(sessionId) ??
			this.baseToolsFor(sessionId).toolManager
		);
	}

	/**
	 * Connect the MCP servers a client sent for this session, in place of any it
	 * had before. Their tools exist in this session only. A server that fails to
	 * connect is logged and skipped; the request still succeeds.
	 */
	private async applyMcpServers(
		session: AcpSession,
		requested: McpServer[] | undefined,
	): Promise<void> {
		const {servers, skipped} = acpMcpServersToConfig(requested);
		if (skipped.length > 0) {
			logger.warn(
				`ACP session ${session.sessionId}: unsupported MCP servers skipped: ${skipped.join(', ')}`,
			);
		}
		const existing = this.sessionToolManagers.get(session.sessionId);
		if (servers.length === 0 && !existing) return;

		if (servers.length === 0) {
			await this.releaseMcpServers(session.sessionId);
		} else {
			const manager =
				existing ??
				this.baseToolsFor(session.sessionId).toolManager.forSession();
			this.sessionToolManagers.set(session.sessionId, manager);
			try {
				await manager.initializeMCP(servers, result => {
					if (result.success) {
						logger.info(
							`ACP session ${session.sessionId}: MCP server connected: ${result.serverName}`,
						);
					} else {
						logger.warn(
							`ACP session ${session.sessionId}: MCP server failed: ${result.serverName} (${result.error})`,
						);
					}
				});
			} catch (error) {
				logger.error(
					`ACP session ${session.sessionId}: MCP initialization failed: ${String(error)}`,
				);
			}
		}
		// The prompt lists the tools the session has.
		this.buildSystemPromptForSession(session);
	}

	/** Disconnect the MCP servers this session brought, and only those. */
	private async releaseMcpServers(sessionId: string): Promise<void> {
		const manager = this.sessionToolManagers.get(sessionId);
		this.sessionToolManagers.delete(sessionId);
		try {
			await manager?.disconnectMCP();
		} catch (error) {
			logger.warn(
				`ACP session ${sessionId}: MCP disconnect failed: ${String(error)}`,
			);
		}
	}

	private registerSession(
		sessionId: string,
		cwd: string,
		disabledTools: string[],
		context: SessionContext,
	): AcpSession {
		const session = new AcpSession({
			sessionId,
			cwd,
			conn: this.conn,
			clientCapabilities: this.clientCapabilities,
			// Called inside the session's context, so this reads the session
			// folder's defaultMode, not the launch directory's.
			initialMode: this.initContext.initialMode ?? loadDefaultMode(),
			context,
		});
		session.disabledTools = disabledTools;
		// Pinned now, so a later selection in another session does not move it.
		session.provider = this.initContext.provider;
		session.model = this.initContext.model;
		session.client = this.initContext.client;
		this.sessions.set(sessionId, session);
		this.buildSystemPromptForSession(session);
		// Not awaited: a slow hook must not hold up session/new. The first prompt
		// waits for it, so its output still reaches the model on that prompt.
		session.startHookOutput = this.runSessionHooks(session, 'session-start')
			.then(({output}) => output)
			.catch(error => {
				logger.warn(
					`ACP session ${sessionId}: session-start hooks failed: ${String(error)}`,
				);
				return '';
			});
		return session;
	}

	/**
	 * A session in another project starts on the provider nanocoder started in
	 * that folder would pick, not on the launch folder's: the launch folder's
	 * provider may not be configured there, or be configured differently. Runs
	 * in the session's context, so `getAppConfig()` is the folder's config. The
	 * process default is kept when the folder configures that same provider
	 * the same way, and when the folder's choice cannot be reached.
	 */
	private async startOnFolderDefault(session: AcpSession): Promise<void> {
		const start = await this.resolveFolderStart(session.cwd);
		if (!start) return;
		session.provider = start.provider;
		session.model = start.model;
		session.client = start.client;
		this.buildSystemPromptForSession(session);
		logger.info(
			`ACP session ${session.sessionId} starts on ${session.provider}/${session.model} from ${session.cwd}`,
		);
	}

	/**
	 * The provider, model and client a new session in `cwd` starts on when that
	 * is not the process default, or undefined when it is. Must run in the
	 * folder's session context.
	 */
	private async resolveFolderStart(
		cwd: string,
	): Promise<{provider: string; model: string; client: LLMClient} | undefined> {
		if (this.sharesLaunchProvider(cwd, this.initContext.provider)) {
			return undefined;
		}

		const folderProviders = getAppConfig().providers ?? [];
		const {provider} = resolveStartupProvider(
			undefined,
			undefined,
			loadPreferences().lastProvider,
			folderProviders.map(p => p.name),
		);
		try {
			const {client, actualProvider} = await createLLMClient(provider);
			const lastUsed = getLastUsedModel(actualProvider);
			if (lastUsed && (await client.getAvailableModels()).includes(lastUsed)) {
				client.setModel(lastUsed);
			}
			return {
				provider: actualProvider,
				model: client.getCurrentModel(),
				client,
			};
		} catch (error) {
			logger.warn(
				`ACP: no provider of ${cwd} could be used, so sessions there stay on ${this.initContext.provider}/${this.initContext.model} (${error instanceof Error ? error.message : String(error)})`,
			);
			return undefined;
		}
	}

	/**
	 * Moves a new session to the provider and model its client asked for. A
	 * choice Nanocoder does not offer is logged and skipped, never an error, so
	 * the session still opens and the response shows what is in effect.
	 */
	private async applyStartSelection(
		session: AcpSession,
		meta: unknown,
	): Promise<void> {
		const {provider, model} = parseStartSelection(meta);
		const requests: Array<[string, string]> = [];
		if (provider && provider !== session.provider) {
			requests.push(['provider', provider]);
		}
		if (model) {
			requests.push([MODEL_CONFIG_ID, model]);
		}
		for (const [configId, value] of requests) {
			if (configId === MODEL_CONFIG_ID && value === session.model) continue;
			try {
				await this.applySessionConfigOption(
					{sessionId: session.sessionId, configId, value},
					session,
					{sessionOnly: true, preferredModel: model},
				);
			} catch (error) {
				logger.warn(
					`ACP session ${session.sessionId}: ignoring requested ${configId} "${value}" (${error instanceof Error ? error.message : String(error)})`,
				);
			}
		}
	}

	/**
	 * What a new session in `cwd` would start on, and the models on offer,
	 * without opening a session: nothing is created, saved or started, so a
	 * client can show the choice before the user has typed anything. Another
	 * provider's models need a client for it, so they are read only when asked.
	 */
	private async listModels(
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const {cwd, provider: requested} = params;
		if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
			throw new Error('models/list requires an absolute string cwd');
		}
		if (requested !== undefined && typeof requested !== 'string') {
			throw new Error('models/list provider must be a string');
		}
		await this.assertDirectoryTrusted(cwd, true);
		if (this.pendingStart?.needsProvider) return {needsProvider: true};
		const context = createSessionContext(cwd);
		return runInSessionContext(context, async () => {
			const providers = (getAppConfig().providers ?? []).map(p => p.name);
			const start = (await this.resolveFolderStart(cwd)) ?? {
				provider: this.initContext.provider,
				model: this.initContext.model,
				client: this.initContext.client,
			};
			let {provider, model, client} = start;
			if (requested !== undefined && requested !== start.provider) {
				if (!providers.includes(requested)) {
					throw new Error(`Unknown provider: ${requested}`);
				}
				({client} = await createLLMClient(requested, undefined, undefined, {
					strictProvider: true,
				}));
				provider = requested;
				const lastUsed = getLastUsedModel(requested);
				if (
					lastUsed &&
					(await client.getAvailableModels()).includes(lastUsed)
				) {
					client.setModel(lastUsed);
				}
				model = client.getCurrentModel();
			}
			const models = [...(await client.getAvailableModels())];
			if (model && !models.includes(model)) models.unshift(model);
			return {
				providers: providers.includes(provider)
					? providers
					: [provider, ...providers],
				provider,
				model,
				models,
			};
		});
	}

	/**
	 * The tools this session does not offer or run, so a client can check its
	 * request was honoured. A requested name that is not a known tool is logged
	 * and left out, so the list is what is actually in effect.
	 */
	private buildDisabledToolsMeta(session: AcpSession) {
		const toolManager = this.toolManagerFor(session.sessionId);
		for (const name of session.disabledTools) {
			if (!toolManager.hasTool(name)) {
				logger.debug(
					`ACP session ${session.sessionId}: ignoring unknown disabled tool "${name}"`,
				);
			}
		}
		return {
			[ACP_DISABLED_TOOLS_META]: session.effectiveDisabledTools(name =>
				toolManager.hasTool(name),
			),
		};
	}

	private async buildApprovalMeta(session: AcpSession) {
		return {
			'nanocoder/approval': {
				alwaysAllow: await getAlwaysAllowedTools(
					this.toolManagerFor(session.sessionId),
					session.developmentMode,
					getAppConfig().alwaysAllow ?? [],
					session.effectiveDisabledTools(),
				),
			},
		};
	}

	private buildModeState(session: AcpSession): SessionModeState {
		return {
			currentModeId: developmentModeToAcpMode(session.developmentMode),
			availableModes: getAvailableModes().map(id => ({id, name: id})),
		};
	}

	private async replaySessionHistory(session: AcpSession): Promise<void> {
		for (const message of session.messages) {
			if (isInternalWalkthroughMessage(message)) continue;
			// null when the session was saved without times, so a client does not
			// mistake the moment of the replay for them.
			const _meta = {'nanocoder/sentAt': message.sentAt ?? null};
			if (message.role === 'user') {
				if (typeof message.content === 'string' && message.content.length > 0) {
					await this.conn.sessionUpdate({
						sessionId: session.sessionId,
						update: {
							sessionUpdate: 'user_message_chunk',
							// Per-turn context is harness-authored, so replay shows
							// only what the user actually sent. The stored message
							// keeps it, which is what preserves the cached prefix.
							content: {
								type: 'text',
								text: stripTurnContext(message.content),
							},
							_meta,
						},
					});
				}
			} else if (message.role === 'assistant') {
				// runAcpConversation no longer stores whitespace-only reasoning, so
				// this guard is for sessions written before that — replaying one
				// would otherwise open a thought section that renders to nothing.
				if (message.reasoning && message.reasoning.trim().length > 0) {
					await this.conn.sessionUpdate({
						sessionId: session.sessionId,
						update: {
							sessionUpdate: 'agent_thought_chunk',
							content: {type: 'text', text: message.reasoning},
						},
					});
				}
				if (typeof message.content === 'string' && message.content.length > 0) {
					await this.conn.sessionUpdate({
						sessionId: session.sessionId,
						update: {
							sessionUpdate: 'agent_message_chunk',
							content: {type: 'text', text: message.content},
							_meta,
						},
					});
				}
				if (message.tool_calls && message.tool_calls.length > 0) {
					for (const tc of message.tool_calls) {
						await this.conn.sessionUpdate({
							sessionId: session.sessionId,
							update: {
								// Replay tool calls as already completed
								sessionUpdate: 'tool_call',
								toolCallId: tc.id,
								title: tc.function.name,
								rawInput: tc.function.arguments,
								status: 'completed',
							},
						});
					}
				}
				if (message.responseUsage || message.durationMs || message.outcome) {
					await this.conn.sessionUpdate({
						sessionId: session.sessionId,
						update: {
							sessionUpdate: 'agent_message_chunk',
							content: {type: 'text', text: ''},
							_meta: {
								...(message.responseUsage
									? {'nanocoder/response-usage': message.responseUsage}
									: {}),
								...(message.durationMs
									? {'nanocoder/durationMs': message.durationMs}
									: {}),
								...(message.outcome
									? {'nanocoder/outcome': message.outcome}
									: {}),
							},
						},
					});
				}
			}
		}
	}

	private addCancelNotice(session: AcpSession, durationMs: number): void {
		const text = '\n\n_Cancelled by user._\n';
		this.conn.sessionUpdate({
			sessionId: session.sessionId,
			update: {
				sessionUpdate: 'agent_message_chunk',
				content: {type: 'text', text},
			},
		});
		session.messages.push({
			role: 'assistant',
			content: text,
			displayOnly: true,
			durationMs,
			outcome: 'cancelled',
		});
	}

	private attachResponseUsage(
		session: AcpSession,
		response: PromptResponse,
		previousAssistant?: (typeof session.messages)[number],
		turnDurationMs?: number,
	): void {
		const assistant = findLastAssistantMessage(session);
		if (!assistant || assistant === previousAssistant) return;

		if (turnDurationMs !== undefined) {
			assistant.durationMs = turnDurationMs;
			assistant.outcome = 'completed';
		}

		if (!response.usage) return;

		const cost = (
			response._meta as
				| {'nanocoder/usage'?: {cost?: unknown}}
				| null
				| undefined
		)?.['nanocoder/usage']?.cost;
		assistant.responseUsage = {
			inputTokens: response.usage.inputTokens,
			outputTokens: response.usage.outputTokens,
			totalTokens: response.usage.totalTokens,
			...(typeof cost === 'number' && Number.isFinite(cost) ? {cost} : {}),
		};
	}

	private async reasoningAppliesTo(session: AcpSession): Promise<boolean> {
		const client = this.clientFor(session);
		const providerConfig = client.getProviderConfig();
		const model = session.model || client.getCurrentModel();
		return reasoningApplies({
			sdkProvider: providerConfig.sdkProvider,
			providerSwitch: providerConfig.supportsReasoningEffort,
			modelReasons: model ? await getModelSupportsReasoning(model) : null,
		});
	}

	// 0.25.0 folded model selection into the generic session-config system: a
	// single "select" option in the `model` category, switched via
	// setSessionConfigOption rather than the removed unstable_setSessionModel.
	private async buildConfigOptions(
		session: AcpSession,
	): Promise<SessionConfigOption[]> {
		const client = this.clientFor(session);
		const available = await client.getAvailableModels();
		const currentModelId = session.model || client.getCurrentModel();

		const modelIds = [...available];
		// Ensure the active model is always present in the list so clients can
		// render the current selection even if it is not in the provider's list.
		if (!available.includes(currentModelId) && currentModelId.length > 0) {
			modelIds.unshift(currentModelId);
		}

		const config = getAppConfig();
		const providerNames = (config.providers ?? []).map(p => p.name);
		const currentProvider =
			session.provider || client.getProviderConfig().name || 'openai';

		const providerIds = [...providerNames];
		if (
			!providerNames.includes(currentProvider) &&
			currentProvider.length > 0
		) {
			providerIds.unshift(currentProvider);
		}

		const reasoning = (await this.reasoningAppliesTo(session))
			? buildReasoningOption(
					client.getProviderConfig().sdkProvider,
					session.reasoningEffort,
				)
			: undefined;

		return [
			{
				type: 'select',
				id: 'provider',
				name: 'Provider',
				category: 'model',
				currentValue: currentProvider,
				options: providerIds.map(id => ({name: id, value: id})),
			},
			{
				type: 'select',
				id: MODEL_CONFIG_ID,
				name: 'Model',
				category: 'model',
				currentValue: currentModelId,
				options: modelIds.map(id => ({name: id, value: id})),
			},
			...(reasoning ? [reasoning] : []),
		];
	}

	/**
	 * The mode block for this session's next turn, to carry at the end of the
	 * user's message. Empty unless `promptLanes` is on, in which case the
	 * system prompt is mode-neutral and this is where the mode lives (#1574).
	 *
	 * Callers are already inside the session's context, so the flag and the
	 * tune come from the session's own project config.
	 */
	private modeContextForSession(session: AcpSession): string {
		const tune = resolveTune(
			getAppConfig(),
			this.clientFor(session).getProviderConfig(),
			loadPreferences(),
		);
		return modeTurnContext(
			session.developmentMode,
			tune,
			this.toolManagerFor(session.sessionId).getAvailableToolNames(
				tune,
				session.developmentMode,
				session.effectiveDisabledTools(),
				session.model,
			),
			session.model,
		);
	}

	private buildSystemPromptForSession(session: AcpSession): void {
		const toolManager = this.toolManagerFor(session.sessionId);
		const {provider, model} = session;

		const tune = resolveTune(
			getAppConfig(),
			this.clientFor(session).getProviderConfig(),
			loadPreferences(),
		);
		// This session's own preset, applied to its turns only. The process-wide
		// one would change when every other session compacts, mid-turn included.
		session.aggressiveCompact = Boolean(tune.enabled && tune.aggressiveCompact);
		const tuneToolMode = getTuneToolMode(tune);
		session.nativeToolsDisabled = tuneToolMode !== 'native';
		const toolsDisabled =
			tuneToolMode !== 'native' || isToolCallingDisabled(provider, model);
		const fallbackToolFormat: 'xml' | 'json' =
			tuneToolMode === 'json' ? 'json' : 'xml';

		// Inside the session's scope, so the working directory the prompt reports
		// and the AGENTS.md it appends come from the session's `cwd`. Which also
		// means `promptLanes` has to be read in there: the flag comes from the
		// session's own project config, not the launch folder's.
		const availableNames = runInSessionContext(session.context, () =>
			getAppConfig().promptLanes === true
				? toolManager.getOfferedToolNames(
						tune,
						session.effectiveDisabledTools(),
						model,
					)
				: toolManager.getAvailableToolNames(
						tune,
						session.developmentMode,
						session.effectiveDisabledTools(),
						model,
					),
		);
		const basePrompt = runInSessionContext(session.context, () =>
			buildSystemPrompt(
				session.developmentMode,
				tune,
				availableNames,
				toolsDisabled,
				getAppConfig().systemPrompt,
				model,
				undefined,
				toolManager,
			),
		);
		const toolsForPrompt = toolsDisabled
			? toolManager.getFilteredTools(availableNames)
			: {};
		const systemContent = appendToolDefinitionsToPrompt(
			basePrompt,
			toolsDisabled,
			fallbackToolFormat,
			toolsForPrompt,
		);
		setLastBuiltPrompt(systemContent);
		session.includeAgentsMd = shouldIncludeAgentsMd(
			tune,
			model,
			getAppConfig().systemPrompt,
		);

		session.baseSystemMessage = {role: 'system', content: systemContent};
		session.systemMessage = session.baseSystemMessage;
	}

	/**
	 * What a saved session records as its provider and model: the session's
	 * own, else what its client says, never a made-up default. An invented
	 * pair would be restored on resume as if the user had picked it.
	 */
	private savedModelOf(session: AcpSession): {provider: string; model: string} {
		const client = this.clientFor(session);
		return {
			provider: session.provider || client.getProviderConfig().name || '',
			model: session.model || client.getCurrentModel() || '',
		};
	}

	/**
	 * The client owns this session's id, so its history has to stay under it.
	 * When another process changed the saved copy since, that copy is kept as a
	 * session of its own instead of being written over.
	 */
	private async keepOtherProcessTurns(
		session: AcpSession,
		saved: Session,
	): Promise<void> {
		if (
			session.savedHistory === undefined ||
			session.savedHistory === historyDigest(saved.messages)
		) {
			return;
		}
		const {id, createdAt: _createdAt, ...rest} = saved;
		const kept = await sessionManager.createSession({
			...rest,
			title: forkTitle(saved.title),
			titleManuallySet: true,
			parentId: id,
		});
		logger.warn(
			`ACP session ${id} was also changed by another process; its version is kept as session ${kept.id}`,
		);
	}

	private async saveAcpSessionToDisk(session: AcpSession): Promise<void> {
		try {
			// First, see if it already exists to preserve createdAt/title
			let existingSession = undefined;
			try {
				existingSession = await sessionManager.loadSession(session.sessionId);
				if (!existingSession) {
					const read = await sessionManager.readSessionResult(
						session.sessionId,
					);
					if (!read.ok && read.reason === 'corrupt') {
						await sessionManager.quarantineCorruptSession(session.sessionId);
					}
				}
			} catch (_e) {
				// Ignore if it doesn't exist yet
			}

			if (existingSession) {
				await this.keepOtherProcessTurns(session, existingSession);
			}

			const timestamp = new Date().toISOString();

			// We only want user/assistant messages for the title generation/saving
			const saveableMessages = session.messages.filter(
				m => (m.role === 'user' || m.role === 'assistant') && !m.displayOnly,
			);

			if (saveableMessages.length === 0) {
				if (existingSession) {
					await sessionManager.saveSession({
						...this.savedModelOf(session),
						id: session.sessionId,
						title: existingSession.title || 'New Session',
						titleManuallySet: existingSession.titleManuallySet,
						pinned: existingSession.pinned,
						titleGenerated: existingSession.titleGenerated,
						createdAt: existingSession.createdAt || timestamp,
						lastAccessedAt: timestamp,
						messageCount: 0,
						workingDirectory: session.cwd,
						messages: [],
					});
					session.savedHistory = historyDigest([]);
				}
				return;
			}

			// A session file that cannot be read still has its index entry, which
			// holds everything this save carries forward. Without it the pin, the
			// creation time and a chosen title would be reset.
			const previous =
				existingSession ??
				(await sessionManager.listSessions()).find(
					s => s.id === session.sessionId,
				);

			// Simple title generation if it's new. A user-renamed title is never
			// auto-derived over — the flag below is what tells the CLI's autosave
			// the same thing, so it has to be carried forward on every save.
			let title = previous?.title;
			if (!title || title === 'New Session') {
				const firstUserMessage = saveableMessages.find(m => m.role === 'user');
				title =
					(typeof firstUserMessage?.content === 'string'
						? deriveTitleFromFirstMessage(firstUserMessage.content)
						: null) ?? 'New Session';
			}

			const messages = session.messages.map(m => {
				if (m.role === 'user' && typeof m.content === 'string') {
					return {
						...m,
						content: m.content.replace(ACTIVE_FILE_PREFIX, ''),
					};
				}
				return m;
			}); // We save the raw AcpSession messages with UI prefix stripped
			// Taken before the write: a turn can still be adding to the messages.
			const digest = historyDigest(messages);
			await sessionManager.saveSession({
				...this.savedModelOf(session),
				id: session.sessionId,
				title,
				titleManuallySet: previous?.titleManuallySet,
				pinned: previous?.pinned,
				titleGenerated: previous?.titleGenerated,
				createdAt: previous?.createdAt || timestamp,
				lastAccessedAt: timestamp,
				messageCount: saveableMessages.length,
				workingDirectory: session.cwd,
				messages,
			});
			session.savedHistory = digest;
		} catch (error) {
			logger.error(`Failed to save session to disk: ${error}`);
		}
	}
}

function historyDigest(messages: readonly Message[]): string {
	return createHash('sha256').update(JSON.stringify(messages)).digest('hex');
}

function stampTurnReplies(session: AcpSession, turnStart: number): void {
	const start = session.messages.findIndex(
		message => message.sentAt === turnStart,
	);
	if (start === -1) return;
	const now = Date.now();
	for (const message of session.messages.slice(start)) {
		if (message.role === 'assistant') message.sentAt ??= now;
	}
}

function findLastAssistantMessage(
	session: AcpSession,
): (typeof session.messages)[number] | undefined {
	for (let index = session.messages.length - 1; index >= 0; index--) {
		if (session.messages[index].role === 'assistant') {
			return session.messages[index];
		}
	}
	return undefined;
}

function isToolCallingDisabled(provider: string, model: string): boolean {
	const config = getAppConfig();
	const providerConfig = config.providers?.find(p => p.name === provider);
	if (!providerConfig) return false;
	return providerConfig.disableToolModels?.includes(model) ?? false;
}
