import {
	type Tool as AISDKTool,
	asSchema,
	type JSONValue,
	jsonSchema,
	tool,
} from 'ai';
import React from 'react';
import type {ToolManager} from '@/tools/tool-manager';
import type {
	AIProviderConfig,
	CompressionMode,
	ModelPricingConfig,
} from '@/types/config';
import type {ResponseUsage} from '@/types/usage';

export {asSchema, jsonSchema, tool};

// Type for AI SDK tools (return type of tool() function)
// Tool<PARAMETERS, RESULT> is AI SDK's actual tool type
// We use 'any' for generics since we don't auto-execute tools (human-in-the-loop)
// biome-ignore lint/suspicious/noExplicitAny: Dynamic typing required
export type AISDKCoreTool = AISDKTool<any, any>;

export type ToolApprovalPolicy =
	| boolean
	// biome-ignore lint/suspicious/noExplicitAny: tool args are schema-validated per tool
	| ((args: any, mode: DevelopmentMode) => boolean | Promise<boolean>);

export interface ImageAttachment {
	data: string;
	mediaType: string;
	source?: string;
}

export interface Message {
	role: 'user' | 'assistant' | 'system' | 'tool';
	/** Stable id on a user message, so `/rewind` can find it after compaction. */
	id?: string;
	content: string;
	tool_calls?: ToolCall[];
	tool_call_id?: string;
	name?: string;
	reasoning?: string;
	structuredContent?: JSONValue;
	images?: ImageAttachment[];
	/**
	 * Set on a framed external result that also carries images: the provider
	 * converter appends this after the image parts, so the frame encloses the
	 * images instead of leaving them as trusted siblings.
	 */
	externalFrameClose?: string;
	durationMs?: number;
	/** When the message was sent or finished, in epoch milliseconds. */
	sentAt?: number;
	outcome?: 'completed' | 'cancelled' | 'failed';
	/** A harness-authored user-role message that still goes to the model. */
	synthetic?: boolean;
	/**
	 * Harness-authored chrome: rendered in chat and persisted with session
	 * history, but filtered out of the provider payload (see
	 * `convertToModelMessages`) so the model is never handed nanocoder's own
	 * UI text as its past output.
	 *
	 * Contract: never set this on a message carrying `tool_calls`. The payload
	 * filter runs before orphan detection, so dropping such a message silently
	 * drops the tool results that answer it.
	 */
	displayOnly?: boolean;
	/**
	 * The strongest compression mode this message's content has already been
	 * reduced to, set by `compressMessages`.
	 *
	 * Compression is not idempotent: a tool result it has already summarised
	 * reads, to a second pass, as a short body whose first line is the header
	 * the first pass wrote, so the pass replaces the summary with an echo of
	 * that header and the content is lost. Recording the mode lets a later
	 * compaction skip what is already compressed, and still let a stronger mode
	 * (`/compact --mode aggressive` after an automatic one) reduce it further.
	 *
	 * Persisted with session history, so resuming a session does not re-compress
	 * what an earlier process already did.
	 */
	compacted?: CompressionMode;
	/**
	 * Set on the synthetic `user` message a compaction leaves in place of the
	 * segment it summarised (`llm-summariser.ts`).
	 *
	 * Under `nanocoder.promptLanes` these are the anchor: a later compaction
	 * re-emits them byte-identical and places its own summary after them, so the
	 * prefix survives up to the newest one instead of being rewritten from the
	 * first message every time (#1574).
	 */
	compactionSummary?: boolean;
	/**
	 * Provider-reported usage for the completed ACP prompt that produced this
	 * assistant message. Persisted so clients can restore the response footer
	 * when a saved session is replayed. Older sessions omit this field.
	 */
	responseUsage?: ResponseUsage;
}

export interface ToolCall {
	id: string;
	function: {
		name: string;
		arguments: Record<string, unknown>;
	};
	/**
	 * Set when the model's arguments were not a JSON object, such as text cut
	 * off at the output-token limit. `arguments` is then `{}`, so the broken
	 * text is never run or replayed. The call must not be run: it is answered
	 * with this error so the model can retry.
	 */
	argumentsError?: string;
}

