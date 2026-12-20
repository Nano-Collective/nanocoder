import {useCallback, useEffect, useRef, useState} from 'react';
import {pairUnansweredToolCalls} from '@/ai-sdk-client/converters/message-converter';
import {isApprovedPlanMessage} from '@/artifacts/approved-plan';
import {isInternalWalkthroughMessage} from '@/artifacts/walkthrough-lifecycle';
import {getAppConfig} from '@/config/index';
import {BASH_OUTPUT_PREFIX} from '@/constants';
import {isCompactionSummary} from '@/conversation/compaction/llm-summariser';
import {
	formatCorruptSessionMessage,
	type Session,
	SessionSaveConflictError,
	sessionManager,
} from '@/session/session-manager';
import {deriveTitleFromFirstMessage} from '@/session/title-generator';
import type {Message} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {notifyWarning} from '@/utils/message-queue-core';
import {getShutdownManager} from '@/utils/shutdown';

interface UseSessionAutosaveProps {
	messages: Message[];
	currentProvider: string;
	currentModel: string;
	currentSessionId: string | null;
	setCurrentSessionId: (id: string | null) => void;
	isTrusted?: boolean;
}

const SHUTDOWN_HANDLER_NAME = 'session-autosave-flush';

export function shouldResetSessionId(
	previousMessageCount: number,
	currentMessageCount: number,
): boolean {
	return previousMessageCount > 0 && currentMessageCount === 0;
}

/**
 * The plain title for a CLI-autosaved session. Scans forward: the FIRST real
 * user turn names the session, because deriving from the latest one made the
 * title a rolling mirror of whatever was typed most recently. Approved-plan
 * injections and internal walkthrough protocol messages are plumbing, not
 * requests, so they never name a session. Truncation and the active-file
 * prefix strip are delegated to the same helper the ACP save path uses -
 * both write to this store, so both must agree on the title.
 */
/**
 * `!bash` output arrives as a plain `role: 'user'` turn with no displayOnly
 * flag, so a forward scan would name the whole session after it and, unlike
 * the old backward scan, never recover once a real request arrives.
 */
function isBashOutputMessage(message: Message): boolean {
	return (
		typeof message.content === 'string' &&
		message.content.startsWith(BASH_OUTPUT_PREFIX)
	);
}

export function deriveSessionTitle(messages: Message[]): string {
	for (const message of messages) {
		if (
			message?.role !== 'user' ||
			isApprovedPlanMessage(message) ||
			isInternalWalkthroughMessage(message) ||
			isBashOutputMessage(message) ||
			isCompactionSummary(message)
		) {
			continue;
		}

		const title = deriveTitleFromFirstMessage(message.content);
		if (title) return title;
	}

	return `Session ${new Date().toLocaleDateString()}`;
}

/**
 * Hook to handle automatic session saving.
 * Updates the current session when currentSessionId is set; otherwise creates a new session.
 * Clears currentSessionId when a non-empty conversation is cleared.
 *
 * Race safety: saves are serialised through a single chained promise stored in
 * saveChainRef. A new save does not start until the previous one resolves.
 * Critically, runSave reads currentSessionIdRef.current AFTER the
 * initPromiseRef await so it sees the value set by any prior save in the same
 * chain - not the stale captured value from effect-fire time. This guarantees
 * at most one createSession() call per conversation even when the effect fires
 * several times before React flushes any setCurrentSessionId update.
 *
 * Persistence integrity: the full message array is always written to disk.
 * maxMessages bounds only what is sent to the model (enforced in the
 * conversation loop before the LLM call), not what is stored in the
 * session file.
 *
 * Flush-on-exit: the debounced save (default 30s) means a quit right after
 * the last message could lose the tail. A shutdown handler (registered once
 * below, priority -10 so it runs before cli.tsx's terminal-teardown handler)
 * chains one final save with the live messages/provider/model onto the same
 * saveChainRef the debounced path uses, so it can never race a pending save.
 */
