import type {Message, ToolCall} from '@/types/core';

/**
 * Model turns (assistant messages) at the end of the history whose tool
 * results are never cleared. Counting assistant messages rather than user
 * prompts matters: one long agentic task is a single user prompt, and that is
 * where stale tool output piles up.
 */
export const CLEAR_KEEP_RECENT_TURNS = 6;

/**
 * Results shorter than this are left alone: the stub would save little or
 * nothing, and short results (edit confirmations, status lines) are cheap.
 */
const MIN_CLEARABLE_CHARS = 256;

/**
 * Tools whose results carry state the model cannot get back by re-running
 * the call: the user's answers and the plan / task artifacts.
 */
const NEVER_CLEAR_TOOLS = new Set([
	'ask_user',
	'get_plan',
	'write_plan',
	'update_plan_node',
	'write_tasks',
	'write_walkthrough',
]);

/** Arguments that best identify what a call looked at, in priority order. */
const LABEL_ARGS = ['path', 'command', 'pattern', 'query', 'url'];
const MAX_LABEL_CHARS = 80;

const CLEARED_PREFIX = '[result cleared: ';

/** Whether a tool message body is a stub this pass wrote. */
export function isClearedToolResult(content: string): boolean {
	return content.startsWith(CLEARED_PREFIX) && !content.includes('\n');
}

function isErrorResult(content: string): boolean {
	return /^Error\b/.test(content.trimStart());
}

function callLabel(call: ToolCall | undefined): string {
	const args = call?.function.arguments;
	if (!args) return '';
	for (const key of LABEL_ARGS) {
		const value = args[key];
		if (typeof value === 'string' && value.trim()) {
			const oneLine = value.replace(/\s+/g, ' ').trim();
			return oneLine.length > MAX_LABEL_CHARS
				? ` ${oneLine.slice(0, MAX_LABEL_CHARS - 3)}...`
				: ` ${oneLine}`;
		}
	}
	return '';
}

export interface ToolResultClearing {
	/** The history with old tool bodies replaced by stubs. */
	messages: Message[];
	/** The original tool messages that were cleared, in history order. */
	cleared: Message[];
}

/**
 * Replace the bodies of tool results older than the last `keepRecentTurns`
 * model turns with a one-line stub naming the call, so the conversation and
 * every tool call stay intact while the stale output leaves the context.
 *
 * Stubs keep `role`, `tool_call_id` and `name`, so each tool call still has
 * its result and provider message validation passes. Errors, `ask_user`
 * answers, plan and task artifacts, results already cleared and short
 * results are kept as they are. Pure: the caller decides whether to use the
 * result (and then forgets the cleared reads in the read tracker).
 *
 * Everything eligible is cleared at once, from the oldest end, so a prefix
 * cache breaks once per clearing rather than a little every turn.
 */
export function clearOldToolResults(
	messages: Message[],
	keepRecentTurns: number = CLEAR_KEEP_RECENT_TURNS,
): ToolResultClearing {
	let protectedFrom = messages.length;
	let turns = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role !== 'assistant') continue;
		turns++;
		protectedFrom = i;
		if (turns >= keepRecentTurns) break;
	}
	if (turns < keepRecentTurns) {
		return {messages, cleared: []};
	}

	const calls = new Map<string, ToolCall>();
	for (const message of messages) {
		for (const call of message.tool_calls ?? []) {
			calls.set(call.id, call);
		}
	}

	const cleared: Message[] = [];
	const result = messages.map((message, index) => {
		if (index >= protectedFrom) return message;
		if (message.role !== 'tool' || !message.tool_call_id) return message;
		if (message.displayOnly) return message;
		const call = calls.get(message.tool_call_id);
		const name = message.name ?? call?.function.name ?? 'tool';
		if (NEVER_CLEAR_TOOLS.has(name)) return message;
		const content = message.content;
		if (isClearedToolResult(content) || isErrorResult(content)) return message;
		if (content.length < MIN_CLEARABLE_CHARS && !message.images?.length) {
			return message;
		}

		cleared.push(message);
		const {
			images: _images,
			structuredContent: _structured,
			externalFrameClose: _frameClose,
			...rest
		} = message;
		return {
			...rest,
			name,
			content: `${CLEARED_PREFIX}${name}${callLabel(call)}, ${content.length} chars; re-run to see it again]`,
		};
	});

	return cleared.length > 0 ? {messages: result, cleared} : {messages, cleared};
}
