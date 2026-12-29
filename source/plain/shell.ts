import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {
	type ArtifactManager,
	artifactManager,
} from '@/artifacts/artifact-manager';
import {getAppConfig, loadAdditionalDirectoriesConfig} from '@/config/index';
import {
	loadPreferences,
	resolveProjectContextPreferences,
	savePreferences,
} from '@/config/preferences';
import {
	ensureDirectoryTrust,
	untrustedDirectoryMessage,
} from '@/config/trust/directory-trust';
import {resolveTune} from '@/config/tune';
import {
	TOOL_APPROVAL_REQUIRED_KIND,
	TOOL_APPROVAL_REQUIRED_PREFIX,
} from '@/constants';
import {applyTuneCompaction} from '@/conversation/compaction/auto-compact';
import {
	modeTurnContext,
	setLastBuiltPrompt,
} from '@/conversation/prompt-builder';
import {settleUnansweredToolCalls} from '@/conversation/settle-tool-calls';
import {buildProjectContextSection} from '@/memory/project-context';
import {SemanticMemoryManager} from '@/memory/semantic-memory-manager';
import {
	type PlainConversationOutcome,
	runPlainConversation,
} from '@/plain/conversation';
import {initializePlain} from '@/plain/initialize';
import {
	composePlainSystemPrompt,
	isToolCallingDisabled,
	summarizeFileMutations,
} from '@/plain/runtime-helpers';
import {schemaInstruction} from '@/plain/structured-output';
import {
	color,
	writeBoot,
	writeError,
	writeLine,
	writeStatus,
	writeWarning,
} from '@/plain/writer';
import {appendActivePlanContext, planTurnContext} from '@/plans/context';
import {loadPlugins} from '@/plugins/host';
import {
	beginSessionStartHooks,
	runLifecycleHooks,
	SESSION_END_HOOK_HANDLER,
	takePendingHookContext,
} from '@/services/lifecycle-hooks';
import {
	addWorkingDirectory,
	formatWorkingDirectoriesContext,
	getCliDirectories,
} from '@/services/working-directories';
import {resolveSession} from '@/session/resolve-session';
import {
	type Session,
	SessionManager,
	SessionSaveConflictError,
	sessionManager,
} from '@/session/session-manager';
import {forkTitle, startsWithMessages} from '@/session/session-merge';
import {deriveTitleFromFirstMessage} from '@/session/title-generator';
import type {JsonSchemaDocument} from '@/tools/runtime/schema-validate';
import {isFileMutationTool} from '@/tools/runtime/tool-approval';
import {
	formatToolAccessSummary,
	getRunToolAccess,
	validateRunToolAccess,
} from '@/tools/tool-access';
import {getTuneToolMode} from '@/types/config';
import type {DevelopmentMode, Message} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {notifyWarning, setMessageQueueSink} from '@/utils/message-queue-core';
import {getShutdownManager} from '@/utils/shutdown';
import {appendTurnContext} from '@/utils/turn-context';

export interface RunPlainShellOptions {
	prompt: string;
	developmentMode: DevelopmentMode;
	cliProvider?: string;
	cliModel?: string;
	trustDirectory: boolean;
	outputFormat: 'text' | 'json';
	continueRequested?: boolean;
	resumeArg?: string;
	saveSession?: boolean;
	/**
	 * Validate the final answer against this schema. The validated object is
	 * printed alone on stdout in text mode, or reported under `structured` in
	 * `--output-format json` mode.
	 */
	jsonSchema?: JsonSchemaDocument;
	/** Report model turns and tool calls as JSON lines on stderr. */
	telemetry?: boolean;
	/**
	 * Injectable seams for testing. Each defaults to the real implementation,
	 * so production call sites never need to pass this. Mirrors the pattern
	 * `runPlainConversation` already uses for `client`/`toolManager` — here
	 * the seams are the module-level singletons (`initializePlain`,
	 * `getShutdownManager`, preference I/O) that `runPlainShell` otherwise
	 * calls directly and that a unit test has no other way to intercept.
	 */
	deps?: Partial<RunPlainShellDeps>;
}

