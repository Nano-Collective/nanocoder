import {MAX_SESSION_NAME_LENGTH} from '@/constants';
import type {Message} from '@/types/core';

/**
 * Whether `messages` begins with every message of `prefix`. Compared as saved
 * JSON, because one side usually comes from memory and the other from disk.
 */
export function startsWithMessages(
	messages: readonly Message[],
	prefix: readonly Message[],
): boolean {
	return (
		prefix.length <= messages.length &&
		prefix.every(
			(message, index) =>
				message === messages[index] ||
				JSON.stringify(message) === JSON.stringify(messages[index]),
		)
	);
}

/** The title of a copy of a session, as `/fork` words it. */
export function forkTitle(title: string): string {
	return `${title} (fork)`.slice(0, MAX_SESSION_NAME_LENGTH);
}
