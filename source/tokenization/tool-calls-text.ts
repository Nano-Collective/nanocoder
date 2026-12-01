import type {Message} from '@/types/core';

/**
 * Text of a message's tool calls (function names and arguments), so
 * tokenizers count it. An assistant turn that only calls tools has empty
 * content but can carry a whole file in its arguments.
 */
export function toolCallsText(message: Message): string {
	if (!message.tool_calls?.length) return '';
	return JSON.stringify(message.tool_calls);
}
