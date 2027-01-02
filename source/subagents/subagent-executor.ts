/**
 * Subagent Executor
 *
 * Handles execution of subagent tasks with isolated context and tool filtering.
 * Supports concurrent execution via unique agentId for progress isolation.
 */

import {NO_RESPONSE_MESSAGE, runTurnEngine} from '@/agent-loop/turn-engine';
import {appendToolDefinitionsToPrompt} from '@/ai-sdk-client/tools/system-prompt-assembler';
import {createLLMClient} from '@/client-factory';
import {
	getAppConfig,
	getRetryLimits,
	getSubagentMaxTurns,
} from '@/config/index';
import {
	getProjectContextPreferences,
	loadPreferences,
} from '@/config/preferences';
import {resolveTune} from '@/config/tune';
import {isUntrustedContentEscalationEnabled} from '@/config/untrusted-content';
import {
	getNestedAgentsMdSection,
	noteAgentsMdAccessForTool,
} from '@/conversation/agents-md';
import {
	loadSection,
	shouldIncludeAgentsMd,
} from '@/conversation/prompt-builder';
import {invalidArgumentsResult} from '@/hooks/chat-handler/utils/tool-filters';
import {
	buildProjectContextSection,
	type MemoryFinder,
	type ProjectContextOptions,
} from '@/memory/project-context';
import {SemanticMemoryManager} from '@/memory/semantic-memory-manager';
import {consultPluginPermission} from '@/plugins/host';
import {maybeAutoCommit} from '@/services/auto-commit';
import {formatWrittenFile} from '@/services/formatters';
import {
	appendPostToolUseOutput,
	runLifecycleHooks,
	runPreToolUseGate,
} from '@/services/lifecycle-hooks';
import {getProjectRoot} from '@/services/session-cwd';
import {
	appendSubagentTool,
	emitSubagentRunEvent,
	getSubagentProgress,
	registerSubagentRun,
	type SubagentRunEvent,
	subagentProgress,
	updateSubagentProgress,
	updateSubagentProgressById,
} from '@/services/subagent-events';
import {
	cleanupSubagentSession,
	initSubagentSession,
	updateSubagentSessionMessages,
	updateSubagentSessionStreaming,
} from '@/services/subagent-session-store';
import {formatWorkingDirectoriesContext} from '@/services/working-directories';
import {inExploreBatch, serialExploreStep} from '@/subagents/explore-batch';
import {
	escalationExplainsApproval,
	resolveToolApproval,
} from '@/tools/approval-policy';
import {
	boundedToolResult,
	EXTERNAL_CONTENT_REASON,
	externalSourceFor,
} from '@/tools/runtime/external-content';
import {
	clearReadContentScope,
	runWithReadContentScope,
} from '@/tools/runtime/read-tracker';
import {
	addSessionApprovalRule,
	getSessionApprovalRules,
} from '@/tools/runtime/session-approval-rules';
import {toApprovalDecision} from '@/tools/runtime/tool-approval-decision';
import {
	canAskForToolApproval,
	getSubagentToolBridge,
	signalToolApproval,
} from '@/tools/runtime/tool-approval-queue';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import {declinedWithNoteText} from '@/tools/runtime/tool-cancellation';
import {toolErrorToContent} from '@/tools/runtime/tool-validation';
import {
	filterToolNamesByAccess,
	matchesAnyToolPattern,
} from '@/tools/tool-access';
import {SESSION_ARTIFACT_TOOLS, type ToolManager} from '@/tools/tool-manager';
import {getTuneToolMode} from '@/types/config';
import type {
	AISDKCoreTool,
	ApiCallRecord,
	ApiUsage,
	DevelopmentMode,
	ExternalContentSource,
	LLMChatResponse,
	LLMClient,
	Message,
	ToolCall,
	ToolExecutionContext,
	ToolResult,
} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {estimateTokens} from '@/utils/token-calculator';
import {appendTurnContext} from '@/utils/turn-context';
import {isGitPrCallAllowed, type TrustLevel} from '@/verify/trust-level';
import {getSubagentLoader} from './subagent-loader.js';
import type {
	SubagentConfigWithSource,
	SubagentContext,
	SubagentResult,
	SubagentTask,
} from './types.js';

/** Reports a run's lifecycle; the run's identity is already filled in. */
type SubagentRunEmitter = (
	status: SubagentRunEvent['status'],
	fields?: Partial<SubagentRunEvent>,
) => void;

/** Maximum recursion depth for subagent delegation */
const MAX_SUBAGENT_DEPTH = 2;

/** Maximum number of concurrent subagents */
export const MAX_CONCURRENT_AGENTS = 5;

function builtInReadOnly(manager: ToolManager, name: string): boolean {
	const entry = manager.getToolEntry(name);
	return (
		entry?.readOnly === true &&
		(entry.source ?? 'builtin') === 'builtin' &&
		!entry.externalSource &&
		!entry.approval
	);
}

export function isReadOnlyExplore(
	config: SubagentConfigWithSource | null,
	manager: ToolManager,
): boolean {
	return (
		config?.name === 'explore' &&
		config.source.isBuiltIn &&
		!config.ownerSkill &&
		!!config.tools?.length &&
		config.tools.every(
			name => /^[a-z_]+$/.test(name) && builtInReadOnly(manager, name),
		)
	);
}

/** Receives provider-reported usage for one subagent model invocation. */
export type SubagentApiCallHandler = (
	call: ApiCallRecord,
) => void | Promise<void>;

export interface SubagentExecutorOptions {
	memoryFinder?: MemoryFinder;
	projectContextOptions?: ProjectContextOptions;
	onApiCallComplete?: SubagentApiCallHandler;
}

function hasReportedUsage(usage: ApiUsage | undefined): usage is ApiUsage {
	return (
		usage !== undefined &&
		(Number.isFinite(usage.inputTokens) ||
			Number.isFinite(usage.outputTokens) ||
			Number.isFinite(usage.totalTokens) ||
			Number.isFinite(usage.cacheReadTokens) ||
			Number.isFinite(usage.cacheWriteTokens))
	);
}

