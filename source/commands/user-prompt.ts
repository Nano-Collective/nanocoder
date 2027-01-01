import {isApprovedPlanMessage} from '@/artifacts/approved-plan';
import {isInternalWalkthroughMessage} from '@/artifacts/walkthrough-lifecycle';
import {
	ARCHITECT_REVERT_NOTICE_PREFIX,
	BASH_OUTPUT_PREFIX,
	COMPACTION_RETRY_NOTICE,
} from '@/constants';
import {isCompactionSummary} from '@/conversation/compaction/llm-summariser';
import {isAutoDiagnosticsMessage} from '@/hooks/chat-handler/conversation/auto-diagnostics';
import {isTurnRecoveryNotice} from '@/hooks/chat-handler/utils/headless-retry-guards';
import {isEvidenceRejectionMessage} from '@/services/completion-ledger';
import type {Message} from '@/types/core';

/**
 * True for a user-role message that carries harness output rather than a
 * request: flagged notices, compaction summaries, `!bash` output and the
 * internal follow-ups of a turn. The content checks cover messages that are
 * not flagged, including those in sessions saved before the flags existed.
 */
export function isGeneratedUserMessage(message: Message): boolean {
	return (
		Boolean(message.displayOnly) ||
		Boolean(message.synthetic) ||
		// Legacy shell output is formatted in source/app/utils/app-util.ts.
		message.content.startsWith(BASH_OUTPUT_PREFIX + '\n```\n$ ') ||
		message.content.startsWith(ARCHITECT_REVERT_NOTICE_PREFIX) ||
		message.content === COMPACTION_RETRY_NOTICE ||
		isCompactionSummary(message) ||
		isTurnRecoveryNotice(message.content) ||
		isInternalWalkthroughMessage(message) ||
		isAutoDiagnosticsMessage(message) ||
		isEvidenceRejectionMessage(message)
	);
}

/**
 * True for a prompt the user wrote. Approving a plan also sends a user
 * message, which `/retry` can re-run, but its text was not written by the user.
 */
export function isUserPrompt(message: Message): boolean {
	return (
		message.role === 'user' &&
		!isGeneratedUserMessage(message) &&
		!isApprovedPlanMessage(message)
	);
}