export interface RunPlainShellDeps {
	initializePlain: typeof initializePlain;
	runPlainConversation: typeof runPlainConversation;
	getShutdownManager: typeof getShutdownManager;
	loadPreferences: typeof loadPreferences;
	savePreferences: typeof savePreferences;
	buildProjectContextSection: typeof buildProjectContextSection;
	appendActivePlanContext: typeof appendActivePlanContext;
	planTurnContext: typeof planTurnContext;
	sessionManager: SessionManager;
	resolveSession: typeof resolveSession;
	artifacts: Pick<
		ArtifactManager,
		| 'cleanupStaleEphemeralSessions'
		| 'markEphemeralSession'
		| 'deleteSessionArtifacts'
	>;
}

const defaultDeps: RunPlainShellDeps = {
	initializePlain,
	runPlainConversation,
	getShutdownManager,
	loadPreferences,
	savePreferences,
	buildProjectContextSection,
	appendActivePlanContext,
	planTurnContext,
	sessionManager,
	resolveSession,
	artifacts: artifactManager,
};

/**
 * Headless equivalent of `nanocoder run "..."`. Skips Ink entirely:
 * the LLM, tool, MCP, and subagent stacks all initialize without React,
 * and the conversation loop streams to stdout via plain process.stdout.
 *
 * Exit codes:
 * 0  conversation completed naturally
 * 1  initialization or generation error
 * 2  tool approval was required (matches the Ink `run` behavior in
 * `useNonInteractiveMode`)
 */
