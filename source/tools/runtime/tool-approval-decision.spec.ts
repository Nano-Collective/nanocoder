import test from 'ava';
import {
	normalizeDeclineNote,
	toApprovalDecision,
} from './tool-approval-decision';

console.log('\ntool-approval-decision.spec.ts');

test('true and false map to approve and a plain decline', t => {
	t.deepEqual(toApprovalDecision(true), {kind: 'approve'});
	t.deepEqual(toApprovalDecision(false), {kind: 'decline'});
});

test('a decision passes through unchanged', t => {
	const decision = {
		kind: 'approve-session',
		rule: {kind: 'tool', toolName: 'write_file'},
	} as const;
	t.is(toApprovalDecision(decision), decision);
});

test('a blank note is no note', t => {
	t.is(normalizeDeclineNote(undefined), undefined);
	t.is(normalizeDeclineNote(''), undefined);
	t.is(normalizeDeclineNote('  \t '), undefined);
});

test('a note is trimmed and capped at 2000 characters', t => {
	t.is(normalizeDeclineNote('  use pnpm  '), 'use pnpm');
	const long = normalizeDeclineNote('x'.repeat(2500));
	t.is(long, `${'x'.repeat(2000)}…`);
});
