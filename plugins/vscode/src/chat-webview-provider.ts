import {randomBytes} from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {diffLines} from 'diff';
import { WebviewToExtensionMessage, ExtensionToWebviewMessage, MentionItem, WebviewMessageAddProvider, ExtensionMessageSettingsData } from './webview-protocol';

import { NanocoderAcpClient } from './acp-client';
import { DiffManager } from './diff-manager';
import {ArtifactController} from './artifact-controller';
import {PlanReviewController} from './plan-review-controller';
import { SettingsData, SettingsManager } from './settings-manager';
import { searchMentions, MentionSearchDeps } from './mention-search';
import { resolveExtensionCwd, resolveProjectCwd } from './workspace-utils';
import {
	findOpenDocumentText,
	readAttachedFile,
	readCappedDirectory,
} from './context-attachment';
import { PromptQueue, type QueuedPrompt } from './prompt-queue';
import { PROVIDER_TEMPLATES, TemplateField } from '../../../source/wizards/templates/provider-templates';

/**
 * Excluded from `@` search regardless of user settings — never useful context.
 * Merged with the user's own excludes in `_mentionExcludeGlob`.
 */
const MENTION_ALWAYS_EXCLUDE = [
	'**/node_modules/**',
	'**/.git/**',
	'**/dist/**',
	'**/out/**',
	'**/build/**',
	'**/.next/**',
	'**/coverage/**',
	'**/.nanocoder/timeline/**',
	'**/.nanocoder/checkpoints/**',
];

/**
 * How long an editor-driven prompt waits for the webview shell and the ACP
 * session before it is dropped. Without a bound, a prompt queued while the CLI
 * is down would fire whenever the connection eventually came up - long after
 * the user moved on from the code they clicked.
 */
const PENDING_PROMPT_TIMEOUT_MS = 30_000;

/**
 * How long a session switch waits for the cancelled turn to end. Cancelling
 * only notifies the agent, so a hung tool or provider can keep the turn open
 * indefinitely; the switch goes ahead once this runs out.
 */
const CANCEL_TURN_TIMEOUT_MS = 5_000;