export async function runPlainShell(
	options: RunPlainShellOptions,
): Promise<void> {
	const {
		prompt,
		developmentMode,
		cliProvider,
		cliModel,
		trustDirectory,
		outputFormat,
		jsonSchema,
		telemetry,
		continueRequested,
		resumeArg,
		saveSession,
	} = options;

	const deps: RunPlainShellDeps = {...defaultDeps, ...options.deps};

	const isJson = outputFormat === 'json';
	const isStructured = jsonSchema !== undefined;
	const collectedWarnings: string[] = [];
	setMessageQueueSink((type, message) => {
		if (type === 'error') {
			collectedWarnings.push(message);
			writeError(message);
		} else if (type === 'warning') {
			collectedWarnings.push(message);
			writeWarning(message);
		}
	});

	const trust = ensureDirectoryTrust(process.cwd(), trustDirectory, {
		loadPreferences: deps.loadPreferences,
		savePreferences: deps.savePreferences,
	});
	if (trust.persisted) {
		writeStatus(
			`Marked ${path.resolve(process.cwd())} as trusted (NANOCODER_TRUST_DIRECTORY=1).`,
		);
	}
	if (!trust.trusted) {
		const message = untrustedDirectoryMessage(
			path.resolve(process.cwd()),
			trust.recheck,
		);
		if (isJson) {
			emitJsonReport({
				kind: 'error',
				exitCode: 1,
				finalText: '',
				reasoning: null,
				toolCalls: [],
				steps: 0,
				filesChanged: [],
				message,
				warnings: collectedWarnings,
			});
		} else {
			writeError(message);
		}
		setMessageQueueSink(null);
		await deps.getShutdownManager().gracefulShutdown(1);
		return;
	}

	let init;
	try {
		for (const directory of [
			...loadAdditionalDirectoriesConfig(),
			...getCliDirectories(),
		]) {
			addWorkingDirectory(directory, trustDirectory, (directory, bypass) =>
				ensureDirectoryTrust(directory, bypass, {
					loadPreferences: deps.loadPreferences,
					savePreferences: deps.savePreferences,
				}),
			);
		}
		init = await deps.initializePlain({
			cliProvider,
			cliModel,
			developmentMode,
			startLanguageServers: true,
		});
	} catch (error) {
		const formattedErr = formatError(error);
		if (isJson) {
			emitJsonReport({
				kind: 'error',
				exitCode: 1,
				finalText: '',
				reasoning: null,
				toolCalls: [],
				steps: 0,
				filesChanged: [],
				message: formattedErr,
				warnings: collectedWarnings,
			});
		} else {
			writeError(formattedErr);
		}
		setMessageQueueSink(null);
		await deps.getShutdownManager().gracefulShutdown(1);
		return;
	}

	const {client, toolManager, provider, model} = init;

	// The run filter is installed by cli.tsx before this shell starts. Every
	// tool is registered by now (built-in, custom, skill and MCP), so a name
	// that matches nothing is a typo — fail instead of silently widening
	// access, especially for a --disallowed-tools typo.
	const toolAccessError = validateRunToolAccess(
		toolManager.getKnownToolNames(),
	);
	if (toolAccessError) {
		if (isJson) {
			emitJsonReport({
				kind: 'error',
				exitCode: 1,
				finalText: '',
				reasoning: null,
				toolCalls: [],
				steps: 0,
				filesChanged: [],
				message: toolAccessError,
				warnings: collectedWarnings,
			});
		} else {
			writeError(toolAccessError);
		}
		setMessageQueueSink(null);
		await deps.getShutdownManager().gracefulShutdown(1);
		return;
	}

	// Traditional status writes go to stderr via plain/writer, leaving stdout clean
	writeBoot(provider, model, developmentMode);
	const runToolAccess = getRunToolAccess();
	if (runToolAccess) {
		writeStatus(`Tools: ${formatToolAccessSummary(runToolAccess)}`);
	}

	const tune = resolveTune(
		getAppConfig(),
		client.getProviderConfig(),
		deps.loadPreferences(),
	);
	applyTuneCompaction(tune);
	const tuneToolMode = getTuneToolMode(tune);
	const toolsDisabled =
		tuneToolMode !== 'native' || isToolCallingDisabled(provider, model);
	const fallbackToolFormat: 'xml' | 'json' =
		tuneToolMode === 'json' ? 'json' : 'xml';
	const availableNames = toolManager.getAvailableToolNames(
		tune,
		developmentMode,
		undefined,
		model,
	);
	const toolPrompt = composePlainSystemPrompt({
		developmentMode,
		tune,
		availableToolNames: availableNames,
		toolsDisabled,
		fallbackToolFormat,
		systemPromptOverride: getAppConfig().systemPrompt,
		model,
		toolManager,
	});

	// Recalled memories ride in the user message, not the system prompt, so
	// the system block stays byte-stable for local KV-cache reuse (#1574).
	const projectContext = await deps.buildProjectContextSection(
		prompt,
		new SemanticMemoryManager(),
		resolveProjectContextPreferences(deps.loadPreferences()),
	);
	// The plan block is still appended per turn (it is persisted state that
	// changes between turns); the recalled memories above are not.
	const planAwarePrompt = await deps.appendActivePlanContext(toolPrompt);
	const systemContent = jsonSchema
		? `${planAwarePrompt}\n\n${schemaInstruction(jsonSchema)}`
		: planAwarePrompt;
	if (projectContext.memoryCount > 0) {
		writeStatus(
			`Recalling ${projectContext.memoryCount} project memor${projectContext.memoryCount === 1 ? 'y' : 'ies'}...`,
		);
	}
	setLastBuiltPrompt(systemContent);

	const systemMessage: Message = {role: 'system', content: systemContent};

	// `run` / --plain is a session too, so it fires the same lifecycle points
	// as the TUI. session-end goes through the shutdown manager (priority -5)
	// so it runs on every exit path, including SIGINT.
	deps.getShutdownManager().register({
		name: SESSION_END_HOOK_HANDLER,
		priority: -5,
		handler: async () => {
			await runLifecycleHooks('session-end');
		},
	});

	await loadPlugins(true);
	await beginSessionStartHooks();

	const promptGate = await runLifecycleHooks('user-prompt-submit', {prompt});
	if (promptGate.blocked) {
		const message = promptGate.reason ?? 'Prompt blocked by a hook.';
		if (isJson) {
			emitJsonReport({
				kind: 'error',
				exitCode: 1,
				finalText: '',
				reasoning: null,
				toolCalls: [],
				steps: 0,
				filesChanged: [],
				message,
				warnings: collectedWarnings,
			});
		} else {
			writeError(message);
		}
		setMessageQueueSink(null);
		await deps.getShutdownManager().gracefulShutdown(1);
		return;
	}

	const hookContext = [await takePendingHookContext(), promptGate.output]
		.filter(Boolean)
		.join('\n\n');
	let resumedSession: Session | undefined;
	const persistSession = Boolean(continueRequested || resumeArg || saveSession);
	if (persistSession) {
		try {
			await deps.sessionManager.initialize();
			if (continueRequested || resumeArg) {
				const resolved = await deps.resolveSession(
					continueRequested ? 'last' : resumeArg,
					process.cwd(),
					// "last" and an index only see sessions a run saved, never a
					// TUI chat that may be open (and autosaving) right now.
					{manager: deps.sessionManager, source: 'run'},
				);
				if (resolved.ok) resumedSession = resolved.session;
				else if (!continueRequested) throw new Error(resolved.message);
				else if (resolved.reason !== 'empty') {
					notifyWarning(`${resolved.message}. Starting a new session.`);
				}
				// A raw id can name a session from another project. This run reads,
				// edits and trusts the current directory, so the session moves here.
				if (
					resumedSession &&
					path.resolve(resumedSession.workingDirectory) !==
						path.resolve(process.cwd())
				) {
					notifyWarning(
						`Session ${resumedSession.id} was saved in ${resumedSession.workingDirectory}. This run works in ${process.cwd()}, and the session now belongs to this directory.`,
					);
				}
			}
		} catch (error) {
			const message = formatError(error);
			if (isJson)
				emitJsonReport({
					kind: 'error',
					exitCode: 1,
					finalText: '',
					reasoning: null,
					toolCalls: [],
					steps: 0,
					filesChanged: [],
					message,
					warnings: collectedWarnings,
				});
			else writeError(message);
			setMessageQueueSink(null);
			await deps.getShutdownManager().gracefulShutdown(1);
			return;
		}
	}
	const initialMessages: Message[] = [
		// A session the TUI saved mid-batch can end on unanswered calls too.
		...settleUnansweredToolCalls(resumedSession?.messages ?? []),
		{
			role: 'user',
			content: appendTurnContext(
				hookContext
					? `<hook-context>\n${hookContext}\n</hook-context>\n\n${prompt}`
					: prompt,
				[
					// Under `promptLanes` the system prompt carries no mode, so the
					// guidance has to arrive here instead. A plain run never
					// changes mode, so this costs it nothing either way — it is
					// here so the flag means one thing on every surface (#1574).
					modeTurnContext(developmentMode, tune, availableNames, model),
					// The plan block travels with the message too under the flag, so an
					// `update_plan_node` no longer rewrites the system prompt and every
					// schema after it (#1574). Empty without the flag.
					await deps.planTurnContext(),
					projectContext.content,
					formatWorkingDirectoriesContext(),
				],
			),
		},
	];

	const abortController = new AbortController();
	const sigint = () => abortController.abort();
	process.on('SIGINT', sigint);
	const sessionId = resumedSession?.id ?? randomUUID();
	await deps.artifacts.cleanupStaleEphemeralSessions();
	if (!persistSession) await deps.artifacts.markEphemeralSession(sessionId);

	const shutdownManager = deps.getShutdownManager();
	shutdownManager.register({
		name: 'plain-shell-message-sink-cleanup',
		priority: 100,
		handler: async () => {
			setMessageQueueSink(null);
		},
	});
	const cleanupHandlerName = `plain-artifacts-${sessionId}`;
	let conversationPromise:
		| ReturnType<typeof deps.runPlainConversation>
		| undefined;
	let cleaned = false;
	const cleanupArtifacts = async () => {
		if (cleaned || persistSession) return;
		await deps.artifacts.deleteSessionArtifacts(sessionId);
		cleaned = true;
		shutdownManager.unregister(cleanupHandlerName);
	};
	// Resolved just before the run asks to shut down with its own exit code.
	// A shutdown started by SIGTERM/SIGINT waits for it, so the aborted run
	// still prints its report and the process exits with the run's code (1)
	// rather than the signal's 0. It must resolve before gracefulShutdown is
	// called: on a normal finish that call runs this handler itself.
	let markReported: () => void = () => undefined;
	const reported = new Promise<void>(resolve => {
		markReported = resolve;
	});
	shutdownManager.register({
		name: cleanupHandlerName,
		priority: 10,
		handler: async () => {
			abortController.abort();
			if (conversationPromise) {
				await conversationPromise.catch(() => undefined);
				await reported;
			}
			await cleanupArtifacts();
		},
	});
	const finish = async (code: number, options?: {newline?: boolean}) => {
		markReported();
		await shutdown(code, deps, options);
	};

	const nonInteractiveAlwaysAllow = getAppConfig().alwaysAllow ?? [];

	// A schema run owns stdout: the validated document is printed after the
	// conversation, so the usual leading blank line would be noise in a pipe.
	if (!isJson && !isStructured) {
		writeLine();
	}

	let outcome: PlainConversationOutcome;
	try {
		conversationPromise = deps.runPlainConversation({
			client,
			toolManager,
			systemMessage,
			initialMessages,
			developmentMode,
			nonInteractiveAlwaysAllow,
			abortSignal: abortController.signal,
			tune,
			model,
			outputFormat,
			sessionId,
			workingDirectory: process.cwd(),
			jsonSchema,
			onProgress: telemetry
				? event => process.stderr.write(`${JSON.stringify(event)}\n`)
				: undefined,
		});
		outcome = await conversationPromise;
	} catch (error) {
		// runPlainConversation returns provider failures as an `error` outcome
		// itself. This backstop covers anything else it throws, so the run
		// still reports and exits through graceful shutdown (session-end).
		outcome = {
			kind: 'error',
			message: formatError(error),
			finalText: '',
			reasoning: null,
			toolCalls: [],
			steps: 0,
		};
	} finally {
		process.off('SIGINT', sigint);
		await cleanupArtifacts();
	}

	// Set only once the session is on disk: an ephemeral run, or one whose
	// save failed, has no id a later --resume could load.
	let savedSessionId: string | undefined;
	if (persistSession) {
		try {
			// A run stopped for approval, an abort or a repeated-call guard has
			// already stored the model's tool calls without their results. Answer
			// them so the next --continue/--resume sends a history providers accept.
			const messages = settleUnansweredToolCalls(
				outcome.messages ?? initialMessages,
			);
			const title =
				resumedSession?.title ??
				deriveTitleFromFirstMessage(prompt) ??
				'Untitled session';
			if (resumedSession) {
				savedSessionId = await saveResumedRun(
					deps.sessionManager,
					resumedSession,
					messages,
					{provider, model},
				);
			} else {
				await deps.sessionManager.createSession({
					id: sessionId,
					title,
					messageCount: messages.length,
					provider,
					model,
					workingDirectory: process.cwd(),
					messages,
					source: 'run',
				});
				savedSessionId = sessionId;
			}
		} catch (error) {
			outcome = {
				kind: 'error',
				message: `Failed to save session: ${formatError(error)}`,
				finalText: outcome.finalText,
				reasoning: outcome.reasoning,
				toolCalls: outcome.toolCalls,
				steps: outcome.steps,
			};
		}
	}

	if (isJson) {
		const exitCode =
			outcome.kind === 'success' ? 0 : outcome.kind === 'error' ? 1 : 2;

		const filesChanged = summarizeFileMutations(outcome.toolCalls || []);

		const formattedToolCalls = (outcome.toolCalls || []).map(tc => {
			return {
				name: tc.name,
				arguments: tc.arguments || {},
				result: tc.result ?? null,
				error: tc.error ?? null,
			};
		});

		// Build report with validated fields
		const report = {
			...(savedSessionId && {sessionId: savedSessionId}),
			kind: outcome.kind,
			exitCode,
			finalText: outcome.finalText || '',
			reasoning: outcome.reasoning || null,
			toolCalls: formattedToolCalls,
			steps: outcome.steps,
			filesChanged,
			warnings: collectedWarnings,
			...(runToolAccess && {
				toolAccess: {
					allowed: [...runToolAccess.allowed],
					disallowed: [...runToolAccess.disallowed],
				},
			}),
			...(outcome.kind === 'success' &&
				outcome.structured !== undefined && {
					structured: outcome.structured,
				}),
			...(outcome.usage && {
				usage: outcome.usage,
			}),
			...(outcome.kind === 'error' && {
				message: outcome.message,
			}),
			...(outcome.kind === TOOL_APPROVAL_REQUIRED_KIND && {
				toolNames: outcome.toolNames,
				autoAcceptWouldRun: outcome.autoAcceptWouldRun,
			}),
		};

		emitJsonReport(report);

		markReported();
		setMessageQueueSink(null);
		await deps.getShutdownManager().gracefulShutdown(exitCode);
		return;
	}

	switch (outcome.kind) {
		case 'success':
			if (outcome.structured !== undefined) {
				// The document alone on stdout, so `... | jq` works without
				// stripping a banner or a trailing status line.
				writeLine(JSON.stringify(outcome.structured, null, 2));
				await finish(0, {newline: false});
				return;
			}
			await finish(0);
			return;
		case TOOL_APPROVAL_REQUIRED_KIND:
			writeError(
				formatToolApprovalRequired(
					outcome.toolNames,
					outcome.autoAcceptWouldRun,
					developmentMode,
				),
			);
			await finish(2);
			return;
		case 'error':
			writeError(outcome.message);
			await finish(1);
			return;
	}
}

