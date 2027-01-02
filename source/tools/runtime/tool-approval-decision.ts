import type {SessionApprovalRule} from '@/tools/runtime/session-approval-rules';

/** The user's answer to one approval prompt. */
export type ToolApprovalDecision =
	| {kind: 'approve'}
	/** Approve, and skip the prompt for calls `rule` covers until the session resets. */
	| {kind: 'approve-session'; rule: SessionApprovalRule}
	/** Decline. With a note, the note goes back to the model as this call's result. */
	| {kind: 'decline'; note?: string};

/**
 * What an approval slot resolves with. `true` and `false` stay valid and mean
 * "approve once" and "decline": the slots' own fallbacks (no handler, an
 * abandoned request) answer `false`, and plain yes/no handlers keep working.
 */
export type ToolApprovalAnswer = boolean | ToolApprovalDecision;

export function toApprovalDecision(
	answer: ToolApprovalAnswer,
): ToolApprovalDecision {
	if (answer === true) return {kind: 'approve'};
	if (answer === false) return {kind: 'decline'};
	return answer;
}

/** Longest note sent to the model; the rest is cut and marked. */
const MAX_DECLINE_NOTE_LENGTH = 2000;

/** The note to send, trimmed and capped, or undefined when there is none. */
export function normalizeDeclineNote(
	note: string | undefined,
): string | undefined {
	const trimmed = note?.trim();
	if (!trimmed) return undefined;
	return trimmed.length > MAX_DECLINE_NOTE_LENGTH
		? `${trimmed.slice(0, MAX_DECLINE_NOTE_LENGTH)}…`
		: trimmed;
}
