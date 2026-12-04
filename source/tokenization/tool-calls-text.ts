import type {Message} from '@/types/core';

/**
 * Text of a message's tool calls as the model sees them (function name and
 * arguments), so tokenizers count it. An assistant turn that only calls tools
 * has empty content but can carry a whole file in its arguments.
 */
export function toolCallsText(message: Message): string {
	if (!message.tool_calls?.length) return '';
	return message.tool_calls
		.map(call => call.function.name + JSON.stringify(call.function.arguments))
		.join('\n');
}