export class ChatWebviewProvider
	implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = 'nanocoder.chatView';

	private _view?: vscode.WebviewView;
	private _isWebviewReady = false;
	private _isInitializingSession = false;
	private readonly _planReview = new PlanReviewController();
	private readonly _artifacts = new ArtifactController();
	/** Code lens prompt waiting on the webview shell and the ACP session. */
	private _pendingPrompt: string | null = null;
	private _pendingPromptTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly _queue = new PromptQueue();
	private readonly _settingsManager: SettingsManager;
	private _isResumingSession = false;
	private _targetResumingSessionId?: string;
	private _resumedSessionUpdates: any[] = [];
	private _resumedArtifactsMeta: unknown = undefined;
	/** The running turn, settled once its prompt has returned and its response was posted. */
	private _activeTurn: Promise<void> | null = null;
	/**
	 * Bumped when the shown conversation is replaced (New Chat, a resume), so a
	 * turn that outlives its conversation can tell and stay silent.
	 */
	private _conversation = 0;
	private _cancelTurnTimeoutMs = CANCEL_TURN_TIMEOUT_MS;

	constructor(
		private readonly _extensionUri: vscode.Uri,
		private readonly _outputChannel: vscode.OutputChannel,
		private readonly _acpClient: NanocoderAcpClient,
		private readonly _diffManager: DiffManager
	) {
		this._settingsManager = new SettingsManager(this._outputChannel);
		// Listen for session updates from ACP
		this._acpClient.onSessionUpdate = (update: any) => {
			const updateSessionId = update?.sessionId ?? update?.update?.sessionId;
			const currentSessionId = this._acpClient.sessionId;
			const isCurrentSessionUpdate = Boolean(
				updateSessionId && currentSessionId && updateSessionId === currentSessionId
			);

			// Only buffer replay updates matching the target resumed session.
			// Live updates from the current active/streaming session must stream through.
			if (this._isResumingSession) {
				const isTargetReplay = Boolean(
					this._targetResumingSessionId && updateSessionId === this._targetResumingSessionId
				);
				if (isTargetReplay || (!updateSessionId && !isCurrentSessionUpdate)) {
					this._resumedSessionUpdates.push(update);
					return;
				}
			}
			// A session the user left can still flush a few updates; they belong
			// to a transcript that is no longer shown. After New Chat there is no
			// current session at all until the next message.
			if (updateSessionId && !isCurrentSessionUpdate) {
				return;
			}
			this._planReview.observeSessionUpdate(update);
			if (this._artifacts.observeSessionUpdate(update)) {
				this.postArtifacts();
			}
			this.handleDiffs(update);
			this.postMessage({
				type: 'acpUpdate',
				update
			});
		};

		this._acpClient.onSessionArtifacts = (meta: unknown) => {
			if (this._isResumingSession) {
				this._resumedArtifactsMeta = meta;
				return;
			}
			this._artifacts.replaceFromMeta(meta);
			this.postArtifacts();
		};

		this._acpClient.onPermissionRequested = (toolCallId: string, toolCall: any, options?: any[]) => {
			this.handleDiffs(toolCall);
			this.postMessage({
				type: 'permissionRequested',
				toolCallId,
				toolCall,
				options
			});
		};

		this._acpClient.onPermissionsCancelled = (toolCallIds: string[]) => {
			this.postMessage({
				type: 'permissionsCancelled',
				toolCallIds
			});
		};

		this._acpClient.onStateSync = (state: any) => {
			this.postMessage({
				type: 'syncState',
				...state
			});
		};

		// Refresh the history list after a background title update.
		this._acpClient.onSessionTitleChanged = () => {
			void this._broadcastSessions();
		};

		this._acpClient.onConnectionReady = () => {
			void this._diffManager.clearPendingChanges();
			this._initializeSessionIfReady();
		};
	}

	private handleDiffs(payload: any) {
		const update = payload?.update || payload;
		if (update?.content && Array.isArray(update.content)) {
			for (const block of update.content) {
				if (block.type === 'diff' && block.path) {
					const toolCallId = update.toolCallId || payload.toolCallId;
					const id = toolCallId ? `${toolCallId}_${path.normalize(block.path)}` : block.path;
					const isNew = !this._diffManager.getPendingChange(id);
					this._diffManager.addPendingChange({
						type: 'file_change',
						id,
						filePath: block.path,
						originalContent: block.oldText || '',
						newContent: block.newText || '',
						toolName: update.title || update.name || 'edit',
						toolArgs: update.rawInput || {}
					});

					if (isNew) {
						this._postPendingChangeAdded(
							toolCallId || block.path,
							block.path,
							block.oldText || '',
							block.newText || ''
						);
					}
				}
			}
		}
	}

	private _postPendingChangeAdded(
		toolCallId: string,
		filePath: string,
		oldText: string,
		newText: string
	) {
		const changes = diffLines(oldText, newText);
		const additions = changes
			.filter(change => change.added)
			.reduce((total, change) => total + (change.count ?? 0), 0);
		const deletions = changes
			.filter(change => change.removed)
			.reduce((total, change) => total + (change.count ?? 0), 0);
		this.postMessage({
			type: 'pendingChangeAdded',
			toolCallId,
			filePath,
			additions,
			deletions
		});
	}

	// A diff can arrive before the webview exists, and the dedup in handleDiffs
	// would then skip it forever, so the card is rebuilt once the webview is ready.
	private _replayPendingChanges() {
		for (const change of this._diffManager.getPendingChanges()) {
			const suffix = `_${path.normalize(change.filePath)}`;
			const toolCallId = change.id.endsWith(suffix)
				? change.id.slice(0, -suffix.length)
				: change.id;
			this._postPendingChangeAdded(
				toolCallId,
				change.filePath,
				change.originalContent,
				change.newContent
			);
		}
	}

	/**
	 * Reveal the chat view and run `text` as a prompt. An editor code lens can
	 * fire long before the sidebar has ever been opened, so the prompt is held
	 * until the shell reports ready and a session exists.
	 */
	public async sendPrompt(text: string) {
		this._queuePendingPrompt(text);
		await vscode.commands.executeCommand(`${ChatWebviewProvider.viewType}.focus`);
		await this._initializeSessionIfReady();
	}

	private _queuePendingPrompt(text: string) {
		this._clearPendingPrompt();
		this._pendingPrompt = text;
		this._pendingPromptTimer = setTimeout(() => {
			this._pendingPromptTimer = null;
			this._pendingPrompt = null;
			vscode.window.showWarningMessage(
				'Nanocoder: the agent did not start in time, so your editor request was not sent. Try again once the chat view is connected.',
			);
		}, PENDING_PROMPT_TIMEOUT_MS);
	}

	private _clearPendingPrompt() {
		if (this._pendingPromptTimer) {
			clearTimeout(this._pendingPromptTimer);
			this._pendingPromptTimer = null;
		}
		this._pendingPrompt = null;
	}

	/**
	 * Hand a queued prompt to the webview. Cleared before posting so a failed
	 * delivery can't be retried into a half-loaded shell.
	 */
	private _flushPendingPrompt() {
		const text = this._pendingPrompt;
		if (text === null) {
			return;
		}
		this._clearPendingPrompt();
		this.postMessage({type: 'runPrompt', text});
	}

	/**
	 * Registered with the extension's subscriptions so a deactivate cannot
	 * leave the pending-prompt timer running against a disposed view.
	 */
	public dispose() {
		this._clearPendingPrompt();
	}

	public requestCopyLastCodeBlock() {
		if (!this._view) {
			vscode.window.showInformationMessage('Nanocoder: open the Nanocoder chat view first.');
			return;
		}
		this.postMessage({type: 'copyLastCodeBlock'});
	}

	public toggleHistory() {
		if (this._view) {
			this._view.webview.postMessage({ type: 'toggleHistory' });
		}
	}

	public resetPlanReview(): void {
		this._planReview.reset();
	}

	public resetSessionState(): void {
		this._conversation++;
		this._planReview.reset();
		this._artifacts.reset();
		void this._diffManager.clearPendingChanges();
		this.postArtifacts();
	}

	private postArtifacts(): void {
		this.postMessage({
			type: 'artifactsUpdated',
			artifacts: this._artifacts.artifacts,
		});
	}

	/**
	 * Signal turn completion so the webview can flip back to the send button.
	 * Forwards the per-turn token usage and estimated cost so the webview can
	 * render the usage indicator under the response. `outcome` distinguishes a
	 * user cancel from a real failure; pass 'failed' explicitly when the turn
	 * threw before a response existed.
	 */
	private postPromptResponse(
		response?: import('@agentclientprotocol/sdk').PromptResponse,
		outcomeOverride?: 'completed' | 'cancelled' | 'failed',
	): void {
		const outcome =
			outcomeOverride ??
			(response?.stopReason === 'cancelled'
				? 'cancelled'
				: response
					? 'completed'
					: 'failed');
		this.postMessage({
			type: 'acpUpdate',
			update: {
				sessionUpdate: 'prompt_response',
				outcome,
				usage: response?.usage,
				cost: (response?._meta as Record<string, any> | undefined)?.['nanocoder/usage']?.cost,
			},
		});
	}

	public toggleSettings() {
		if (this._view) {
			this._view.webview.postMessage({ type: 'toggleSettings' });
		}
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	) {
		this._view = webviewView;
		// A re-resolve means a brand new shell that has not run its script yet.
		// Leaving the flag set from the previous one would let a queued prompt
		// post into a webview with no message listener attached, dropping it.
		this._isWebviewReady = false;
		webviewView.onDidDispose(() => {
			// A disposal can land after a newer view has already been resolved
			// (VS Code tears the old one down late). Without this guard that
			// stale event would null out the live view and drop its state.
			if (this._view !== webviewView) {
				return;
			}
			this._view = undefined;
			this._isWebviewReady = false;
			// A queued prompt is deliberately kept: a disposal is usually a
			// re-reveal in progress, and the next resolve is what delivers it.
			// The timeout is what bounds the wait if no view comes back.
		});

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [
				this._extensionUri
			]
		};

		// Preserve the webview DOM when user switches to another sidebar view.
		// Without this, VS Code destroys and recreates the webview every switch,
		// wiping the transcript even though the ACP session is still alive.
		// NOTE: retainContextWhenHidden is set on registerWebviewViewProvider in extension.ts.

		webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

		webviewView.webview.onDidReceiveMessage(
			async (message: WebviewToExtensionMessage) => {
				await this._handleWebviewMessage(message);
			},
		);
	}

	private async _handleWebviewMessage(message: WebviewToExtensionMessage): Promise<void> {
		switch (message.type) {
					case 'ready':
						this._outputChannel.appendLine('[Webview] Chat shell is ready.');
						this._isWebviewReady = true;
						this._replayPendingChanges();
						this._handleTokenUsageVisibility();
						this._initializeSessionIfReady();
						break;
					case 'submitMessage':
						this._outputChannel.appendLine(`[Webview] User submitted: ${message.text}`);
						this._handleSubmit(message.id, message.text, message.images);
						break;
					case 'retryMessage':
						this._outputChannel.appendLine(`[Webview] User retried message: ${message.text}`);
						await this._acpClient.retryTurn(message.text);
						this._handleSubmit(undefined, message.text, message.images);
						break;
					case 'cancel':
						this._outputChannel.appendLine('[Webview] User cancelled operation.');
						this.cancel();
						break;
					case 'cancelQueuedMessage':
						this._removeQueuedPrompt(message.id);
						break;
					case 'approveTool':
						this._outputChannel.appendLine(`[Webview] User approved tool: ${message.toolCallId}`);
						this._acpClient.resolvePermission(message.toolCallId, true);
						break;
					case 'denyTool':
						this._outputChannel.appendLine(`[Webview] User denied tool: ${message.toolCallId}`);
						this._acpClient.resolvePermission(message.toolCallId, false);
						break;
					case 'resolveTool':
						this._outputChannel.appendLine(`[Webview] User resolved tool: ${message.toolCallId} with option: ${message.optionId}`);
						this._acpClient.resolvePermission(message.toolCallId, message.optionId);
						break;
					case 'showDiff':
						this._outputChannel.appendLine(`[Webview] User requested to see diff for: ${message.toolCallId}`);
						void this._diffManager.showDiff(message.toolCallId, {
							filePath: message.filePath,
						});
						break;

					case 'setMode':
						this._outputChannel.appendLine(`[Webview] User selected mode: ${message.mode}`);
						if (message.mode !== 'plan') {
							this._planReview.revise();
						}
						this._acpClient.setSessionMode(message.mode);
						break;
					case 'approvePlan':
						this._outputChannel.appendLine('[Webview] User approved the implementation plan.');
						this._trackTurn(this._approvePlan());
						break;
					case 'revisePlan':
						this._outputChannel.appendLine('[Webview] User requested plan revisions.');
						this._planReview.revise();
						break;
					case 'setProvider':
						this._outputChannel.appendLine(`[Webview] User selected provider: ${message.provider}`);
						void this._switchProvider(message.provider);
						break;
					case 'setModel':
						this._outputChannel.appendLine(`[Webview] User selected model: ${message.model}`);
						void this._switchModel(message.model);
						break;
					case 'listSessions':
						this._broadcastSessions();
						break;
					case 'resumeSession':
						await this.resumeSession(message.sessionId);
						break;
					case 'deleteSession':
						this._outputChannel.appendLine(`[Webview] User deleted session: ${message.sessionId}`);
						this._acpClient.deleteSession(message.sessionId).then(() => {
							this._broadcastSessions();
						});
						break;
					case 'renameSession':
						this._outputChannel.appendLine(`[Webview] User renamed session: ${message.sessionId} -> ${message.title}`);
						this._acpClient.renameSession(message.sessionId, message.title).then(() => {
							this._broadcastSessions();
						});
						break;
					case 'requestSettings':
						this._outputChannel.appendLine('[Webview] Settings data requested.');
						this._handleRequestSettings();
						break;
					case 'updateSetting':
						this._outputChannel.appendLine(`[Webview] Update setting: ${message.key}`);
						void this._handleUpdateSetting(message.key, message.value).catch(error => {
							this._outputChannel.appendLine(`[Webview] Failed to update setting: ${error}`);
						});
						break;
					case 'openConfigFile':
						this._outputChannel.appendLine(`[Webview] Open config file: ${message.file}`);
						this._handleOpenConfigFile(message.file);
						break;
					case 'restartAcp':
						this._outputChannel.appendLine('[Webview] Restart ACP requested.');
						vscode.commands.executeCommand('nanocoder.restartAcp');
						break;
					case 'requestPathInfo': {
						try {
							const stat = fs.statSync(message.path);
							const kind = stat.isDirectory() ? 'folder' : 'file';
							const name = path.basename(message.path);
							this.postMessage({ type: 'pathInfoResolved', path: message.path, name, kind });
						} catch (err) {
							// Path doesn't exist or access denied. Nothing to attach, but
							// log it — a drop that resolves to a bad path is otherwise a
							// completely silent no-op with no way to diagnose it.
							this._outputChannel.appendLine(
								`[Webview] Could not resolve dropped path "${message.path}": ${err}`,
							);
						}
						break;
					}
					case 'requestMentionCompletions': {
						this._handleMentionCompletions(message.query, message.requestId);
						break;
					}
					case 'requestOpenDialog': {
						vscode.window.showOpenDialog({
							canSelectFiles: true,
							canSelectFolders: true,
							canSelectMany: true,
							openLabel: 'Attach'
						}).then(uris => {
							if (uris && uris.length > 0) {
								uris.forEach(uri => {
									try {
										const stat = fs.statSync(uri.fsPath);
										const kind = stat.isDirectory() ? 'folder' : 'file';
										const name = path.basename(uri.fsPath);
										this.postMessage({ type: 'pathInfoResolved', path: uri.fsPath, name, kind });
									} catch {}
								});
							}
						});
						break;
					}
					case 'openPath': {
						const uri = vscode.Uri.file(message.path);
						if (message.kind === 'folder') {
							// Reveal and focus folder in Explorer sidebar
							vscode.commands.executeCommand('revealInExplorer', uri);
						} else {
							// Open file in editor
							vscode.window.showTextDocument(uri, { preview: false, preserveFocus: false });
						}
						break;
					}
					case 'showError':
						this._outputChannel.appendLine(`[Webview] Error: ${message.message}`);
						vscode.window.showErrorMessage(message.message);
						break;
					case 'copyToClipboard':
						this._copyToClipboard(message.text);
						break;
					case 'addProvider':
						this._outputChannel.appendLine(`[Webview] Add provider requested: ${message.provider.name}`);
						void this._handleAddProvider(message.provider);
						break;
				}
	}

	public postMessage(message: ExtensionToWebviewMessage) {
		if (this._view) {
			this._view.webview.postMessage(message);
		}
	}

	public refreshSettings(): void {
		this._handleRequestSettings();
	}

	/**
	 * Stop the in-flight turn and discard every waiting follow-up.
	 * Shared by the webview Stop/Escape path and the `nanocoder.cancel` command.
	 */
	public cancel(): void {
		this._discardQueuedPrompts('cancel');
		void this._acpClient.cancel();
	}

	/**
	 * Drop waiting prompts without talking to ACP. The in-flight mutex stays
	 * held until that turn's `finally` drains. Used by New Chat so a stale
	 * follow-up cannot fire into the empty session.
	 */
	public discardQueuedPrompts(reason: string): string[] {
		return this._discardQueuedPrompts(reason);
	}

	private async _initializeSessionIfReady() {
		if (this._isInitializingSession) {
			return;
		}
		if (!this._isWebviewReady) {
			this._outputChannel.appendLine('[Extension] ACP ready; waiting for webview before creating session.');
			return;
		}
		if (!this._acpClient.isHandshakeComplete) {
			this._outputChannel.appendLine('[Extension] Webview ready; waiting for ACP handshake.');
			this.postMessage({
				type: 'connectionStatus',
				status: 'connecting',
				message: 'Connecting to Nanocoder…',
			});
			return;
		}
		if (this._isResumingSession) {
			this._outputChannel.appendLine(
				'[Extension] Resume already in progress on ready; skipping restart fallback.',
			);
			this.postMessage({type: 'connectionStatus', status: 'connected'});
			return;
		}
		this._isInitializingSession = true;
		try {
			const cwd = resolveExtensionCwd();
			const previousSessionId = this._acpClient.lastActiveSessionId;
			let resumed = false;
			if (previousSessionId) {
				this._acpClient.lastActiveSessionId = undefined;
				this._outputChannel.appendLine(`[Extension] Attempting to resume previous session: ${previousSessionId}`);
				try {
					resumed = await this.resumeSession(previousSessionId, { silent: true });
				} catch (error) {
					this._outputChannel.appendLine(`[Extension] resumeSession threw error: ${error}`);
					resumed = false;
				}
				if (!resumed) {
					this._outputChannel.appendLine(
						`[Extension] Failed to resume previous session ${previousSessionId}; falling back to new session.`,
					);
					this.resetSessionState();
					this.postMessage({type: 'clear'});
					this.postMessage({
						type: 'appendMessage',
						content: 'The Nanocoder agent process was restarted in a fresh session.',
					});
				}
			}

			if (!resumed) {
				const sessionId = await this._acpClient.getOrCreateSession(cwd);
				if (sessionId) {
					this._outputChannel.appendLine(`[Extension] Session initialized automatically: ${sessionId}`);
					this.postMessage({type: 'connectionStatus', status: 'connected'});
					// Broadcast session list to populate History tab
					await this._broadcastSessions();
					this._flushPendingPrompt();
				} else {
					this._outputChannel.appendLine('Failed to initialize session on ready: no session id.');
					this.postMessage({
						type: 'connectionStatus',
						status: 'error',
						message: 'Failed to create ACP session. Check the Nanocoder output channel.',
					});
				}
			} else {
				this.postMessage({type: 'connectionStatus', status: 'connected'});
				// Broadcast session list to populate History tab
				await this._broadcastSessions();
				this._flushPendingPrompt();
			}
		} catch (error) {
			this._outputChannel.appendLine(`Failed to initialize session on ready: ${error}`);
			this.postMessage({
				type: 'connectionStatus',
				status: 'error',
				message: `Failed to initialize session: ${error}`,
			});
		} finally {
			this._isInitializingSession = false;
		}
	}

	public async resumeSession(sessionId: string, options?: { silent?: boolean }): Promise<boolean> {
		if (this._isResumingSession) {
			this._outputChannel.appendLine('[Webview] Resume already in progress, ignoring request.');
			return false;
		}

		this._outputChannel.appendLine(`[Webview] User resumed session: ${sessionId}`);
		this._isResumingSession = true;
		this._targetResumingSessionId = sessionId;
		this._resumedSessionUpdates = [];
		this._resumedArtifactsMeta = undefined;

		this.postMessage({
			type: 'sessionResuming',
			isResuming: true,
			sessionId,
		});

		try {
			// Cancelling only notifies the agent. The old turn keeps streaming
			// and posts its response until its prompt returns, so wait for it
			// before the transcript is swapped.
			const activeTurn = this._activeTurn;
			if (activeTurn) {
				this._discardQueuedPrompts('resume session');
				const ended = await this._waitForCancelledTurn(activeTurn);
				if (!ended) {
					this._outputChannel.appendLine(
						`[Webview] Running turn did not end within ${this._cancelTurnTimeoutMs}ms of cancel; resuming anyway.`,
					);
				}
			}

			const success = await this._acpClient.resumeSession(sessionId, options);
			if (success) {
				this._conversation++;
				this._planReview.reset();
				void this._diffManager.clearPendingChanges();
				if (this._resumedArtifactsMeta !== undefined) {
					this._artifacts.replaceFromMeta(this._resumedArtifactsMeta);
				} else {
					this._artifacts.reset();
				}
				this.postArtifacts();
				this._discardQueuedPrompts('resume session');
				this.postMessage({type: 'clear', isLoading: true});

				for (const update of this._resumedSessionUpdates) {
					this._planReview.observeSessionUpdate(update);
					if (this._artifacts.observeSessionUpdate(update)) {
						this.postArtifacts();
					}
					this.handleDiffs(update);
					this.postMessage({
						type: 'acpUpdate',
						update,
					});
				}
				this.postMessage({type: 'sessionLoaded'});
				return true;
			} else {
				this._outputChannel.appendLine(
					`[Webview] Resume failed for session ${sessionId}; preserving current transcript.`,
				);
				return false;
			}
		} finally {
			this._isResumingSession = false;
			this._targetResumingSessionId = undefined;
			this._resumedSessionUpdates = [];
			this._resumedArtifactsMeta = undefined;
			this.postMessage({
				type: 'sessionResuming',
				isResuming: false,
				sessionId,
			});
			// An editor request made while this ran was held back. When the resume
			// is part of connecting, _initializeSessionIfReady sends it instead.
			if (
				!this._isInitializingSession &&
				this._isWebviewReady &&
				this._acpClient.isHandshakeComplete
			) {
				this._flushPendingPrompt();
			}
		}
	}

	// The webview extracts the text; the host owns the write because a
	// palette-triggered copy has no user gesture for navigator.clipboard.
	private async _copyToClipboard(text: string) {
		try {
			await vscode.env.clipboard.writeText(text);
			this.postMessage({type: 'copyResult', ok: true, chars: text.length});
		} catch (error) {
			this._outputChannel.appendLine(`Failed to write to clipboard: ${error}`);
			this.postMessage({type: 'copyResult', ok: false, error: String(error)});
		}
	}

	private async _broadcastSessions() {
		const sessions = await this._acpClient.listSessions();
		this.postMessage({type: 'updateSessions', sessions});
	}

	private _handleRequestSettings() {
		const cwd = resolveExtensionCwd();
		const settings = this._readWebviewSettings(cwd);
		this.postMessage({type: 'settingsData', settings});
	}

	private _handleTokenUsageVisibility() {
		this.postMessage({
			type: 'tokenUsageVisibility',
			showTokenUsage: this._readShowTokenUsage(),
		});
	}

	private async _handleUpdateSetting(key: string, value: unknown) {
		const cwd = resolveExtensionCwd();
		try {
			const result =
				key === 'showTokenUsage'
					? await this._updateShowTokenUsage(value)
					: this._settingsManager.updateSetting(cwd, key, value);
			this.postMessage({
				type: 'settingsUpdated',
				key,
				success: result.success,
				error: result.error,
			});

			// If successful, send refreshed settings so the UI stays in sync
			if (result.success) {
				const settings = this._readWebviewSettings(cwd);
				this.postMessage({type: 'settingsData', settings});
			} else {
				vscode.window.showErrorMessage(`Failed to save setting '${key}': ${result.error}`);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this._outputChannel.appendLine(`[Settings] Failed to update ${key}: ${message}`);
			this.postMessage({
				type: 'settingsUpdated',
				key,
				success: false,
				error: message,
			});
			vscode.window.showErrorMessage(`Failed to save setting '${key}': ${message}`);
		}
	}

	private async _handleAddProvider(provider: WebviewMessageAddProvider['provider']): Promise<void> {
		try {
			const cwd = resolveExtensionCwd();
			const result = this._settingsManager.addProvider(cwd, provider);

			if (result.success) {
				const settings = this._readWebviewSettings(cwd);
				this.postMessage({type: 'settingsData', settings});
				this.postMessage({type: 'addProviderResult', success: true});
				
				try {
					await vscode.commands.executeCommand('nanocoder.restartAcp');
				} catch (cmdError) {
					this._outputChannel.appendLine(`[Settings] nanocoder.restartAcp command failed: ${cmdError}`);
				}
			} else {
				this.postMessage({type: 'addProviderResult', success: false, error: result.error});
				vscode.window.showErrorMessage(`Failed to add provider '${provider.name}': ${result.error}`);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this._outputChannel.appendLine(`[Settings] Failed to add provider: ${message}`);
			this.postMessage({type: 'addProviderResult', success: false, error: message});
			vscode.window.showErrorMessage(`Failed to add provider: ${message}`);
		}
	}

	private _readWebviewSettings(cwd: string): ExtensionMessageSettingsData['settings'] {
		const providerTemplates: Record<string, {name: string, sdk: string, url: string, requiresKey: boolean, models: string[]}> = {};
		for (const t of PROVIDER_TEMPLATES) {
			const dummyConfig = t.buildConfig({});
			const modelField = t.fields.find((f: TemplateField) => f.name === 'model');
			const requiresKey = t.fields.some((f: TemplateField) => f.name === 'apiKey' && f.required);
			
			providerTemplates[t.id] = {
				name: t.name,
				sdk: dummyConfig.sdkProvider || 'openai-compatible',
				url: dummyConfig.baseUrl || '',
				requiresKey: !!requiresKey,
				models: modelField?.default ? modelField.default.split(',').map((m: string) => m.trim()) : []
			};
		}

		return {
			...this._settingsManager.readSettings(cwd),
			showTokenUsage: this._readShowTokenUsage(),
			providerTemplates
		};
	}

	private _readShowTokenUsage(): boolean {
		return vscode.workspace
			.getConfiguration('nanocoder')
			.get<boolean>('showTokenUsage', false);
	}

	private async _updateShowTokenUsage(value: unknown): Promise<{ success: boolean; error?: string }> {
		if (typeof value !== 'boolean') {
			return {success: false, error: 'showTokenUsage must be a boolean'};
		}
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		const scope = workspaceFolder?.uri;
		const config = vscode.workspace.getConfiguration('nanocoder', scope);
		const inspected = config.inspect<boolean>('showTokenUsage');
		const target =
			inspected?.workspaceFolderValue !== undefined && workspaceFolder
				? vscode.ConfigurationTarget.WorkspaceFolder
				: inspected?.workspaceValue !== undefined
					? vscode.ConfigurationTarget.Workspace
					: vscode.ConfigurationTarget.Global;

		await config.update('showTokenUsage', value, target);
		return {success: true};
	}

	private async _handleOpenConfigFile(file: string) {
		const cwd = resolveExtensionCwd();
		const paths = this._settingsManager.getConfigPaths(cwd);
		const filePath =
			file === 'agents.config.json' ? paths.agentsConfig
			: file === '.mcp.json' ? paths.mcpConfig
			: paths.preferences;

		try {
			if (!fs.existsSync(filePath)) {
				fs.mkdirSync(path.dirname(filePath), {recursive: true});
				// Seed .mcp.json with the wrapper the loader expects, so an empty
				// file is still a usable starting point. Matches the CLI's
				// settings-json-config.tsx.
				const seed = file === '.mcp.json' ? '{\n\t"mcpServers": {}\n}\n' : '{}\n';
				fs.writeFileSync(filePath, seed, 'utf-8');
			}
			const doc = await vscode.workspace.openTextDocument(filePath);
			await vscode.window.showTextDocument(doc);
		} catch {
			vscode.window.showErrorMessage(
				`Could not open ${file} at ${filePath}. Ensure the file exists.`,
			);
		}
	}

	/**
	 * Exclude glob for `@` search.
	 *
	 * VS Code *replaces* its default excludes when `findFiles` is given an
	 * explicit exclude rather than merging with them, so passing only the list
	 * below would put `.env`, secrets and anything else the user hid via
	 * `files.exclude` into the dropdown. Both settings are folded in by hand.
	 * `search.exclude` is included too: it never applies to `findFiles`, but a
	 * file picker honouring it is what users expect.
	 */
	private _mentionExcludeGlob(scope?: vscode.Uri): string {
		const globs = new Set(MENTION_ALWAYS_EXCLUDE);

		for (const section of ['files.exclude', 'search.exclude']) {
			// Scoped to the folder being searched: both settings are
			// folder-overridable, and reading them unscoped would miss that.
			const patterns = vscode.workspace
				.getConfiguration(undefined, scope)
				.get<Record<string, boolean>>(section);
			if (!patterns) {
				continue;
			}
			for (const [glob, enabled] of Object.entries(patterns)) {
				// A `when` clause resolves to a non-boolean; those are sibling
				// conditions we cannot evaluate here, so we leave them alone.
				if (enabled === true) {
					globs.add(glob);
				}
			}
		}

		// A single-element brace list is invalid in some glob parsers, and the set
		// can never be empty here, but the guard keeps that assumption local.
		const list = [...globs];
		return list.length === 1 ? list[0] : `{${list.join(',')}}`;
	}

	/**
	 * Bind the workspace-search primitives that `searchMentions` needs. Kept
	 * separate from the search itself so the ranking and matching logic stays
	 * unit-testable without an extension host.
	 */
	private _mentionSearchDeps(): MentionSearchDeps {
		const projectCwd = resolveProjectCwd();
		const workspaceRoot = projectCwd ?? resolveExtensionCwd();
		const searchRoot = vscode.Uri.file(workspaceRoot);
		const exclude = this._mentionExcludeGlob(searchRoot);

		return {
			workspaceRoot,
			openEditors: () => {
				const paths: string[] = [];
				for (const group of vscode.window.tabGroups.all) {
					for (const tab of group.tabs) {
						const input = tab.input;
						if (input instanceof vscode.TabInputText && input.uri.scheme === 'file') {
							paths.push(input.uri.fsPath);
						}
					}
				}
				return paths;
			},
			findFiles: async (glob, limit) => {
				// No folder open and no `nanocoder.cwd`: there is nothing to search,
				// and the home-directory fallback must not be crawled.
				if (!projectCwd) {
					return [];
				}
				const uris = await vscode.workspace.findFiles(
					new vscode.RelativePattern(searchRoot, glob),
					exclude,
					limit,
				);
				return uris.map(uri => uri.fsPath);
			},
		};
	}

	private async _handleMentionCompletions(query: string, requestId: number) {
		let items: MentionItem[] = [];
		try {
			items = await searchMentions(query, this._mentionSearchDeps());
		} catch (error) {
			this._outputChannel.appendLine(`[Mention] Search failed for "${query}": ${error}`);
		}
		// Answer even on failure, so the webview clears its in-flight state and
		// the dropdown closes instead of hanging on a stale result set.
		this.postMessage({ type: 'mentionCompletions', requestId, items });
	}

	/**
	 * Expand @[file] and @[folder] references injected by the webview into
	 * file/directory contents. This resolves attached context inline so the LLM
	 * receives the content directly in the prompt, removing the need for a
	 * read_file / list_directory tool call. Without this, providers like Atlas
	 * Cloud that return HTTP 400 on tool-result messages would break every
	 * time the user attached a file or folder.
	 */
	private _expandContextAttachments(text: string): string {
		return text.replace(
			/@\[(file|folder)\] ([^\n]+)/g,
			(_match, kind: string, rawPath: string) => {
				const filePath = rawPath.trim();
				try {
					if (kind === 'folder') {
						// Emit a compact directory listing (names only, one per line)
						const listing = readCappedDirectory(filePath);
						return `<context path="${filePath}" type="directory">\n${listing}\n</context>`;
					} else {
						// Capped rather than a bare readFileSync: `@` makes attaching
						// a lockfile or a minified bundle one keystroke, and an
						// uncapped read would silently eat the whole context window.
						const content = readAttachedFile(filePath, attached =>
							findOpenDocumentText(attached, vscode.workspace.textDocuments),
						);
						if (content === null) {
							this._outputChannel.appendLine(`[Context] Skipped unreadable or binary file ${filePath}`);
							return `<!-- skipped ${filePath}: unreadable or binary -->`;
						}
						return `<context path="${filePath}">\n${content}\n</context>`;
					}
				} catch (err) {
					// If we can't read the path, leave it as a plain mention so the
					// LLM still knows what the user was referring to.
					this._outputChannel.appendLine(`[Context] Could not read ${filePath}: ${err}`);
					return `<!-- could not read ${filePath}: ${err} -->`;
				}
			},
		);
	}

	/** Only claim a switch the agent confirmed; otherwise say why it failed. */
	private async _switchProvider(provider: string): Promise<void> {
		const result = await this._acpClient.setSessionProvider(provider);
		if (result.ok) {
			vscode.window.showInformationMessage(`Nanocoder: Provider switched to ${provider}`);
		} else {
			vscode.window.showErrorMessage(
				`Nanocoder: Could not switch provider to ${provider}: ${result.error}`,
			);
		}
	}

	private async _switchModel(model: string): Promise<void> {
		const result = await this._acpClient.setSessionModel(model);
		if (!result.ok) {
			vscode.window.showErrorMessage(
				`Nanocoder: Could not switch model to ${model}: ${result.error}`,
			);
		} else if (result.persistError) {
			vscode.window.showWarningMessage(
				`Nanocoder: Model switched to ${model} for this session, but it could not be saved as your default: ${result.persistError}`,
			);
		} else {
			vscode.window.showInformationMessage(`Nanocoder: Model switched to ${model}`);
		}
	}

	private _handleSubmit(id: string | undefined, text: string, images?: { data: string, mimeType: string }[]) {
		const entry: QueuedPrompt = {
			id: id || `msg-fallback-${Date.now()}`,
			text,
			images,
		};

		// A prompt sent while the switch waits for the old turn would run in
		// the session being left.
		if (this._isResumingSession) {
			vscode.window.showWarningMessage('Nanocoder: Please wait for the session to finish loading before sending a message.');
			this.postMessage({type: 'acpUpdate', update: {sessionUpdate: 'prompt_response', outcome: 'failed'}});
			return;
		}

		// Only block when idle: a follow-up typed behind an approval card
		// belongs in the queue and runs after that turn ends. Blocking it
		// here would bounce the text back into the composer.
		if (!this._queue.turnActive && this._acpClient.hasPendingPermissions()) {
			vscode.window.showWarningMessage('Nanocoder: Please approve or deny the pending tool before sending a new message.');
			this.postMessage({type: 'acpUpdate', update: {sessionUpdate: 'prompt_response', outcome: 'failed'}});
			return;
		}

		const status = this._queue.submit(entry);
		if (status === 'queued') {
			this._outputChannel.appendLine(`[Queue] Queued prompt ${entry.id}`);
			this.postMessage({type: 'promptQueued', id: entry.id});
			return;
		}

		this._trackTurn(this._runTurn(entry));
	}

	/** Cancel `turn` and wait for it to end. Resolves false on timeout. */
	private async _waitForCancelledTurn(turn: Promise<void>): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<false>(resolve => {
			timer = setTimeout(() => resolve(false), this._cancelTurnTimeoutMs);
		});
		const ended = (async () => {
			await this._acpClient.cancel();
			await turn;
			return true as const;
		})();
		// A rejection after the timeout won has no one awaiting it.
		ended.catch(() => {});
		try {
			return await Promise.race([ended, timedOut]);
		} finally {
			clearTimeout(timer);
		}
	}

	private _trackTurn(turn: Promise<void>) {
		this._activeTurn = turn;
		void turn.finally(() => {
			if (this._activeTurn === turn) {
				this._activeTurn = null;
			}
		});
	}

	private async _runTurn(entry: QueuedPrompt) {
		let conversation = this._conversation;
		try {
			this.postMessage({type: 'promptStarted', id: entry.id});

			// A second turn would overwrite acpClient.activePrompt mid-flight,
			// making cancel() target the new attempt instead of the one running.
			if (this._acpClient.hasActivePrompt()) {
				vscode.window.showWarningMessage('Nanocoder: a turn is already in progress. Wait for it to finish or cancel it before sending a new message.');
				this.postMessage({type: 'acpUpdate', update: {sessionUpdate: 'prompt_response'}});
				return;
			}

			// /clear resets the server-side conversation; wipe the visible
			// transcript too so the UI matches (the server's confirmation
			// message then streams into the fresh view). Drop any follow-ups
			// that were queued against the conversation being erased — they
			// must not run after the reset. Do this when /clear *runs*, not
			// when it was typed.
			if (entry.text.trim() === '/clear') {
				this._planReview.reset();
				this._dropWaitingPrompts('/clear');
				this.postMessage({type: 'clear'});
			}

			// Expand any @[file] / @[folder] attachments into their contents
			// before handing the prompt to the ACP client. This prevents
			// providers that reject tool-result messages (e.g. Atlas Cloud)
			// from returning 400 errors on every file-attached message.
			const expandedText = this._expandContextAttachments(entry.text);

			// Make sure we have a session
			const cwd = resolveExtensionCwd();

			const sessionId = await this._acpClient.getOrCreateSession(cwd);
			if (!sessionId) {
				vscode.window.showErrorMessage('Nanocoder: Failed to create ACP session.');
				this.postPromptResponse(undefined, 'failed');
				return;
			}

			// Let the webview know we started thinking
			this.postMessage({
				type: 'acpUpdate',
				update: {
					type: 'agent_thought_chunk',
					content: '' // Webview can use this as a trigger to show a loading state if desired
				}
			});

			conversation = this._conversation;
			const response = await this._acpClient.prompt(expandedText, entry.images);
			// The user has moved to another conversation: this turn's plan and
			// footer have no place there.
			if (conversation !== this._conversation) return;
			// A cancelled turn never produced a plan for review.
			const review =
				response?.stopReason === 'cancelled'
					? undefined
					: this._planReview.completeTurn(this._acpClient.currentMode);
			if (review) {
				this.postMessage({
					type: 'planReviewRequested',
					artifactPath: review.artifactPath
				});
			}
			this.postPromptResponse(response);
		} catch (error) {
			this._outputChannel.appendLine(`Prompt execution error: ${error}`);
			if (conversation !== this._conversation) return;
			vscode.window.showErrorMessage(`Nanocoder Prompt error: ${error}`);
			// Always reset the button even on error (drain may immediately
			// start the next queued prompt).
			this.postPromptResponse(undefined, 'failed');
		} finally {
			this._drain();
		}
	}

	private _drain() {
		const next = this._queue.completeAndDequeue();
		if (next) {
			this._outputChannel.appendLine(`[Queue] Starting queued prompt ${next.id}`);
			this._trackTurn(this._runTurn(next));
		}
	}

	private _removeQueuedPrompt(id: string) {
		if (this._queue.remove(id)) {
			this.postMessage({type: 'promptQueueCleared', ids: [id]});
		}
	}

	/** Drop waiting follow-ups without releasing the in-flight turn mutex. */
	private _dropWaitingPrompts(reason: string) {
		const ids = [...this._queue.ids];
		for (const id of ids) {
			this._queue.remove(id);
		}
		if (ids.length > 0) {
			this.postMessage({type: 'promptQueueCleared', ids});
		}
		this._outputChannel.appendLine(`[Queue] Dropped ${ids.length} waiting prompt(s) (${reason}).`);
	}

	/** Stop / Escape / New Chat: drop waiting prompts. Mutex stays held. */
	private _discardQueuedPrompts(reason: string): string[] {
		const ids = this._queue.clear();
		if (ids.length > 0) {
			this.postMessage({type: 'promptQueueCleared', ids});
		}
		this._outputChannel.appendLine(`[Queue] Discarded ${ids.length} queued prompt(s) (${reason}).`);
		return ids;
	}

	private async _approvePlan(): Promise<void> {
		const conversation = this._conversation;
		try {
			let response: import('@agentclientprotocol/sdk').PromptResponse | undefined;
			await this._planReview.approve({
				readFile: async artifactPath => fs.promises.readFile(artifactPath, 'utf8'),
				setMode: async mode => {
					// Not saved to nanocoder.mode: the user approved a plan, they
					// did not choose a mode for new sessions.
					await this._acpClient.setSessionMode(mode, false);
					if (this._acpClient.currentMode !== mode) {
						throw new Error('Unable to exit Plan Mode');
					}
				},
				prompt: async message => {
					response = await this._acpClient.prompt(message);
					if (!response) {
						throw new Error('Failed to execute the approved plan');
					}
				},
			});
			if (conversation !== this._conversation) return;
			this.postPromptResponse(response);
		} catch (error) {
			if (conversation !== this._conversation) return;
			const message = error instanceof Error ? error.message : String(error);
			this._outputChannel.appendLine(`Plan approval failed: ${message}`);
			const review = this._planReview.pendingReview;
			if (review) {
				this.postMessage({
					type: 'planReviewRequested',
					artifactPath: review.artifactPath
				});
			}
			this.postMessage({type: 'planReviewError', message});
			this.postPromptResponse(undefined, 'failed');
			vscode.window.showErrorMessage(`Nanocoder: Unable to approve plan: ${message}`);
		}
	}

	private _getHtmlForWebview(webview: vscode.Webview) {
		const htmlPath = path.join(this._extensionUri.fsPath, 'media', 'chat-panel.html');
		let html = fs.readFileSync(htmlPath, 'utf8');

		const extVersion = vscode.extensions.getExtension('nanocollective.nanocoder')?.packageJSON.version || Date.now().toString();
		// Bust the webview cache per asset rather than per extension version, so
		// editing a media file in the dev host shows up on reload. Never let a
		// missing asset take the whole panel down with it: chat-panel.css is a
		// build output, and before this existed an unbuilt one merely rendered
		// the panel unstyled instead of throwing out of getHtml.
		const assetVersion = (fileName: string) => {
			try {
				// fileName is never user input — every call site passes a media/
				// filename literal. Basename keeps the join inside media/.
				const safeName = path.basename(fileName);
				const assetPath = path.join(this._extensionUri.fsPath, 'media', safeName); // nosemgrep
				return `${extVersion}-${fs.statSync(assetPath).mtimeMs}`;
			} catch {
				return extVersion;
			}
		};
		const scriptUri = webview
			.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'chat-panel.js'))
			.with({query: `v=${assetVersion('chat-panel.js')}`});
		const styleUri = webview
			.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'chat-panel.css'))
			.with({query: `v=${assetVersion('chat-panel.css')}`});
		const markedUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'marked.min.js'));
		const highlightUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'highlight.min.js'));
		const markdownHighlightUri = webview
			.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'markdown-highlight.js'))
			.with({query: `v=${assetVersion('markdown-highlight.js')}`});
		const mentionUtilsUri = webview
			.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'mention-utils.js'))
			.with({query: `v=${assetVersion('mention-utils.js')}`});
		const uriUtilsUri = webview
			.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'uri-utils.js'))
			.with({query: `v=${assetVersion('uri-utils.js')}`});
		const slashCommandUtilsUri = webview
			.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'slash-command-utils.js'))
			.with({query: `v=${assetVersion('slash-command-utils.js')}`});
		const nonce = getNonce();

		html = html.replace(/\{\{cspSource\}\}/g, webview.cspSource);
		html = html.replace(/\{\{nonce\}\}/g, nonce);
		html = html.replace(/\{\{styleUri\}\}/g, styleUri.toString());
		html = html.replace(/\{\{scriptUri\}\}/g, scriptUri.toString());
		html = html.replace(/\{\{markedUri\}\}/g, markedUri.toString());
		html = html.replace(/\{\{highlightUri\}\}/g, highlightUri.toString());
		html = html.replace(/\{\{markdownHighlightUri\}\}/g, markdownHighlightUri.toString());
		html = html.replace(/\{\{mentionUtilsUri\}\}/g, mentionUtilsUri.toString());
		html = html.replace(/\{\{uriUtilsUri\}\}/g, uriUtilsUri.toString());
		html = html.replace(/\{\{slashCommandUtilsUri\}\}/g, slashCommandUtilsUri.toString());

		return html;
	}
}

/**
 * The CSP script nonce. It is the only thing that stops injected markup from
 * running script in the webview, so it must be unguessable: Math.random is
 * not a CSPRNG.
 */
export function getNonce(): string {
	return randomBytes(16).toString('hex');
}
