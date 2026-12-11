/**
 * /approvals: list the "don't ask again this session" grants and revoke them
 * one at a time or all at once, without clearing the conversation.
 */
import {infoMsg, successMsg, warningMsg} from '@/components/message-factory';
import {
	clearSessionApprovalRules,
	formatSessionApprovalRule,
	getSessionApprovalRules,
	revokeSessionApprovalRule,
} from '@/tools/runtime/session-approval-rules';
import type {Command} from '@/types/index';

const USAGE =
	'Usage: /approvals [revoke <number>|revoke all]\n\n' +
	'  /approvals              List what this session approved\n' +
	'  /approvals revoke <n>   Ask again for approval number n\n' +
	'  /approvals revoke all   Ask again for everything';

function listText(): string {
	const rules = getSessionApprovalRules();
	if (rules.length === 0) {
		return (
			'No session approvals.\n\n' +
			'Choose "Yes, and don\'t ask again this session" in an approval prompt to add one.'
		);
	}
	return [
		'Approved for this session:',
		'',
		...rules.map(
			(rule, index) => `  ${index + 1}. ${formatSessionApprovalRule(rule)}`,
		),
		'',
		'Run /approvals revoke <number> to ask again for one, or /approvals revoke all.',
	].join('\n');
}

export const approvalsCommand: Command = {
	name: 'approvals',
	description:
		'List or revoke this session\'s "don\'t ask again" approvals (/approvals, /approvals revoke <n>|all)',
	handler: async (args: string[]) => {
		const [first, target] = args;
		if (!first || first.toLowerCase() === 'list') {
			return infoMsg(listText(), 'approvals-list');
		}
		if (first.toLowerCase() !== 'revoke' || !target) {
			return infoMsg(USAGE, 'approvals-usage');
		}

		const count = getSessionApprovalRules().length;
		if (target.toLowerCase() === 'all') {
			if (count === 0) {
				return infoMsg('No session approvals to revoke.', 'approvals-none');
			}
			clearSessionApprovalRules();
			return successMsg(
				`Revoked ${count} session approval${count === 1 ? '' : 's'}. Those calls will ask again.`,
				'approvals-revoke-all',
			);
		}

		const number = /^\d+$/.test(target) ? Number(target) : Number.NaN;
		const revoked = revokeSessionApprovalRule(number - 1);
		if (!revoked) {
			return warningMsg(
				count === 0
					? 'No session approvals to revoke.'
					: `No session approval number "${target}". Run /approvals to list them (1 to ${count}).`,
				'approvals-revoke-unknown',
			);
		}
		return successMsg(
			`Revoked: ${formatSessionApprovalRule(revoked)}. It will ask again.`,
			'approvals-revoke-one',
		);
	},
};
