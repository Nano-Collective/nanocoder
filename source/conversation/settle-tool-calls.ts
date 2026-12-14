import type {Message} from '@/types/core';

/**
 * Give every tool call of the latest assistant message a result, for a turn
 * that stopped part way through its batch (a throw, an abort, or a call held
 * for approval). History keeps the round-trips that ran, and a stored tool
 * call with no result would have the provider reject every later prompt of
 * the session.
 */
export function settleUnansweredToolCalls(messages: Message[]): Message[] {
	let index = messages.length - 1;
	while (index >= 0 && messages[index].role === 'tool') index--;
	const calls = index >= 0 ? (messages[index].tool_calls ?? []) : [];
	const answered = new Set(
		messages.slice(index + 1).map(message => message.tool_call_id),
	);
	const unanswered = calls.filter(call => !answered.has(call.id));
	if (unanswered.length === 0) return messages;
	return [
		...messages,
		...unanswered.map(call => ({
			role: 'tool' as const,
			tool_call_id: call.id,
			name: call.function.name,
			content:
				'Error: the turn ended before the result of this tool call was recorded.',
		})),
	];
}