/**
 * Where a tool's output comes from when it is not this machine: the web tools,
 * page automation, or any tool an MCP server exposes. Local file, shell and LSP
 * tools belong to the workspace and are not external content.
 *
 * The kind is a classification, not a trust level: every kind is treated the
 * same way (see `@/tools/runtime/external-content`), it only decides the label
 * the model sees and the source named in a confirmation prompt.
 */
export type ExternalContentKind =
	| 'web'
	| 'search'
	| 'browser'
	| 'mcp'
	| 'subagent';

/**
 * What a tool *is*, declared once where the tool is registered. The approval
 * policy reads it to know which calls reach outside the workspace, and the
 * message builder reads it to frame the result for the model.
 */
export interface ExternalToolSource {
	kind: ExternalContentKind;
	/**
	 * Argument that carries the address a call reads (`fetch_url`'s `url`).
	 * Copied onto the result so the frame can name what was read.
	 */
	urlArg?: string;
	/** MCP server owning the tool. */
	server?: string;
	/**
	 * The text is tool metadata the model gets from any connected server, not
	 * something a call read. It is framed, but does not escalate approvals.
	 */
	catalog?: boolean;
}

/**
 * What one result *carries*, resolved at execution time from the tool's
 * declaration plus the arguments of the call. Present exactly when the model
 * is about to read text this machine did not produce.
 */
export interface ExternalContentSource {
	kind: ExternalContentKind;
	url?: string;
	server?: string;
	catalog?: boolean;
}

export interface ToolResult {
	tool_call_id: string;
	role: 'tool';
	name: string;
	content: string;
	structuredContent?: JSONValue;
	/** Raw base64. Sent as image parts, not copied into `content`. */
	images?: ImageAttachment[];
	isError?: boolean;
	/**
	 * Set when this result came from outside the workspace. The message written
	 * to history is then wrapped in an `<external_content>` frame; an unmarked
	 * result is written through unchanged.
	 */
	externalSource?: ExternalContentSource;
}

export interface ToolParameterSchema {
	type?: string;
	description?: string;
	[key: string]: unknown;
}

export interface Tool {
	type: 'function';
	function: {
		name: string;
		description: string;
		parameters: {
			type: 'object';
			properties: Record<string, ToolParameterSchema>;
			required: string[];
		};
	};
}

export interface StructuredToolOutput {
	llmContent: string;
	structured?: JSONValue;
	/**
	 * Set by a handler whose output came from outside the workspace *for this
	 * call*, where the tool itself is not an external source. `agent` uses it:
	 * a subagent that read a page returns a summary written by a model that was
	 * looking at that page, so the parent must see it framed and marked.
	 */
	externalSource?: ExternalContentSource;
	/**
	 * Set by a handler whose run failed without throwing - a shell command that
	 * exited non-zero, say - so the result carries the failure instead of every
	 * caller re-deriving it from the text.
	 */
	isError?: boolean;
}

export interface VisualToolOutput {
	llmContent: string;
	images: ImageAttachment[];
	/** Same failure flag as `StructuredToolOutput`. A throw still becomes `isError` in the catch path. */
	isError?: boolean;
}

export type ToolExecuteResult =
	| string
	| StructuredToolOutput
	| VisualToolOutput;

export interface ToolExecutionContext {
	abortSignal?: AbortSignal;
	sessionId?: string;
	workingDirectory?: string;
	/**
	 * The tools this call runs against, when they are not the process-wide set:
	 * an ACP session with MCP servers of its own. A subagent it starts uses the
	 * same ones.
	 */
	toolManager?: ToolManager;
	/** The call being executed, so a subagent it starts can name its parent call. */
	toolCallId?: string;
	/**
	 * Set by the interactive loop for a prompt's turn. Its presence turns on
	 * per-tool timeline capture, so `/rewind` can restore exactly the files the
	 * agent touched instead of every file that was dirty.
	 */
	turnId?: string;
	/** History length when the turn's tool calls started, for timeline meta. */
	timelineMessageIndex?: number;
	/** Set for a subagent's own tool calls: the run executing them. */
	subagentRunId?: string;
	/**
	 * Whether the model has read text from outside the workspace this run. Read
	 * by tools that start something of their own - `agent` hands it to the
	 * subagent, so delegated work inherits the escalation instead of laundering
	 * it away.
	 */
	externalContentTouched?: boolean;
	/**
	 * The client the call's turn runs on, when it is not the process-wide one:
	 * an ACP session that picked its own model. Auto-commit writes its message
	 * with it.
	 */
	client?: LLMClient;
}

