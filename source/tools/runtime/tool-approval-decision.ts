import type {SessionApprovalRule} from '@/tools/runtime/session-approval-rules';

/** The user's answer to one approval prompt. */
export type ToolApprovalDecision =
	| {kind: 'approve'}
	/** Approve, and skip the prompt for calls `rule` covers until the session resets. */
	| {kind: 'approve-session'; rule: SessionApprovalRule}
	| {kind: 'decline'};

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
