import type {
	AgentSideConnection,
	ClientCapabilities,
} from '@agentclientprotocol/sdk';
import {mergeDisabledTools} from '@/acp/acp-capabilities';
import type {ReasoningEffort} from '@/acp/acp-reasoning';
import {getAppConfig} from '@/config/index';
import {SemanticMemoryManager} from '@/memory/semantic-memory-manager';
import {
	createSessionContext,
	type SessionContext,
} from '@/services/session-context';
import {TimelineManager} from '@/services/timeline-manager';
import type {DevelopmentMode, LLMClient, Message} from '@/types/core';

export class AcpSession {
	readonly sessionId: string;
	readonly cwd: string;
	readonly conn: AgentSideConnection;
	readonly clientCapabilities?: ClientCapabilities;
	readonly timeline: TimelineManager;
	/**
	 * Where this session runs: `cwd` from the client, moved by a bash `cd`. Its
	 * requests and turns run inside it, so relative paths, bash, the path
	 * boundary, the system prompt and the project config (agents.config.json,
	 * .mcp.json) follow the session, not the directory the agent was spawned in.
	 */
	readonly context: SessionContext;

	messages: Message[] = [];
	/**
	 * Digest of the messages the session's file held when this copy last read or
	 * wrote it. A different one on disk means another process added turns.
	 */
	savedHistory?: string;
	systemMessage?: Message;
	baseSystemMessage?: Message;
	/** Whether the base prompt carries AGENTS.md; gates the nested layer too. */
	includeAgentsMd = true;
	abortController = new AbortController();
	developmentMode: DevelopmentMode;
	/** Tools the client turned off for this session. Not persisted: the client sends them on every new, load and resume. */
	disabledTools: string[] = [];
	/** True while a prompt turn is being processed. Overlapping calls wait on acquireTurn(). */
	turnActive = false;
	/** Set by session/close. Queued prompts check it before they start. */
	closed = false;
	/** URI of the file currently focused in the editor client (e.g. VS Code). */
	activeFile?: string;
	/**
	 * Provider, model and client this session talks to. They start from the
	 * process default and change only through this session; a client is never
	 * re-pointed at another model, so sessions that began on the same one do not
	 * follow each other.
	 */
	provider = '';
	model = '';
	client?: LLMClient;
	/** The model changed mid-turn: the prompt is rebuilt before the next turn. */
	promptStale = false;
	/**
	 * Tune's aggressive-compact preset for this session's provider, set when its
	 * prompt is built. Kept here, not in the process-wide preset, so one session
	 * switching provider does not change when another session compacts.
	 */
	aggressiveCompact = false;
	/**
	 * Tune's tool mode for this session is XML or JSON, set when its prompt is
	 * built: the prompt carries the tool definitions, so the request must not
	 * send native tools too.
	 */
	nativeToolsDisabled = false;
	/** Reasoning effort the client chose for this session; unset means the provider default. */
	reasoningEffort?: ReasoningEffort;
	/**
	 * Output of this session's `session-start` hooks, until the first prompt
	 * that goes to the model takes it. Kept per session, not in the hook
	 * service's process-wide buffer, since one ACP process hosts many chats.
	 */
	startHookOutput: Promise<string> | null = null;
	private memoryFinder?: SemanticMemoryManager;

	constructor(options: {
		sessionId: string;
		cwd: string;
		conn: AgentSideConnection;
		clientCapabilities?: ClientCapabilities;
		initialMode?: DevelopmentMode;
		context?: SessionContext;
	}) {
		this.sessionId = options.sessionId;
		this.cwd = options.cwd;
		this.conn = options.conn;
		this.clientCapabilities = options.clientCapabilities;
		this.developmentMode = options.initialMode ?? 'auto-accept';
		this.timeline = new TimelineManager(options.cwd, options.sessionId);
		this.context = options.context ?? createSessionContext(options.cwd);
		this.context.sessionId = options.sessionId;
	}

	/**
	 * What this session does not offer or run: the user's disabledTools plus the
	 * client's. With `isKnown`, the client's names that are not known tools are
	 * left out, which is the list to report back as in effect.
	 */
	effectiveDisabledTools(isKnown?: (name: string) => boolean): string[] {
		const requested = isKnown
			? this.disabledTools.filter(isKnown)
			: this.disabledTools;
		return mergeDisabledTools(getAppConfig().disabledTools, requested);
	}

	getMemoryFinder(): SemanticMemoryManager {
		return (this.memoryFinder ??= new SemanticMemoryManager({cwd: this.cwd}));
	}

	cancel(): void {
		this.abortController.abort();
	}

	close(): void {
		this.closed = true;
		this.cancel();
	}

	beginTurn(): void {
		this.abortController = new AbortController();
		this.turnActive = true;
	}

	/**
	 * FIFO lock so a follow-up `prompt()` waits for the in-flight turn instead
	 * of throwing. Overlapping calls used to surface in VS Code as
	 * `RequestError: Internal error`.
	 *
	 * The idle path claims the lock synchronously. `await` always yields, and
	 * a cancel that lands in that gap must abort the controller `beginTurn`
	 * just installed — not the one the next `beginTurn` would replace.
	 */
	private _held = false;
	private _waiters: Array<() => void> = [];

	acquireTurn(): {immediate: boolean; ready: Promise<void>} {
		if (!this._held) {
			this._held = true;
			this.turnActive = true;
			return {immediate: true, ready: Promise.resolve()};
		}
		return {
			immediate: false,
			ready: new Promise(resolve => {
				this._waiters.push(() => {
					this._held = true;
					this.turnActive = true;
					resolve();
				});
			}),
		};
	}

	releaseTurn(): void {
		const next = this._waiters.shift();
		if (next) {
			next();
			return;
		}
		this._held = false;
		this.turnActive = false;
	}
}