export function useSessionAutosave({
	messages,
	currentProvider,
	currentModel,
	currentSessionId,
	setCurrentSessionId,
	isTrusted = true,
}: UseSessionAutosaveProps) {
	const [isSaving, setIsSaving] = useState<boolean>(false);
	const initPromiseRef = useRef<Promise<boolean> | null>(null);
	const timeoutRef = useRef<NodeJS.Timeout | null>(null);
	const hideTimerRef = useRef<NodeJS.Timeout | null>(null);
	const lastSaveRef = useRef<number>(0);
	// A transient read failure can repeat on every autosave tick. Warn once per
	// session so the user knows saves are paused without flooding the chat.
	const warnedUnreadableRef = useRef<Set<string>>(new Set());
	// A concurrent writer can make every later save conflict. Warn once per
	// session instead of repeating the same remediation on each debounce.
	const warnedConflictRef = useRef<Set<string>>(new Set());

	// Serialises saves: each new save is chained onto the tail of this promise.
	const saveChainRef = useRef<Promise<void>>(Promise.resolve());

	// Live mirror of currentSessionId. runSave reads this ref after the
	// initPromiseRef await (i.e. at execution time, not effect-fire time) so
	// it sees the ID written by any prior save in the same chain.
	const currentSessionIdRef = useRef<string | null>(currentSessionId);

	// A /rename waiting to be written. It goes through runSave on the save
	// chain, so a rename and an autosave can never overwrite each other.
	const pendingTitleRef = useRef<string | null>(null);

	// The session whose file this hook has already read in full or written
	// itself. Its later saves take the metadata from the index instead of
	// parsing the whole file again. The first save after start or resume still
	// does the full read, which is what catches a corrupt file and backs it up.
	const verifiedSessionIdRef = useRef<string | null>(null);

	useEffect(() => {
		// runSave updates the ref before setting a session it created, so a
		// mismatch here means /resume or /clear switched sessions. A rename
		// meant for the old conversation must not land on the new one.
		if (currentSessionIdRef.current !== currentSessionId) {
			pendingTitleRef.current = null;
			verifiedSessionIdRef.current = null;
		}
		currentSessionIdRef.current = currentSessionId;
	}, [currentSessionId]);

	// Live mirrors of messages/provider/model for flush(), which runs at exit
	// time (not from the messages-changed effect below) and needs whatever was
	// most recently rendered, not a value captured at some earlier effect fire.
	const messagesRef = useRef<Message[]>(messages);
	const providerRef = useRef<string>(currentProvider);
	const modelRef = useRef<string>(currentModel);
	useEffect(() => {
		messagesRef.current = messages;
	}, [messages]);
	useEffect(() => {
		providerRef.current = currentProvider;
	}, [currentProvider]);
	useEffect(() => {
		modelRef.current = currentModel;
	}, [currentModel]);

	// Clear the current session only on a non-empty -> empty transition. A
	// slash-only session can have artifacts before it has chat messages, and its
	// preallocated ID must survive subsequent slash commands.
	const previousMessageCountRef = useRef(messages.length);
	useEffect(() => {
		const previousMessageCount = previousMessageCountRef.current;
		previousMessageCountRef.current = messages.length;
		if (
			shouldResetSessionId(previousMessageCount, messages.length) &&
			currentSessionId !== null
		) {
			setCurrentSessionId(null);
		}
	}, [messages.length, currentSessionId, setCurrentSessionId]);

	// Initialize session manager only when the directory is trusted and autosave
	// is enabled (avoids creating sessions dir/index and running retention
	// before the trust prompt is answered or when user has autosave off).
	// /resume initializes the manager when the user explicitly runs it.
	useEffect(() => {
		if (!isTrusted) {
			return;
		}
		const config = getAppConfig();
		const autoSave = config.sessions?.autoSave ?? true;
		if (!autoSave) {
			return;
		}

		if (!initPromiseRef.current) {
			initPromiseRef.current = sessionManager
				.initialize()
				.then(() => true)
				.catch(error => {
					notifyWarning(
						`Session autosave disabled: failed to initialize session storage. ${formatError(error)}`,
					);
					return false;
				});
		}

		return () => {
			if (timeoutRef.current) {
				clearTimeout(timeoutRef.current);
			}
			if (hideTimerRef.current) {
				clearTimeout(hideTimerRef.current);
			}
		};
	}, [isTrusted]);

	// Core save routine, shared by the debounced auto-save effect and flush().
	const runSave = useCallback(
		async (
			capturedMessages: Message[],
			capturedProvider: string,
			capturedModel: string,
		) => {
			let startTime: number | null = null;
			try {
				// Wait for initialization to complete before saving
				const initialized = await initPromiseRef.current;
				// Returning here also keeps a pending /rename: with no messages
				// there is nothing to save yet, and the first real save applies it.
				if (!initialized || capturedMessages.length === 0) return;

				// The walkthrough nudge is a transient in-loop protocol message. It
				// has already done its job by the time we persist, so keep it out of
				// the session file: a resumed session must not replay it to the user
				// or re-send it to the model.
				const persistedMessages = pairUnansweredToolCalls(
					capturedMessages.filter(
						message => !isInternalWalkthroughMessage(message),
					),
				);
				if (persistedMessages.length === 0) return;

				// Cancel any pending delayed-hide from an earlier save before showing
				// the indicator for this save.
				if (hideTimerRef.current) {
					clearTimeout(hideTimerRef.current);
					hideTimerRef.current = null;
				}
				startTime = Date.now();
				setIsSaving(true);

				// Read the live session ID AFTER the await above. Any prior save
				// in this chain has already called setCurrentSessionId (and updated
				// currentSessionIdRef.current) by this point, so we correctly take
				// the update path instead of calling createSession() again.
				const liveSessionId = currentSessionIdRef.current;

				// Derive from the FIRST user message, through the same helper the
				// ACP path uses. Deriving it from the latest one made the title a
				// rolling mirror of whatever was typed most recently.
				// The full message array is always written - maxMessages bounds only
				// what is sent to the model (sliced in the conversation loop).
				const pendingTitle = pendingTitleRef.current;
				const title = pendingTitle ?? deriveSessionTitle(persistedMessages);
				const titleManuallySet = pendingTitle !== null ? true : undefined;

				if (liveSessionId) {
					let session: Session | null = null;
					if (verifiedSessionIdRef.current === liveSessionId) {
						// The index entry holds every field but the messages, and the
						// messages come from memory, so there is no need to read and
						// parse the session file, which can be tens of megabytes.
						const metadata =
							await sessionManager.getSessionMetadata(liveSessionId);
						if (metadata) session = {...metadata, messages: []};
					}
					// First save after start or resume, or no index entry: read the
					// whole file so a corrupt one is found and backed up below.
					const read = session
						? null
						: await sessionManager.readSessionResult(liveSessionId);
					if (read?.ok) session = read.session;

					if (session) {
						// Write the full history — no truncation.
						session.messages = persistedMessages;
						session.messageCount = persistedMessages.length;
						// A manually-renamed title, or one the ACP agent generated,
						// sticks - don't let the auto-derived title clobber either.
						// Both flags are written to the same store this hook saves to.
						if (pendingTitle !== null) {
							session.title = pendingTitle;
							session.titleManuallySet = true;
						} else if (
							!session.titleManuallySet &&
							!session.titleGenerated &&
							// Compaction removed the message the title came from.
							!(session.title && persistedMessages.some(isCompactionSummary))
						) {
							session.title = title;
						}
						session.provider = capturedProvider;
						session.model = capturedModel;
						// The TUI has this session open now, so `run --continue`
						// must stop treating it as a run session it may take.
						session.source = undefined;
						// Every autosave is real activity — bump it so "last used"
						// reflects actual use, not just create/resume time.
						session.lastAccessedAt = new Date().toISOString();
						await sessionManager.saveSession(session);
						verifiedSessionIdRef.current = liveSessionId;
					} else {
						// Only a failed full read reaches here.
						const failure = read && !read.ok ? read : null;
						if (failure?.reason === 'unreadable') {
							// The bytes may be perfectly valid — a permission error,
							// EMFILE or a Windows sharing violation just kept us from
							// reading them. Never move a healthy file aside or replace
							// it on a transient failure: skip this tick instead.
							if (!warnedUnreadableRef.current.has(liveSessionId)) {
								warnedUnreadableRef.current.add(liveSessionId);
								notifyWarning(
									`${formatCorruptSessionMessage(failure.filePath)} Autosave skipped because the file could not be read right now; no changes were made.`,
								);
							}
							return;
						}
						if (failure?.reason === 'corrupt') {
							const backupPath =
								await sessionManager.quarantineCorruptSession(liveSessionId);
							if (!backupPath) {
								notifyWarning(
									`${formatCorruptSessionMessage(failure.filePath)} Autosave skipped because the file could not be backed up.`,
								);
								return;
							}
							notifyWarning(
								`${formatCorruptSessionMessage(failure.filePath)} It was moved to ${backupPath} before the session was recreated.`,
							);
						}
						// The stored session was deleted externally (or corrupt and
						// now safely backed up); create a fresh one.
						const newSession = await sessionManager.createSession({
							id: liveSessionId,
							title,
							titleManuallySet,
							messageCount: persistedMessages.length,
							provider: capturedProvider,
							model: capturedModel,
							workingDirectory: process.cwd(),
							messages: persistedMessages,
						});
						// Update the ref immediately so any subsequent save in this
						// chain takes the update path, not another createSession().
						currentSessionIdRef.current = newSession.id;
						verifiedSessionIdRef.current = newSession.id;
						setCurrentSessionId(newSession.id);
						try {
							const {recordSessionCreated} = await import('@/stats/record');
							recordSessionCreated();
						} catch {
							// Stats must never block autosave.
						}
					}
				} else {
					// No session yet for this conversation — create one.
					// Because runSave() runs serially inside saveChainRef and reads
					// the live ref, at most one createSession() call executes per
					// conversation even if it's invoked several times in a row.
					const newSession = await sessionManager.createSession({
						title,
						titleManuallySet,
						messageCount: persistedMessages.length,
						provider: capturedProvider,
						model: capturedModel,
						workingDirectory: process.cwd(),
						messages: persistedMessages,
					});
					// Update the ref immediately so any subsequent save in this
					// chain takes the update path, not another createSession().
					currentSessionIdRef.current = newSession.id;
					verifiedSessionIdRef.current = newSession.id;
					setCurrentSessionId(newSession.id);
					try {
						const {recordSessionCreated} = await import('@/stats/record');
						recordSessionCreated();
					} catch {
						// Stats must never block autosave.
					}
				}

				// A newer /rename that arrived mid-save stays pending.
				if (pendingTitleRef.current === pendingTitle) {
					pendingTitleRef.current = null;
				}
				lastSaveRef.current = Date.now();
			} catch (error) {
				if (error instanceof SessionSaveConflictError) {
					if (!warnedConflictRef.current.has(error.sessionId)) {
						warnedConflictRef.current.add(error.sessionId);
						notifyWarning(
							'This session was updated by another Nanocoder process. Autosave is skipping writes to avoid overwriting those messages. Export this conversation with /export, then resume the newer session with /resume.',
						);
					}
					return;
				}
				console.warn('Failed to auto-save session:', error);
			} finally {
				if (startTime !== null) {
					const elapsed = Date.now() - startTime;
					const minDuration = 500;
					const remaining = Math.max(0, minDuration - elapsed);
					hideTimerRef.current = setTimeout(() => {
						setIsSaving(false);
						hideTimerRef.current = null;
					}, remaining);
				}
			}
		},
		[setCurrentSessionId],
	);

	// Auto-save when messages change (debounced by saveInterval)
	useEffect(() => {
		const config = getAppConfig();
		const sessionConfig = config.sessions;
		const autoSave = sessionConfig?.autoSave ?? true;
		const saveInterval = sessionConfig?.saveInterval ?? 30000;

		if (!autoSave || !initPromiseRef.current || messages.length === 0) {
			return;
		}

		if (timeoutRef.current) {
			clearTimeout(timeoutRef.current);
		}

		const now = Date.now();
		const timeSinceLastSave = now - lastSaveRef.current;

		// Capture message content at effect-fire time. Provider/model are also
		// captured here since they describe this particular save slot.
		// Note: we do NOT capture currentSessionId here - runSave reads the live
		// ref at execution time so it sees any ID set by a prior save in the chain.
		const capturedMessages = messages;
		const capturedProvider = currentProvider;
		const capturedModel = currentModel;

		const schedule = () => {
			// Chain onto the tail of any in-flight save so saves are never
			// concurrent. Errors inside runSave() are swallowed there; the chain
			// itself must not reject so future saves are not blocked.
			const doSave = () =>
				runSave(capturedMessages, capturedProvider, capturedModel);
			saveChainRef.current = saveChainRef.current.then(doSave, doSave);
		};

		if (timeSinceLastSave >= saveInterval) {
			schedule();
		} else {
			const delay = saveInterval - timeSinceLastSave;
			timeoutRef.current = setTimeout(schedule, delay);
		}
	}, [messages, currentProvider, currentModel, runSave]);

	// Final synchronous-ish flush on exit: cancels any pending debounced timer
	// and chains one last save with the live (ref) messages onto the same
	// saveChainRef the debounced path uses, so it can't race a save already
	// in flight. No-ops if autosave was never initialized (disabled) or there
	// are no messages to persist.
	const flush = useCallback(async () => {
		if (!initPromiseRef.current) return;
		if (timeoutRef.current) {
			clearTimeout(timeoutRef.current);
			timeoutRef.current = null;
		}
		const capturedMessages = messagesRef.current;
		const capturedProvider = providerRef.current;
		const capturedModel = modelRef.current;
		const finalSave = () =>
			runSave(capturedMessages, capturedProvider, capturedModel);
		saveChainRef.current = saveChainRef.current.then(finalSave, finalSave);
		await saveChainRef.current;
	}, [runSave]);

	// Register the flush as a shutdown handler once. Priority -10 runs it
	// before cli.tsx's 'tui-exit-render' handler (priority 0), so the save
	// completes while the process is still fully alive.
	useEffect(() => {
		const manager = getShutdownManager();
		manager.register({
			name: SHUTDOWN_HANDLER_NAME,
			priority: -10,
			handler: flush,
		});
		return () => manager.unregister(SHUTDOWN_HANDLER_NAME);
	}, [flush]);

	// Stop pending autosave work. Deleting the live session must first cancel
	// its debounced save and wait for any save already running: otherwise the
	// save can unlink-find no file and recreate the session under the same id,
	// or fire after the transcript clears and save it under a new id.
	const cancelPending = useCallback(async () => {
		if (timeoutRef.current) {
			clearTimeout(timeoutRef.current);
			timeoutRef.current = null;
		}
		await saveChainRef.current;
	}, []);

	// Persist a /rename now. With no messages yet it stays pending and
	// names the session when the first save creates it.
	const renameSession = useCallback(
		(name: string) => {
			pendingTitleRef.current = name;
			const save = () =>
				runSave(messagesRef.current, providerRef.current, modelRef.current);
			saveChainRef.current = saveChainRef.current.then(save, save);
		},
		[runSave],
	);

	return {isSaving, renameSession, cancelPending, flush};
}
