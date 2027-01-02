import {stripVTControlCharacters} from 'node:util';
import test from 'ava';
import type React from 'react';
import {renderWithTheme} from '@/test-utils/render-with-theme';
import {
	addSessionApprovalRule,
	clearSessionApprovalRules,
	getSessionApprovalRules,
	revokeSessionApprovalRule,
} from '@/tools/runtime/session-approval-rules';
import type {CommandHandlerMetadata} from '@/types/index';
import {approvalsCommand} from './approvals';

console.log('\napprovals.spec.tsx');

const metadata = {
	provider: 'test',
	model: 'test',
	tokens: 0,
	getMessageTokens: () => 0,
} as CommandHandlerMetadata;

async function runApprovals(args: string[]): Promise<string> {
	const result = await approvalsCommand.handler(args, [], metadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	// Drop colour codes (CI forces colour), then the box's borders and wrapping.
	return stripVTControlCharacters(lastFrame() ?? '').replace(/[│╭╮╰╯─\s]+/g, ' ');
}

function grant(): void {
	addSessionApprovalRule({kind: 'bash-command', command: 'pnpm test'});
	addSessionApprovalRule({kind: 'tool', toolName: 'web_search'});
	addSessionApprovalRule({kind: 'bash-command', command: 'git status'});
}

test.afterEach.always(() => {
	clearSessionApprovalRules();
});

test.serial('/approvals says when nothing is approved', async t => {
	t.regex(await runApprovals([]), /No session approvals/);
});

test.serial('/approvals lists the approvals numbered, in grant order', async t => {
	grant();
	const output = await runApprovals([]);
	t.regex(output, /1\. pnpm test 2\. web_search 3\. git status/);
	t.regex(output, /\/approvals revoke <number>/);
	t.is(await runApprovals(['list']), output);
});

test.serial('/approvals revoke <n> removes only that approval', async t => {
	grant();
	t.regex(await runApprovals(['revoke', '2']), /Revoked: web_search/);
	t.deepEqual(getSessionApprovalRules(), [
		{kind: 'bash-command', command: 'pnpm test'},
		{kind: 'bash-command', command: 'git status'},
	]);
});

test.serial('/approvals revoke all removes every approval', async t => {
	grant();
	t.regex(await runApprovals(['revoke', 'all']), /Revoked 3 session approvals/);
	t.deepEqual(getSessionApprovalRules(), []);
	t.regex(await runApprovals(['revoke', 'all']), /No session approvals to revoke/);
});

test.serial('/approvals revoke rejects a number that is not listed', async t => {
	grant();
	for (const target of ['0', '4', '-1', '1.5', 'abc']) {
		t.regex(
			await runApprovals(['revoke', target]),
			/No session approval number/,
			target,
		);
	}
	t.is(getSessionApprovalRules().length, 3, 'nothing was removed');
});

test.serial('/approvals shows usage for an unknown subcommand or a bare revoke', async t => {
	t.regex(await runApprovals(['nope']), /Usage: \/approvals/);
	t.regex(await runApprovals(['revoke']), /Usage: \/approvals/);
});

test.serial('revokeSessionApprovalRule ignores an index out of range', t => {
	grant();
	t.is(revokeSessionApprovalRule(3), undefined);
	t.is(revokeSessionApprovalRule(Number.NaN), undefined);
	t.is(getSessionApprovalRules().length, 3);
});