/** Stats adapter used by production subagent runtimes. */
export async function recordSubagentApiCallForStats(
	call: ApiCallRecord,
): Promise<void> {
	try {
		const {recordApiCallForStats} = await import('@/stats/record');
		await recordApiCallForStats(call);
	} catch {
		// Usage accounting must never affect subagent execution.
	}
}

/**
 * Thrown when the conversation loop stops itself (a retry guard or the turn
 * limit). Carries
 * the assistant text produced before the stop so the parent still receives the
 * work the subagent did complete instead of an empty result.
 */
class SubagentLoopStopError extends Error {
	readonly partialOutput: string;

	constructor(message: string, partialOutput: string) {
		super(message);
		this.name = 'SubagentLoopStopError';
		this.partialOutput = partialOutput;
	}
}

/**
 * SubagentExecutor manages the execution of delegated tasks to subagents.
 * Each subagent runs in an isolated context with filtered tools.
 */
export class SubagentExecutor {
	private toolManager: ToolManager;
	private parentClient: LLMClient;
	private fixedProjectRoot?: string;
	private parentMode: DevelopmentMode;
	private onApiCallComplete?: SubagentApiCallHandler;
	/**
	 * Live source for the current development mode, read on every tool-approval
	 * check. When set (the interactive app wires it to the same ref the main
	 * loop uses), it takes precedence over the static `parentMode` so the
	 * subagent honors the mode at spawn time AND a switch made while it is mid
	 * execution (e.g. flipping to yolo). Falls back to `parentMode` for callers
	 * that don't supply a resolver (plain shell, tests).
	 */
	private modeResolver?: () => DevelopmentMode;
	private fixedMemoryFinder?: MemoryFinder;
	private memoryFinders = new Map<string, MemoryFinder>();
	private projectContextOptions?: ProjectContextOptions;

	/**
	 * `projectRoot` left out means the active session's project root, read on
	 * each run, so one executor serves ACP sessions in different folders.
	 */
	constructor(
		toolManager: ToolManager,
		parentClient: LLMClient,
		projectRoot?: string,
		parentMode: DevelopmentMode = 'normal',
		optionsOrHandler: SubagentExecutorOptions | SubagentApiCallHandler = {},
	) {
		this.toolManager = toolManager;
		this.parentClient = parentClient;
		this.fixedProjectRoot = projectRoot;
		this.parentMode = parentMode;
		const options =
			typeof optionsOrHandler === 'function'
				? {onApiCallComplete: optionsOrHandler}
				: optionsOrHandler;
		this.onApiCallComplete = options.onApiCallComplete;
		this.fixedMemoryFinder = options.memoryFinder;
		this.projectContextOptions = options.projectContextOptions;
	}

	private get projectRoot(): string {
		return this.fixedProjectRoot ?? getProjectRoot();
	}

	private get memoryFinder(): MemoryFinder {
		if (this.fixedMemoryFinder) return this.fixedMemoryFinder;
		const root = this.projectRoot;
		let finder = this.memoryFinders.get(root);
		if (!finder) {
			finder = new SemanticMemoryManager({cwd: root});
			this.memoryFinders.set(root, finder);
		}
		return finder;
	}

	/**
	 * Update the parent development mode (called when mode changes).
	 */
	setParentMode(mode: DevelopmentMode): void {
		this.parentMode = mode;
	}

	/**
	 * Provide a live getter for the current development mode. Read per tool
	 * call, so mode changes take effect immediately - including while a
	 * subagent is already running.
	 */
	setModeResolver(resolver: () => DevelopmentMode): void {
		this.modeResolver = resolver;
	}

	/** The mode in effect right now: live resolver if set, else the snapshot. */
	private currentMode(): DevelopmentMode {
		return this.modeResolver ? this.modeResolver() : this.parentMode;
	}