export type ToolHandler = (
	// biome-ignore lint/suspicious/noExplicitAny: Dynamic typing required -- Tool arguments are dynamically typed
	input: any,
	options?: ToolExecutionContext,
) => Promise<ToolExecuteResult>;

export type ToolFormatter = (
	// biome-ignore lint/suspicious/noExplicitAny: Dynamic typing required -- Tool arguments are dynamically typed
	args: any,
	result?: string,
) =>
	| string
	| Promise<string>
	| React.ReactElement
	| Promise<React.ReactElement>;

export interface ValidationErrorDetail {
	path?: string;
	expected?: string;
	received?: string;
	message?: string;
}

export type ToolValidationResult =
	| {valid: true}
	| {valid: false; error: string; details?: ValidationErrorDetail[]};

export type ToolValidator = (
	// biome-ignore lint/suspicious/noExplicitAny: Dynamic typing required -- Tool arguments are dynamically typed
	args: any,
) => Promise<ToolValidationResult>;

export type StreamingFormatter = (
	// biome-ignore lint/suspicious/noExplicitAny: Dynamic typing required -- Tool arguments are dynamically typed
	args: any,
	executionId: string,
) => React.ReactElement;

export interface NanocoderToolExport {
	name: string;
	tool: AISDKCoreTool;
	formatter?: ToolFormatter;
	streamingFormatter?: StreamingFormatter;
	validator?: ToolValidator;
	readOnly?: boolean;
	approval?: ToolApprovalPolicy;
	/** Set for tools whose output comes from outside the workspace. */
	externalSource?: ExternalToolSource;
	/** Opt out of external-content approval escalation (benign state tools). */
	escalateWithExternalContent?: boolean;
}

/**
 * Where a registered tool came from. The registry orders the tools it offers
 * by this, so the schema array a request carries does not depend on the order
 * things happened to register in (#1574): MCP servers connect in parallel and
 * custom tools arrive in readdir order, neither of which is stable between
 * sessions. Built-ins keep their authored order; every other group is sorted
 * by name. An entry without a source counts as a built-in.
 */
export type ToolSource = 'builtin' | 'custom' | 'skill' | 'mcp';

export interface ToolEntry {
	name: string;
	tool: AISDKCoreTool;
	handler: ToolHandler;
	formatter?: ToolFormatter;
	streamingFormatter?: StreamingFormatter;
	validator?: ToolValidator;
	readOnly?: boolean;
	approval?: ToolApprovalPolicy;
	/** Set for tools whose output comes from outside the workspace. */
	externalSource?: ExternalToolSource;
	/**
	 * Whether a page in context should make this call ask for confirmation.
	 * Defaults to true for tools that are not read-only and do not declare
	 * `approval: false`; benign state tools set it to false explicitly.
	 */
	escalateWithExternalContent?: boolean;
	ownerSkill?: string;
	scoped?: boolean;
	source?: ToolSource;
}

interface LLMMessage {
	role: 'assistant';
	content: string;
	tool_calls?: ToolCall[];
	reasoning?: string;
}

export interface ApiUsage {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	/** Cached input tokens read from the provider cache. */
	cacheReadTokens?: number;
	/** Input tokens written to the provider cache. */
	cacheWriteTokens?: number;
}

export interface ApiUsageSnapshot extends ApiUsage {
	atMessageCount: number;
}

/**
 * Per-call usage record accumulated across a session. Each entry corresponds
 * to one API (model) invocation and carries the provider/model active at the
 * time, so the /usage command can compute accurate per-provider costs from
 * real provider-reported token counts rather than client-side estimates.
 */
export interface ApiCallRecord {
	provider: string;
	model: string;
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	/** Provider base URL at call time; a local one (Ollama, LM Studio) is never priced. */
	baseURL?: string;
	/** Configured per-model rates captured at call time for accurate session totals. */
	pricingOverride?: ModelPricingConfig;
	timestamp: number;
}

/**
 * Provenance of a displayed context figure:
 * - `api`: fully provider-reported (the snapshot covers the whole conversation,
 *   or the estimated tail is too small to move the rounded percentage).
 * - `api+estimate`: anchored on the provider-reported total, with a client-side
 *   estimate added for the messages appended since the snapshot.
 * - `estimate`: fully client-side (no usable API report yet).
 */