/** Saves retried when other runs keep writing the same session. */
const MAX_SESSION_SAVE_ATTEMPTS = 10;

/**
 * Save a run that continued `resumed`, and return the id of the session it is
 * in. Another run or window can have written the session since this one read
 * it. Its turns stay, and this run's own turns are added after them; when the
 * two histories do not line up (one was compacted), this run gets a session of
 * its own. Either way the user is told.
 */
async function saveResumedRun(
	manager: SessionManager,
	resumed: Session,
	messages: Message[],
	client: {provider: string; model: string},
): Promise<string> {
	const start = settleUnansweredToolCalls(resumed.messages);
	let base = resumed;
	let merged = messages;
	for (let attempt = 1; ; attempt++) {
		try {
			await manager.saveSession({
				...base,
				...client,
				messages: merged,
				messageCount: merged.length,
				workingDirectory: process.cwd(),
				lastAccessedAt: new Date().toISOString(),
			});
			if (base !== resumed) {
				notifyWarning(
					`Session ${resumed.id} was also continued by another process while this run was working. Both are saved in it: this run's messages come after the other's.`,
				);
			}
			return resumed.id;
		} catch (error) {
			if (
				!(error instanceof SessionSaveConflictError) ||
				attempt >= MAX_SESSION_SAVE_ATTEMPTS
			) {
				throw error;
			}
		}

		const current = await manager.readSession(resumed.id);
		if (
			!current ||
			!startsWithMessages(current.messages, resumed.messages) ||
			!startsWithMessages(messages, start)
		) {
			const own = await manager.createSession({
				title: current ? forkTitle(current.title) : resumed.title,
				titleManuallySet: true,
				...client,
				messages,
				messageCount: messages.length,
				workingDirectory: process.cwd(),
				source: 'run',
				parentId: resumed.id,
			});
			notifyWarning(
				`Session ${resumed.id} was ${current ? 'rewritten' : 'deleted'} by another process while this run was working. This run is saved as a new session, ${own.id}.`,
			);
			return own.id;
		}
		base = current;
		merged = [
			...settleUnansweredToolCalls(current.messages),
			...messages.slice(start.length),
		];
	}
}