	/**
	 * Execute a subagent task.
	 *
	 * @param task - The task to execute
	 * @param signal - Optional abort signal for cancellation
	 * @param depth - Recursion depth (prevents infinite delegation)
	 * @param agentId - Optional unique ID for concurrent progress tracking.
	 *                  When provided, progress is written to the agent-specific
	 *                  slot in the progress map instead of the global singleton.
	 * @param toolOverride - Optional runtime narrowing of the subagent's
	 *                  `tools`/`disallowedTools`, applied on top of whatever
	 *                  the loaded config (frontmatter) declares. Lets a
	 *                  caller enforce a trust-level allowlist (see
	 *                  `source/verify/trust-level.ts`) without needing a second,
	 *                  hand-maintained tool list in the subagent's own file.
	 *                  `alwaysAllow` additionally skips the approval prompt
	 *                  for the named tools (see `resolveToolApproval`'s
	 *                  `ctx.alwaysAllow`) — for tools whose `approval` policy
	 *                  isn't mode-aware and would otherwise be silently
	 *                  auto-denied in headless mode (no approval-queue
	 *                  handler is ever registered there). When given, it
	 *                  replaces the user/project `alwaysAllow` config rather
	 *                  than adding to it, so a checked-out repo's own config
	 *                  can't pre-approve tools for a trust-gated run.
	 *                  `trustLevel` makes every `git_pr` call be checked
	 *                  against that level's allowed actions before approval,
	 *                  and resolves the subagent from built-in definitions
	 *                  only: a trust-gated run reads attacker-controlled
	 *                  input, and a project-level agent of the same name
	 *                  would let that input's own checkout replace it.
	 */
	async execute(
		task: SubagentTask,
		signal?: AbortSignal,
		depth = 0,
		agentId?: string,
		executionContext?: Omit<ToolExecutionContext, 'abortSignal'>,
		toolOverride?: {
			tools?: string[];
			disallowedTools?: string[];
			alwaysAllow?: string[];
			trustLevel?: TrustLevel;
		},
	): Promise<SubagentResult> {
		// A subagent started from an ACP session works with that session's tools,
		// MCP servers included. Same executor in every other respect.
		const sessionTools = executionContext?.toolManager;
		if (sessionTools && sessionTools !== this.toolManager) {
			return this.withToolManager(sessionTools).execute(
				task,
				signal,
				depth,
				agentId,
				executionContext,
				toolOverride,
			);
		}

		const startTime = Date.now();

		if (depth >= MAX_SUBAGENT_DEPTH) {
			return {
				subagentName: task.subagent_type,
				output: '',
				success: false,
				error: `Maximum subagent recursion depth (${MAX_SUBAGENT_DEPTH}) exceeded`,
				executionTimeMs: Date.now() - startTime,
			};
		}

		// Each run sits under the turn's signal with its own controller, so a
		// client can cancel one child without ending the turn, while cancelling
		// the turn still reaches every child.
		const childAbort = new AbortController();
		let cancelledByClient = false;
		const abortChild = () => childAbort.abort();
		if (signal?.aborted) {
			abortChild();
		} else {
			signal?.addEventListener('abort', abortChild, {once: true});
		}
		const unregisterRun = agentId
			? registerSubagentRun(agentId, executionContext?.sessionId, () => {
					cancelledByClient = true;
					abortChild();
				})
			: undefined;
		let emitRun: SubagentRunEmitter | undefined;

		try {
			const loader = getSubagentLoader(this.projectRoot);
			const loadedConfig = toolOverride?.trustLevel
				? await loader.getBuiltInSubagent(task.subagent_type)
				: await loader.getSubagent(task.subagent_type);

			if (!loadedConfig) {
				return {
					subagentName: task.subagent_type,
					output: '',
					success: false,
					error: `Subagent '${task.subagent_type}' not found`,
					executionTimeMs: Date.now() - startTime,
				};
			}

			if (
				inExploreBatch() &&
				!isReadOnlyExplore(loadedConfig, this.toolManager)
			) {
				throw new Error(
					'The explore definition changed while the review was queued. Retry separately.',
				);
			}

			const config: SubagentConfigWithSource = toolOverride
				? {
						...loadedConfig,
						tools: toolOverride.tools ?? loadedConfig.tools,
						disallowedTools:
							toolOverride.disallowedTools ?? loadedConfig.disallowedTools,
						trustLevel: toolOverride.trustLevel,
					}
				: loadedConfig;

			emitRun = agentId
				? (status, fields) =>
						emitSubagentRunEvent({
							childRunId: agentId,
							parentRunId: executionContext?.subagentRunId ?? '',
							sessionId: executionContext?.sessionId,
							toolCallId: executionContext?.toolCallId,
							name: config.name,
							status,
							...fields,
						})
				: undefined;
			emitRun?.('started');

			// An ACP session's mode, and the tools it turned off, not the shared
			// executor's, decide which tools its subagents are offered, as they do
			// for the top-level agent.
			const bridge = getSubagentToolBridge(executionContext?.sessionId);
			const mode = bridge?.getMode() ?? this.currentMode();
			const sessionDisabled = bridge?.getDisabledTools?.() ?? [];
			const context = this.createSubagentContext(
				config,
				task,
				mode,
				sessionDisabled,
			);
			const filteredTools = this.filterTools(config, mode, sessionDisabled);
			// Recalled memories ride at the end of the task message rather than
			// in the system prompt, keeping the subagent's system block
			// byte-stable across its steps for KV-cache reuse (#1574).
			const recalled = await buildProjectContextSection(
				this.buildTaskPrompt(task),
				this.memoryFinder,
				{
					...getProjectContextPreferences(),
					...this.projectContextOptions,
				},
			);

			const messages: Message[] = [
				{role: 'system', content: context.systemMessage},
				// The task prompt is the first message, and the query the recall
				// was made for, so the context belongs on it.
				...context.initialMessages.map((message, index) =>
					index === 0
						? {
								...message,
								content: appendTurnContext(message.content, [
									recalled.content,
									formatWorkingDirectoriesContext(),
								]),
							}
						: message,
				),
			];

			// Get the client for this subagent — either a new one for a
			// different provider, or the parent client with model switching.
			// When agentId is set (concurrent mode), always create a new client
			// for non-inherit models to avoid mutating the shared parent.
			// The session's own client when it has one (an ACP session that picked a
			// model), so the subagent inherits that model and not the startup one.
			const {client, restoreParent} = await this.prepareClient(
				config,
				!!agentId,
				bridge?.getClient?.() ?? this.parentClient,
			);
			const pendingUsageWrites: Promise<void>[] = [];
			const recordUsage = (call: ApiCallRecord): void => {
				if (!this.onApiCallComplete) {
					return;
				}

				try {
					const result = this.onApiCallComplete(call);
					if (result) {
						pendingUsageWrites.push(Promise.resolve(result).catch(() => {}));
					}
				} catch {
					// Usage accounting must never affect subagent execution.
				}
			};

			let succeeded = false;
			try {
				const conversation = await runWithReadContentScope(
					agentId ?? 'subagent',
					() =>
						this.runSubagentConversation(
							client,
							messages,
							filteredTools,
							config,
							childAbort.signal,
							agentId,
							executionContext,
							recordUsage,
							toolOverride?.alwaysAllow,
							emitRun,
						),
				);
				const {output} = conversation;

				// Read the final estimated progress count. Provider-reported usage is
				// sent through recordUsage and is the source for lifetime accounting.
				const finalTokenCount = agentId
					? getSubagentProgress(agentId).tokenCount
					: subagentProgress.tokenCount;

				emitRun?.('completed', {tokenCount: finalTokenCount, result: output});
				succeeded = true;
				return {
					subagentName: config.name,
					output,
					success: true,
					tokensUsed: finalTokenCount,
					executionTimeMs: Date.now() - startTime,
					externalContentTouched: conversation.externalContentTouched,
				};
			} finally {
				await Promise.allSettled(pendingUsageWrites);
				// `subagent-end` is observe-only, so it fires once per run that
				// actually started, whether it finished or threw. Wrapped so a
				// broken hook can never turn a completed subagent into a failure.
				try {
					await runLifecycleHooks(
						'subagent-end',
						{
							subagentName: config.name,
							subagentSuccess: succeeded,
						},
						childAbort.signal,
					);
				} catch {
					// A lifecycle hook must never fail the delegated run.
				}
				if (agentId) {
					cleanupSubagentSession(agentId);
					clearReadContentScope(agentId);
				}
				restoreParent();
			}
		} catch (error) {
			const message = cancelledByClient
				? 'Subagent was cancelled'
				: formatError(error);
			emitRun?.(childAbort.signal.aborted ? 'cancelled' : 'failed', {
				error: message,
			});
			return {
				subagentName: task.subagent_type,
				// A loop stop still returns whatever the subagent produced before
				// it got stuck, so the parent can use the partial work instead of
				// being handed an empty result.
				output:
					error instanceof SubagentLoopStopError ? error.partialOutput : '',
				success: false,
				error: message,
				executionTimeMs: Date.now() - startTime,
			};
		} finally {
			signal?.removeEventListener('abort', abortChild);
			unregisterRun?.();
		}
	}

