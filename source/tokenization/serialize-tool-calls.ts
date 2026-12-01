import type {ToolCall} from '@/types/core';

/**
 * Serialize a message's `tool_calls` for token counting and cache keying.
 * Returns an empty string when absent or empty so ordinary messages incur
 * zero extra token or serialization overhead.
 */
export function serializeToolCalls(toolCalls?: ToolCall[]): string {
	if (!toolCalls || toolCalls.length === 0) {
		return '';
	}

	try {
		return JSON.stringify(toolCalls);
	} catch {
		return '';
	}
}
