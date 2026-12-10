import test from 'ava';
import {toApprovalDecision} from './tool-approval-decision';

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