	/** This executor, resolving tools from `toolManager` instead. */
	private withToolManager(toolManager: ToolManager): SubagentExecutor {
		return Object.assign(Object.create(this), {toolManager});
	}

	private createSubagentContext(
		config: SubagentConfigWithSource,
		task: SubagentTask,
		mode: DevelopmentMode,
		sessionDisabled: readonly string[],
	): SubagentContext {
		const initialMessages = [
			{
				role: 'user' as const,
				content: this.buildTaskPrompt(task),
			},
		];

		const availableTools = this.getAvailableToolNames(
			config,
			mode,
			sessionDisabled,
		);
		const hasExternalSourceTools = availableTools.some(name => {
			const entry = this.toolManager.getToolEntry(name);
			return (
				entry?.externalSource !== undefined ||
				name === 'fetch_url' ||
				name === 'web_search' ||
				name === 'browser' ||
				name === 'load_tool_schema'
			);
		});
		const systemMessage = hasExternalSourceTools
			? `${config.systemPrompt}\n\n${loadSection('external-content')}`
			: config.systemPrompt;

		return {
			availableTools,
			systemMessage,
			initialMessages,
		};
	}

	private buildTaskPrompt(task: SubagentTask): string {
		let prompt = `Task: ${task.description}\n`;

		if (task.prompt) {
			prompt += `\nAdditional Context:\n${task.prompt}\n`;
		}

		if (task.context && Object.keys(task.context).length > 0) {
			prompt += `\nContext:\n${JSON.stringify(task.context, null, 2)}\n`;
		}

		return prompt;
	}

	private getAvailableToolNames(
		config: SubagentConfigWithSource,
		mode: DevelopmentMode = this.currentMode(),
		sessionDisabled: readonly string[] = [],
	): string[] {
		const allTools = Object.keys(
			this.toolManager.getAllTools({forSkill: config.ownerSkill}),
		);

		let available = allTools;

		if (config.tools && config.tools.length > 0) {
			// A bundle subagent always keeps its sibling tools: they are
			// scoped to it, and listing them in `tools:` is not required.
			available = available.filter(
				tool =>
					matchesAnyToolPattern(tool, config.tools ?? []) ||
					(config.ownerSkill !== undefined &&
						this.toolManager.getOwnerSkill(tool) === config.ownerSkill),
			);
		}

		if (config.disallowedTools && config.disallowedTools.length > 0) {
			available = available.filter(
				tool => !matchesAnyToolPattern(tool, config.disallowedTools ?? []),
			);
		}

		// Honor the user's disabledTools list, and the session's own, which
		// applies to subagents too.
		const disabledSet = new Set([
			...(getAppConfig().disabledTools ?? []),
			...sessionDisabled,
		]);
		if (disabledSet.size > 0) {
			available = available.filter(name => !disabledSet.has(name));
		}

		// Always exclude agent tool to prevent infinite recursion
		available = available.filter(name => name !== 'agent');

		// Apply the parent's development mode, exactly as the main
		// conversation does. Without this a subagent spawned in plan mode
		// could propose write_file or execute_bash, and a headless
		// (daemon-triggered) run would be offered ask_user and tools that
		// need an approval nobody is there to give.
		available = this.toolManager.filterToolNamesForMode(available, mode);

		// The run's --allowed-tools / --disallowed-tools filter applies to
		// subagents too: otherwise "only read tools this run" could be
		// bypassed by delegating an edit to a subagent.
		available = filterToolNamesByAccess(available);

		// Always exclude the session-artifact tools. Subagents run with the
		// parent's session id, so `getAllTools()` (which applies no development
		// mode) would otherwise let a subagent overwrite the very plan, task
		// list, or walkthrough the user is about to act on.
		const artifactTools = new Set<string>(SESSION_ARTIFACT_TOOLS);
		available = available.filter(name => !artifactTools.has(name));

		return available;
	}

	/**
	 * Filter tools based on subagent configuration.
	 * Only includes tools in the allow list (or all if no list specified),
	 * minus any in the disallow list, and always excludes the agent tool.
	 */
	private filterTools(
		config: SubagentConfigWithSource,
		mode: DevelopmentMode,
		sessionDisabled: readonly string[],
	): Record<string, AISDKCoreTool> {
		const allTools = this.toolManager.getAllTools({
			forSkill: config.ownerSkill,
		});
		const availableNames = this.getAvailableToolNames(
			config,
			mode,
			sessionDisabled,
		);

		const filtered: Record<string, AISDKCoreTool> = {} as Record<
			string,
			AISDKCoreTool
		>;
		for (const name of availableNames) {
			if (!(name in allTools)) continue;
			filtered[name] = allTools[name] as AISDKCoreTool;
		}

		return filtered;
	}