export type ContextSource = 'api' | 'api+estimate' | 'estimate';

/**
 * Why the provider stopped generating, as reported by the AI SDK.
 *
 * `length` is the load-bearing one: it means the response was cut off at the
 * output-token limit, so what came back is a fragment rather than a finished
 * turn. A fragment with no tool calls is indistinguishable from a model that
 * simply finished talking unless the caller checks this, which is why it is
 * carried out of the client rather than only logged.
 */
export type LLMFinishReason =
	| 'stop'
	| 'length'
	| 'content-filter'
	| 'tool-calls'
	| 'error'
	| 'other'
	| 'unknown';

export interface LLMChatResponse {
	choices: Array<{
		message: LLMMessage;
	}>;
	toolsDisabled?: boolean;
	usage?: ApiUsage;
	// Absent when the provider did not report one (e.g. the streamed-fallback
	// path after a no-output error). Treat absence as "not truncated".
	finishReason?: LLMFinishReason;
}

export interface StreamCallbacks {
	onToken?: (token: string) => void;
	onReasoningToken?: (token: string) => void;
	onToolCall?: (toolCall: ToolCall) => void;
	onFinish?: () => void;
	onPrivacyEvent?: (scrubbedDelta: number) => void;
}

export interface ModeOverrides {
	nonInteractiveMode: boolean;
	nonInteractiveAlwaysAllow: string[];
	modelParameters?: import('@/types/config').ModelParameters;
	privacySessionMapRef?: import('react').MutableRefObject<
		Record<string, string>
	>;
	privacyEnabled?: boolean;
	/**
	 * Tune's tool mode is XML or JSON: the caller's system prompt carries the
	 * tool definitions as text, so native tools must not be sent as well.
	 */
	nativeToolsDisabled?: boolean;
	/**
	 * Which text format the caller embedded tool definitions in. Chat uses it
	 * when it has to add definitions itself (after a native-tool rejection)
	 * and to decide whether the JSON fallback can use structured output.
	 * Defaults to XML when unset.
	 */
	fallbackToolFormat?: 'xml' | 'json';
}

export interface LLMClient {
	getCurrentModel(): string;
	setModel(model: string): void;
	getContextSize(): number;
	getAvailableModels(): Promise<string[]>;
	getProviderConfig(): AIProviderConfig;
	chat(
		messages: Message[],
		tools: Record<string, AISDKCoreTool>,
		callbacks: StreamCallbacks,
		signal?: AbortSignal,
		modeOverrides?: ModeOverrides,
	): Promise<LLMChatResponse>;
	clearContext(): Promise<void>;
	getTimeout(): number | undefined;
}

export type DevelopmentMode =
	| 'normal'
	| 'auto-accept'
	| 'yolo'
	| 'plan'
	| 'architect'
	| 'headless';

export const DEVELOPMENT_MODE_LABELS: Record<DevelopmentMode, string> = {
	normal: '▶ normal mode on',
	'auto-accept': '⏵⏵ auto-accept mode on',
	yolo: '⏵⏵⏵ yolo mode on',
	plan: '⏸ plan mode on',
	architect: '◈ architect mode on',
	headless: '⏵⏵ headless mode on',
};

export const DEVELOPMENT_MODE_LABELS_NARROW: Record<DevelopmentMode, string> = {
	normal: '▶ normal',
	'auto-accept': '⏵⏵ auto',
	yolo: '⏵⏵⏵ yolo',
	plan: '⏸ plan',
	architect: '◈ architect',
	headless: '⏵⏵ headless',
};

export type ConnectionStatus = 'connected' | 'failed' | 'pending' | 'unhealthy';

export interface MCPConnectionStatus {
	name: string;
	status: ConnectionStatus;
	errorMessage?: string;
}

export interface LSPConnectionStatus {
	name: string;
	status: ConnectionStatus;
	errorMessage?: string;
}

/** Status-bar summary of the live task list, shown while it is collapsed. */
export interface TaskIndicatorInfo {
	totalCount: number;
	completedCount: number;
	/** When > 0 the badge prefix '~' is shown (work in flight). */
	inProgressCount: number;
	isHidden: boolean;
	/** The list changed while collapsed - badge renders in the warning colour. */
	hasUnread: boolean;
}