/**
 * Only suggests what would change the result. Auto-accept still asks before
 * bash and irreversible file ops, so it is offered only when it would have run
 * every blocked call. `alwaysAllow` is read only from inside the `nanocoder`
 * object, so the hint spells out that shape. Architect waives file edits
 * except the ones its checkpoint cannot restore, which `alwaysAllow` does not
 * unblock, so the hint leaves it out when one of those stopped the run.
 */
function formatToolApprovalRequired(
	toolNames: string[],
	autoAcceptWouldRun: boolean,
	developmentMode: DevelopmentMode,
): string {
	const uniqueNames = [...new Set(toolNames)];
	const modes = autoAcceptWouldRun
		? '--mode auto-accept or --mode yolo'
		: '--mode yolo';
	const prefix = `${TOOL_APPROVAL_REQUIRED_PREFIX}${uniqueNames.join(', ')}. Re-run with ${modes}`;
	if (
		developmentMode === 'architect' &&
		uniqueNames.some(name => isFileMutationTool(name))
	) {
		return `${prefix}.`;
	}
	const quotedNames = uniqueNames.map(name => JSON.stringify(name)).join(', ');
	return (
		`${prefix}, or allow ${uniqueNames.length === 1 ? 'it' : 'them'} ` +
		`in agents.config.json: {"nanocoder": {"alwaysAllow": [${quotedNames}]}}`
	);
}

function emitJsonReport(report: unknown): void {
	try {
		// Validate report structure before serialization
		if (!report || typeof report !== 'object') {
			process.stderr.write('Error: Invalid report structure\n');
			return;
		}
		const serialized = JSON.stringify(report, null, 2);
		process.stdout.write(serialized + '\n');
	} catch (err) {
		process.stderr.write(
			`Error: Failed to serialize JSON report: ${err instanceof Error ? err.message : String(err)}\n`,
		);
	}
}

async function shutdown(
	code: number,
	deps: RunPlainShellDeps,
	options: {newline?: boolean} = {},
): Promise<void> {
	setMessageQueueSink(null);
	if (code === 0) {
		// A structured answer already ended with its own newline, so the usual
		// blank separator would put a second one between the document and the
		// next command's output.
		if (options.newline !== false) {
			writeLine();
		}
		writeStatus(color('green', 'done'));
	}
	await deps.getShutdownManager().gracefulShutdown(code);
}