	/**
	 * Prepare the LLM client for subagent execution.
	 *
	 * If the agent specifies a `provider`, creates a brand-new client for that
	 * provider/model combination. This lets subagents use a completely different
	 * backend (e.g. local Ollama for research, cloud API for the main agent).
	 *
	 * If no provider is set, reuses the parent client (switching model if needed).
	 *
	 * @param concurrent - When true, creates a new client instead of mutating
	 *                     the parent client's model (safe for parallel execution).
	 * @param parent - The client the subagent inherits from: the executor's own,
	 *                 or the calling session's.
	 */
	private async prepareClient(
		config: SubagentConfigWithSource,
		concurrent = false,
		parent: LLMClient = this.parentClient,
	): Promise<{
		client: LLMClient;
		restoreParent: () => void;
	}> {
		const requestedContextWindow =
			typeof config.contextWindow === 'number'
				? config.contextWindow
				: undefined;
		const parentProviderConfig = parent.getProviderConfig();
		const targetProvider = config.provider ?? parentProviderConfig.name;
		const targetModel =
			config.model && config.model !== 'inherit'
				? config.model
				: targetProvider === parentProviderConfig.name
					? parent.getCurrentModel()
					: undefined;

		if (requestedContextWindow) {
			const {client} = await createLLMClient(targetProvider, targetModel, {
				contextWindow: requestedContextWindow,
			});
			return {client, restoreParent: () => {}};
		}

		// Different provider — create a new client entirely
		if (config.provider) {
			const model =
				config.model && config.model !== 'inherit' ? config.model : undefined;

			const {client} = await createLLMClient(config.provider, model);
			return {client, restoreParent: () => {}};
		}

		// Same provider, different model
		if (config.model && config.model !== 'inherit') {
			// In concurrent mode, create a new client to avoid mutating the
			// shared parent client (which would race with other agents)
			if (concurrent) {
				const {client} = await createLLMClient(
					parentProviderConfig.name,
					config.model,
				);
				return {client, restoreParent: () => {}};
			}

			const availableModels = await parent.getAvailableModels();
			if (!availableModels.includes(config.model)) {
				throw new Error(
					`Model '${config.model}' is not available. Configured models: ${availableModels.join(', ')}`,
				);
			}

			const originalModel = parent.getCurrentModel();
			parent.setModel(config.model);
			return {
				client: parent,
				restoreParent: () => parent.setModel(originalModel),
			};
		}

		// Inherit everything
		return {client: parent, restoreParent: () => {}};
	}

