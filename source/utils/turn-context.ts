import type {Message} from '@/types/core';

/**
 * Per-turn context carried inside the user's own message (#1574).
 *
 * Skills matched for a request and memories recalled for it used to be
 * appended to the system prompt, which made the system block — the part every
 * chat template renders ahead of the tool schemas and the whole conversation —
 * differ on every turn. Local backends only reuse their KV cache for the
 * byte-identical prefix of a request, so that cost a full prefill each turn.
 *
 * Carrying the block at the end of the user message instead keeps the system
 * block stable for the session and leaves history append-only: nothing already
 * sent is ever rewritten, so a turn only adds to the cached prefix. It is
 * appended rather than prepended because every history predicate in the
 * codebase matches on `content.startsWith(...)` (see `isAutoDiagnosticsMessage`,
 * `isInternalWalkthroughMessage`) and session titles derive from the opening of
 * the first user message.
 */

const TURN_CONTEXT_OPEN_TAG = '<turn-context>';
const TURN_CONTEXT_CLOSE_TAG = '</turn-context>';

const BLOCK_SEPARATOR_OPEN = `\n\n${TURN_CONTEXT_OPEN_TAG}`;

/**
 * Append the turn's context sections to the user's message.
 *
 * Returns `message` untouched when there is nothing to add, so a turn with no
 * relevant skills and no recalled memories is byte-identical to one built
 * before this existed.
 */
export function appendTurnContext(
	message: string,
	sections: readonly (string | undefined | null)[],
): string {
	const present = sections
		.map(section => section?.trim())
		.filter((section): section is string => !!section);
	if (present.length === 0) {
		return message;
	}
	const body = present.join('\n\n');
	const block = `${TURN_CONTEXT_OPEN_TAG}\n${body}\n${TURN_CONTEXT_CLOSE_TAG}`;
	// An empty user message (an image-only turn) must not gain a leading blank
	// line, which would otherwise shift every byte of the block.
	return message ? `${message}\n\n${block}` : block;
}

/**
 * Strip context blocks, leaving the text the user actually typed.
 *
 * Used for display (replayed history, exports, the ACP timeline) and before
 * anything re-reads a stored message as if it were user input: re-submitting
 * it raw would both double-wrap the block and search for skills using the
 * previous turn's context as part of the query.
 *
 * Only a block at the very end of the message, set off by the blank line
 * `appendTurnContext` writes, is removed. A tag the user typed or pasted
 * earlier in their own text is their text and is left alone.
 *
 * The stored and re-sent content keeps its block: that is what preserves the
 * cache.
 */
export function stripTurnContext(content: string): string {
	if (!content.includes(TURN_CONTEXT_OPEN_TAG)) {
		return content;
	}
	let current = content;
	for (;;) {
		const next = stripTrailingBlock(current);
		if (next === null) {
			return current === content ? content : current.trimEnd();
		}
		current = next;
	}
}

function stripTrailingBlock(content: string): string | null {
	const text = content.trimEnd();
	if (text.endsWith(TURN_CONTEXT_CLOSE_TAG)) {
		const body = text.slice(0, -TURN_CONTEXT_CLOSE_TAG.length);
		const start = body.lastIndexOf(`${BLOCK_SEPARATOR_OPEN}\n`);
		if (start >= 0) {
			return body.slice(0, start);
		}
		return body.startsWith(`${TURN_CONTEXT_OPEN_TAG}\n`) ? '' : null;
	}

	// Mechanical compaction can cut a stored block short, leaving an opening
	// tag with no close.
	const start = text.lastIndexOf(BLOCK_SEPARATOR_OPEN);
	if (start >= 0) {
		const rest = text.slice(start + BLOCK_SEPARATOR_OPEN.length);
		if (
			(rest === '' || rest.startsWith('\n')) &&
			!rest.includes(TURN_CONTEXT_CLOSE_TAG)
		) {
			return text.slice(0, start);
		}
		return null;
	}
	const bareStart = text.startsWith(TURN_CONTEXT_OPEN_TAG);
	if (bareStart) {
		const rest = text.slice(TURN_CONTEXT_OPEN_TAG.length);
		if (
			(rest === '' || rest.startsWith('\n')) &&
			!rest.includes(TURN_CONTEXT_CLOSE_TAG)
		) {
			return '';
		}
	}
	return null;
}

const HOOK_CONTEXT_OPEN_TAG = '<hook-context>\n';
const HOOK_CONTEXT_CLOSE = '\n</hook-context>\n\n';

/**
 * Strip the `<hook-context>` blocks a prompt gate prepends (session-start
 * context and `user-prompt-submit` stdout). Only blocks at the very start of
 * the message are removed, so a tag the user typed later in their text stays.
 *
 * Used before a stored user turn is re-submitted (`/retry`), so the hook sees
 * only what the user typed and its own earlier output is not stacked again.
 */
export function stripHookContext(content: string): string {
	let current = content;
	while (current.startsWith(HOOK_CONTEXT_OPEN_TAG)) {
		const end = current.indexOf(HOOK_CONTEXT_CLOSE);
		if (end < 0) break;
		current = current.slice(end + HOOK_CONTEXT_CLOSE.length);
	}
	return current;
}

/**
 * Re-state a turn-context section after compaction rewrote history (#1574).
 *
 * Compaction strips these blocks from the stretch it rewrites, which is right
 * for per-request context — the skills and memories were chosen for a request
 * the model has already acted on. It is wrong for anything that is *live
 * state*, such as the active mode and the active plan: under
 * `nanocoder.promptLanes` both live here instead of in the system prompt, so
 * stripping them mid-turn leaves the model with no statement of the mode it is
 * in while the tools it may not use are still offered, and no plan to work
 * from.
 *
 * The section is re-attached to the last user message rather than preserved
 * where it was, because the mode is only true *now*: an old block names
 * whatever mode that turn ran in, and keeping several would leave history
 * contradicting itself. Attaching to an existing message also keeps the
 * assistant/tool-result pairing intact, and costs nothing — compaction has
 * already broken the prefix over this range.
 *
 * Returns `messages` untouched when there is no section to state, when no user message
 * is there to carry it, or when the last one still has its own block — the
 * mode is already stated in that case, and a second copy would only repeat it.
 */
export function restateTurnContext(
	messages: readonly Message[],
	sections: readonly (string | undefined | null)[],
): Message[] {
	const list = [...messages];
	if (!sections.some(section => section?.trim())) {
		return list;
	}
	for (let i = list.length - 1; i >= 0; i--) {
		const msg = list[i];
		if (msg.role !== 'user') continue;
		const content = msg.content || '';
		// Compaction leaves the most recent messages untouched, so this one may
		// still carry the block the turn built. It already states the mode;
		// appending would state it twice, and again on every later compaction in
		// the same turn.
		if (stripTurnContext(content) !== content) {
			return list;
		}
		list[i] = {
			...msg,
			content: appendTurnContext(content, sections),
		};
		return list;
	}
	return list;
}