	/**
	 * Run the subagent conversation loop.
	 *
	 * @param agentId - When provided, writes progress to the agent-specific
	 *                  slot instead of the global singleton.
	 */
	private async runSubagentConversation(
		client: LLMClient,
		messages: Message[],
		tools: Record<string, AISDKCoreTool>,
		config: SubagentConfigWithSource,
		signal?: AbortSignal,
		agentId?: string,
		executionContext?: Omit<ToolExecutionContext, 'abortSignal'>,
		onApiCallComplete?: SubagentApiCallHandler,
		alwaysAllow?: string[],
		emitRun?: SubagentRunEmitter,
	): Promise<{output: string; externalContentTouched: boolean}> {
		let iterations = 0;
		let lastTool: string | undefined;
		let totalToolCalls = 0;
		let totalTokens = 0;
		// Starts from what the parent passed down, then follows this run's own
		// view. Reported to `execute` so the `agent` tool can mark its answer.
		let sawExternalContent = executionContext?.externalContentTouched ?? false;

		let streamingText = '';
		let streamingReasoning = '';

		// Assistant text from every turn so far. A guard stop hands this to the
		// parent instead of discarding the work already done.
		const assistantTranscript: string[] = [];

		if (agentId) {
			initSubagentSession(agentId, config.name, messages);
		}

		const emitProgress = (
			status: 'running' | 'tool_call' | 'complete' | 'error',
			currentTool?: string,
		) => {
			const event = {
				subagentName: config.name,
				status,
				currentTool,
				toolCallCount: totalToolCalls,
				turnCount: iterations,
				tokenCount: totalTokens,
			};

			if (agentId) {
				updateSubagentProgressById(agentId, event);
			} else {
				updateSubagentProgress(event);
			}

			// The first call is the run starting, which `started` already says.
			if (iterations > 0 && (status === 'running' || status === 'tool_call')) {
				lastTool = currentTool ?? lastTool;
				emitRun?.('progress', {
					tokenCount: totalTokens,
					toolCallCount: totalToolCalls,
					lastTool,
				});
			}
		};

		emitProgress('running');

		// Keep a direct reference to the mutable progress object for the
		// onToken callback (which fires frequently and must be fast).
		const progressRef = agentId ? getSubagentProgress(agentId) : null;

		// Bookkeeping for the progress counters and the live session view.
		const updateLiveTokenCount = () => {
			// Update the live token count directly on the mutable progress object
			// so the UI polls the latest value.
			if (agentId) {
				if (progressRef) {
					progressRef.tokenCount = totalTokens;
				}
			} else {
				subagentProgress.tokenCount = totalTokens;
			}
		};

		// Resolve preferences, tune and any system-prompt override file once per
		// delegated run; the nested layer itself is still read per request.
		const tune = resolveTune(
			getAppConfig(),
			client.getProviderConfig(),
			loadPreferences(),
		);
		const includeAgentsMd = shouldIncludeAgentsMd(
			tune,
			client.getCurrentModel(),
			getAppConfig().systemPrompt,
		);

		// Without native tool calling (tune's XML/JSON mode, or the provider's
		// config) the definitions travel in the prompt, as in every other
		// frontend; the client sends none and expects the caller to add them.
		const toolMode = getTuneToolMode(tune);
		const {disableTools, disableToolModels} = client.getProviderConfig();
		const toolsDisabled =
			toolMode !== 'native' ||
			disableTools === true ||
			(disableToolModels?.includes(client.getCurrentModel()) ?? false);
		if (messages[0]?.role === 'system') {
			messages[0] = {
				...messages[0],
				content: appendToolDefinitionsToPrompt(
					messages[0].content,
					toolsDisabled,
					toolMode === 'json' ? 'json' : 'xml',
					tools,
				),
			};
		}

		// The system prompt stays at the front of `messages`; the engine sees
		// the conversation after it.
		const systemMessage =
			messages[0]?.role === 'system' ? messages[0] : undefined;
		const history = () => (systemMessage ? messages.slice(1) : messages);

		// Captured before each request so a concurrent parent-model change
		// cannot misattribute the provider's usage to another model.
		let provider = 'unknown';
		let model = 'unknown';
		let finalAnswer = '';

		const recordResponseUsage = (response: LLMChatResponse) => {
			if (onApiCallComplete && hasReportedUsage(response.usage)) {
				const providerConfig = client.getProviderConfig();
				const {baseURL} = providerConfig.config;
				onApiCallComplete({
					provider,
					model,
					inputTokens: response.usage.inputTokens,
					outputTokens: response.usage.outputTokens,
					totalTokens: response.usage.totalTokens,
					...(response.usage.cacheReadTokens !== undefined && {
						cacheReadTokens: response.usage.cacheReadTokens,
					}),
					...(response.usage.cacheWriteTokens !== undefined && {
						cacheWriteTokens: response.usage.cacheWriteTokens,
					}),
					...(baseURL !== undefined && {baseURL}),
					pricingOverride: providerConfig.pricing?.[model],
					timestamp: Date.now(),
				});
			}
		};

		const result = await runTurnEngine<never>({
			client,
			signal: signal ?? new AbortController().signal,
			// The last allowed turn offers no tools and asks for a final answer,
			// so a subagent that keeps calling tools still hands something back.
			maxTurns: getSubagentMaxTurns(),
			// The `nanocoder.retries` caps the other headless loops apply: there
			// is nobody to ask inside a delegated run, so a stuck subagent stops
			// with an error naming the setting.
			retryLimits: getRetryLimits(),
			sessionId: executionContext?.sessionId,
			// Reasoning streamed as plain text is not part of the answer.
			policy: {stripThinkTags: true},
			// A delegated run starts marked when the parent had read outside
			// text: the task string it was handed was written by a model looking
			// at that text, so delegation must not clear the escalation.
			initialExternalContentTouched:
				executionContext?.externalContentTouched ?? false,
			adapter: {
				history: {
					get: history,
					set: next => {
						messages.splice(
							0,
							messages.length,
							...(systemMessage ? [systemMessage] : []),
							...next,
						);
					},
				},
				getSystemMessage: () => systemMessage,
				// Delegated work gets the nested rules it discovers itself, not
				// just the ones the parent found before spawning it.
				getTurnContextSections: () => {
					if (!includeAgentsMd) return [];
					const section = getNestedAgentsMdSection();
					return section ? [section] : [];
				},
				prepareTurn: async context => {
					iterations++;

					// Read the mark here, not only when tools run: a run whose
					// last tool batch read a page may finish with a plain answer,
					// and that iteration still has the frame in view.
					sawExternalContent =
						sawExternalContent || context.externalContent.inContext;

					// Yield to event loop so Ink can render current state
					emitProgress('running');
					await new Promise(resolve => setTimeout(resolve, 50));

					provider = client.getProviderConfig().name || 'unknown';
					model = client.getCurrentModel() || 'unknown';
					return {
						tools,
						availableNames: Object.keys(tools),
						modeOverrides: {
							nonInteractiveMode: false,
							nonInteractiveAlwaysAllow: [],
							nativeToolsDisabled: toolMode !== 'native',
						},
					};
				},
				beginModelCall: () => ({
					callbacks: {
						onToken: token => {
							totalTokens++;
							if (agentId) {
								streamingText += token;
								updateSubagentSessionStreaming(
									agentId,
									streamingText,
									streamingReasoning,
								);
							}
							updateLiveTokenCount();
						},
						onReasoningToken: token => {
							totalTokens++;
							if (agentId) {
								streamingReasoning += token;
								updateSubagentSessionStreaming(
									agentId,
									streamingText,
									streamingReasoning,
								);
							}
							updateLiveTokenCount();
						},
					},
					reasoning: () => undefined,
				}),
				onModelResponse: response => {
					recordResponseUsage(response);

					const responseContent = response.choices?.[0]?.message.content || '';
					if (responseContent.trim()) {
						assistantTranscript.push(responseContent);
					}
				},
				onSummaryResponse: recordResponseUsage,
				// Every call goes to executeToolCall, which refuses a tool this
				// subagent cannot use with its own message.
				partitionToolCalls: toolCalls => ({
					validToolCalls: toolCalls,
					rejectedToolCalls: [],
					errorResults: [],
				}),
				onAssistantTurn: ({toolCalls}) => {
					// Count tokens from tool call arguments
					for (const tc of toolCalls) {
						const argStr =
							typeof tc.function.arguments === 'string'
								? tc.function.arguments
								: JSON.stringify(tc.function.arguments);
						totalTokens += estimateTokens(argStr);
					}
				},
				onTurnRecorded: () => {
					if (agentId) {
						streamingText = '';
						streamingReasoning = '';
						updateSubagentSessionStreaming(
							agentId,
							streamingText,
							streamingReasoning,
						);
						updateSubagentSessionMessages(agentId, messages);
					}
				},
				onFinalAnswer: ({content}) => {
					finalAnswer = content;
					return {kind: 'finish'};
				},
				// Execute each tool call — yield between each so Ink can render
				executeTools: async (toolCalls, context) => {
					sawExternalContent =
						sawExternalContent || context.externalContent.inContext;
					const results: ToolResult[] = [];
					for (const toolCall of toolCalls) {
						// Check for cancellation before each tool call
						if (signal?.aborted) {
							emitProgress('error');
							throw new Error('Aborted');
						}

						const toolName = toolCall.function.name;
						totalToolCalls++;
						appendSubagentTool(agentId, toolName);
						emitProgress('tool_call', toolName);
						await new Promise(resolve => setTimeout(resolve, 50));

						const toolResult = await serialExploreStep(() =>
							runWithReadContentScope(agentId ?? 'subagent', () =>
								this.executeToolCall(
									toolName,
									toolCall.function.arguments,
									// Scoped to this subagent: the model names its own calls
									// (`call_1`), so two subagents would otherwise share ids
									// on the client.
									agentId ? `${agentId}:${toolCall.id}` : toolCall.id,
									config,
									signal,
									{...executionContext, subagentRunId: agentId},
									alwaysAllow,
									toolCall.argumentsError,
									// Inherited from the parent, or found in this run's own
									// view: either way the approval rule sees it.
									context.externalContent.inContext,
								),
							),
						);

						// Count tokens from tool results
						totalTokens += estimateTokens(toolResult.content);

						// A subagent runs its own loop instead of going through
						// processToolUse, so the source travels out of the call with
						// the content; `executeToolCall` has already merged the tool's
						// declaration with anything the handler declared per call.
						results.push({
							role: 'tool',
							content: toolResult.content,
							// Read by the engine's repeated-failure guard.
							...(toolResult.isError ? {isError: true} : {}),
							...(toolResult.images ? {images: toolResult.images} : {}),
							...(toolResult.externalSource
								? {externalSource: toolResult.externalSource}
								: {}),
							tool_call_id: toolCall.id,
							name: toolName,
						});
						if (agentId) {
							updateSubagentSessionMessages(agentId, [...messages, ...results]);
						}

						emitProgress('running', toolName);
						await new Promise(resolve => setTimeout(resolve, 50));
					}
					return {kind: 'continue', results};
				},
			},
		});

		switch (result.kind) {
			case 'completed':
				emitProgress('complete');
				return {
					output: finalAnswer,
					externalContentTouched: sawExternalContent,
				};
			// A reply with no choices failed the request; the parent gets an
			// error rather than an empty answer it would read as success.
			case 'no-response':
				emitProgress('error');
				throw new Error(NO_RESPONSE_MESSAGE);
			case 'aborted':
				// A request the abort cut short throws what the client threw.
				if (result.error !== undefined) {
					throw result.error;
				}
				emitProgress('error');
				throw new Error('Aborted');
			case 'model-error':
				throw result.error;
			// A retry guard gave up (repeated calls, empty or malformed turns).
			case 'guard-stop':
				emitProgress('error');
				throw new SubagentLoopStopError(
					result.message,
					assistantTranscript.join('\n\n'),
				);
			// The final, tool-free turn still came back with tool calls.
			case 'max-turns':
				emitProgress('error');
				throw new SubagentLoopStopError(
					`Subagent reached its turn limit (${result.maxTurns}) without a final answer — stopping (nanocoder.headless.subagentMaxTurns).`,
					assistantTranscript.join('\n\n'),
				);
			// Unreachable: execute() always puts the system prompt first, and
			// executeTools never stops the run.
			case 'no-system-message':
			case 'adapter-stop':
				emitProgress('error');
				throw new Error(`Subagent loop ended unexpectedly (${result.kind})`);
		}
	}

	/**
	 * Check if a tool needs user approval.
	 * Uses the same logic as the main conversation loop.
	 */
	private async needsApprovalForTool(
		toolName: string,
		rawArguments: unknown,
		alwaysAllow?: string[],
		mode: DevelopmentMode = this.currentMode(),
		externalContentTouched = false,
		canAsk = canAskForToolApproval(),
	): Promise<boolean> {
		const toolEntry = this.toolManager.getToolEntry(toolName);
		return resolveToolApproval(toolName, toolEntry, rawArguments, {
			mode,
			alwaysAllow: alwaysAllow ?? getAppConfig().alwaysAllow ?? [],
			externalContent: {
				inContext: externalContentTouched,
				// Without a user to ask, an escalated call would only be denied.
				escalate: canAsk && isUntrustedContentEscalationEnabled(),
			},
			sessionRules: getSessionApprovalRules(),
		});
	}

	/**
	 * Execute a single tool call with permission enforcement, approval, and argument parsing.
	 */
	private async executeToolCall(
		toolName: string,
		rawArguments: unknown,
		toolCallId: string,
		config: SubagentConfigWithSource,
		signal?: AbortSignal,
		executionContext?: Omit<ToolExecutionContext, 'abortSignal'>,
		alwaysAllow?: string[],
		argumentsError?: string,
		externalContentTouched = false,
	): Promise<{
		content: string;
		isError: boolean;
		images?: Message['images'];
		externalSource?: ExternalContentSource;
	}> {
		// One ToolCall object for this call, shared by the approval prompt and
		// the lifecycle gate so runPreToolUseGate can key its once-per-call
		// suppression on it.
		const parsedArgs =
			parseToolArguments<Record<string, unknown>>(rawArguments);
		const toolCall: ToolCall = {
			id: toolCallId,
			function: {
				name: toolName,
				arguments: parsedArgs,
			},
			...(argumentsError !== undefined ? {argumentsError} : {}),
		};

		// A client that takes subagent tool calls (ACP) sees every call, not just
		// the ones needing approval, and each ends with its real outcome. That
		// includes a call refused below, so a hallucinated tool leaves a trace.
		const bridge = getSubagentToolBridge(executionContext?.sessionId);
		await bridge?.begin(toolCall, config.name);
		const finish = async (
			result: {
				content: string;
				images?: Message['images'];
				externalSource?: ExternalContentSource;
			},
			failed: boolean,
		) => {
			await bridge?.end(toolCall, {content: result.content, failed});
			return {...result, isError: failed};
		};

		if (signal?.aborted) {
			return finish({content: 'Error: Execution was cancelled'}, true);
		}

		// Enforce the allow-list at the execution boundary, not just when
		// choosing which tools to offer. `getToolHandler` resolves a handler for
		// every *registered* tool, so a subagent that names a filtered tool
		// anyway — hallucinated, or coaxed there by its own prompt — would
		// otherwise run it. That let a read-only agent like `explore` write
		// files, and let any subagent overwrite the parent session's plan, task
		// list, or walkthrough (subagents run with the parent's session id).
		// Checked against the session's mode as it is now, so a switch to plan
		// mid-run stops a subagent writing.
		if (
			(inExploreBatch() && !builtInReadOnly(this.toolManager, toolName)) ||
			!this.getAvailableToolNames(
				config,
				bridge?.getMode(),
				bridge?.getDisabledTools?.(),
			).includes(toolName)
		) {
			return finish(
				{
					content:
						`Error: Tool '${toolName}' is not available to this subagent. ` +
						'Use only the tools listed in your instructions.',
				},
				true,
			);
		}

		const toolHandler = this.toolManager.getToolHandler(toolName);
		if (!toolHandler) {
			return finish({content: `Error: Tool '${toolName}' not found`}, true);
		}

		// Unparsable arguments arrive as `{}`: answer the call with the parse
		// error rather than run the tool (or ask to approve it) with that
		// placeholder. Checked after the allow-list and handler, so a tool the
		// subagent cannot use is refused for that reason (fixing the JSON would
		// not help), and before anything below reads the placeholder arguments.
		if (toolCall.argumentsError !== undefined) {
			return finish({content: invalidArgumentsResult(toolCall).content}, true);
		}

		// A trust-gated run (verify, daemon CI) must never post to GitHub itself:
		// the harness does that. Enforced here rather than relying on the
		// approval prompt, which `alwaysAllow` or yolo mode would skip.
		if (
			toolName === 'git_pr' &&
			config.trustLevel &&
			!isGitPrCallAllowed(config.trustLevel, parsedArgs)
		) {
			return finish(
				{
					content: `Error: this git_pr action is not permitted at trust level '${config.trustLevel}'. Posting to GitHub is done by the harness.`,
				},
				true,
			);
		}

		// Subagents run their own loop rather than going through processToolUse,
		// so the lifecycle gate has to be applied here too — a policy hook must
		// hold for delegated work as much as for the main conversation. It runs
		// before the approval prompt so a vetoed tool never asks the user to
		// approve something that is about to be refused anyway.
		const gate = await runPreToolUseGate(toolCall, parsedArgs);
		if (gate.blocked) {
			return finish({content: `Error: ${gate.reason}`}, true);
		}

		// Check if this tool needs user approval. A bridge supplies its own
		// session's mode: the executor is shared, so its mode can't be right for
		// every session at once.
		const approvalMode = bridge?.getMode();
		const canAsk = bridge !== undefined || canAskForToolApproval();
		const approvalContext = {
			mode: approvalMode ?? this.currentMode(),
			alwaysAllow: alwaysAllow ?? getAppConfig().alwaysAllow ?? [],
			externalContent: {
				inContext: externalContentTouched,
				escalate: canAsk && isUntrustedContentEscalationEnabled(),
			},
			sessionRules: getSessionApprovalRules(),
		};
		const needsApproval = await this.needsApprovalForTool(
			toolName,
			rawArguments,
			alwaysAllow,
			approvalMode,
			externalContentTouched,
			canAsk,
		);
		if (needsApproval) {
			const vote = await consultPluginPermission(toolName, parsedArgs);
			if (vote.decision === 'deny') {
				return finish({content: `Error: ${vote.reason}`}, true);
			}

			// Names the reason only when the escalation is what raised this
			// prompt, so a plain approval does not carry a misleading line.
			const escalation = (await escalationExplainsApproval(
				toolName,
				this.toolManager.getToolEntry(toolName),
				rawArguments,
				approvalContext,
			))
				? EXTERNAL_CONTENT_REASON
				: undefined;

			// Pass the turn's signal: without it this await is the one place a
			// subagent cannot be cancelled. `tool-executor` starts a batch of
			// them and joins with `Promise.allSettled`, so one subagent parked
			// on an unanswerable approval kept the whole turn open. On abort
			// the queue settles this with a denial.
			// What the user said when declining, sent back as this call's result.
			let declineNote: string | undefined;
			const decision = bridge
				? await bridge.approve(
						toolCall,
						signal,
						executionContext?.subagentRunId,
						escalation,
					)
				: await (async () => {
						const answer = toApprovalDecision(
							await signalToolApproval(
								{
									toolCall,
									subagentName: config.name,
									reason: escalation,
								},
								signal,
							),
						);
						if (answer.kind === 'decline') {
							declineNote = answer.note;
							return 'denied' as const;
						}
						// A turn that died while the prompt was up keeps no approval.
						if (answer.kind === 'approve-session' && !signal?.aborted) {
							addSessionApprovalRule(answer.rule);
						}
						return 'approved' as const;
					})();

			if (decision !== 'approved') {
				return finish(
					{
						content:
							decision === 'cancelled'
								? 'Tool execution was cancelled by the user.'
								: declineNote
									? declinedWithNoteText(declineNote)
									: 'Tool execution was denied by the user.',
					},
					true,
				);
			}
		}

		const declaredSource = externalSourceFor(
			this.toolManager?.getToolEntry?.(toolName)?.externalSource,
			parsedArgs,
		);
		try {
			const result = await toolHandler(parsedArgs, {
				...executionContext,
				toolCallId,
				abortSignal: signal,
				// The nested run's own state, not the parent's: a subagent that
				// has not read outside text must not hand a stale mark to the
				// agent tool it calls.
				externalContentTouched,
			});
			// Subagents converse in text, so collapse structured output to its
			// text representation.
			const content =
				typeof result === 'string'
					? result
					: (result.llmContent ?? JSON.stringify(result));
			const images =
				typeof result === 'object' &&
				result !== null &&
				'images' in result &&
				Array.isArray(result.images)
					? result.images
					: undefined;
			// A handler may declare that this particular answer came from outside
			// even though the tool is not an external source - `agent` does this
			// when the subagent it called read a page. That declaration has to
			// survive this boundary, or a nested delegation would launder it: the
			// depth-1 run would hand the parent an unmarked summary.
			const externalSource =
				typeof result === 'object' &&
				result !== null &&
				'externalSource' in result &&
				result.externalSource !== undefined
					? result.externalSource
					: declaredSource;
			// Formatters run on a successful write, before post-tool-use, as in
			// processToolUse. Bounded here with the frame's size in mind, for the
			// same reason: the frame is added later and must not push the result
			// past the cap, and one truncation keeps the elision marker honest.
			const truncated = boundedToolResult(content, toolName, externalSource);
			// Failure is either a structured isError or, for the many tools that
			// return plain text, an "Error..." message - as the top-level ACP path
			// reads it.
			const failed =
				(typeof result !== 'string' &&
					'isError' in result &&
					!!result.isError) ||
				content.startsWith('Error');
			if (!failed) {
				noteAgentsMdAccessForTool(toolName, parsedArgs);
			}
			const formatted = failed
				? truncated
				: await formatWrittenFile(toolName, parsedArgs, truncated);
			const withHooks = await appendPostToolUseOutput(
				toolName,
				parsedArgs,
				formatted,
			);
			// After the hooks, so a formatter hook's rewrite is committed too.
			const commitNote = failed
				? null
				: await maybeAutoCommit(toolName, parsedArgs);
			return finish(
				{
					content: commitNote ? `${withHooks}\n\n${commitNote}` : withHooks,
					...(images && images.length > 0 ? {images} : {}),
					...(externalSource ? {externalSource} : {}),
				},
				failed,
			);
		} catch (error) {
			// Handler validation failures surface here too (the handler is
			// validated), formatted with any structured detail. post-tool-use
			// still fires: a failed delegated call is exactly what an audit-log
			// hook needs to see, and dropping it would make this surface disagree
			// with processToolUse.
			return finish(
				{
					content: await appendPostToolUseOutput(
						toolName,
						parsedArgs,
						boundedToolResult(
							toolErrorToContent(error),
							toolName,
							declaredSource,
						),
					),
					...(declaredSource ? {externalSource: declaredSource} : {}),
				},
				true,
			);
		}
	}
}
