import {mkdtempSync, mkdirSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {addWorkingDirectory} from '@/services/working-directories';
import {resolveToolApproval} from './approval-policy';
import {createFileToolApproval} from './runtime/tool-approval';

const parent = mkdtempSync(join(tmpdir(), 'nano-architect-'));
const primary = join(parent, 'primary');
const extra = join(parent, 'extra');
mkdirSync(primary);
mkdirSync(extra);
symlinkSync(extra, join(primary, 'alias'), 'dir');
const target = {approval: createFileToolApproval('write_file')};
const fileOp = {approval: createFileToolApproval('file_op')};
test.after.always(() => rmSync(parent, {recursive: true, force: true}));

for (const alwaysAllow of [[], ['write_file', 'file_op']]) {
	test(`architect asks for external mutations even with alwaysAllow=${alwaysAllow}`, async t => {
		await runInSessionContext(createSessionContext(primary), async () => {
			addWorkingDirectory({path: extra}, true);
			const ctx = {mode: 'architect' as const, alwaysAllow};
			t.true(
				await resolveToolApproval(
					'write_file',
					target,
					{path: join(extra, 'new.txt')},
					ctx,
				),
			);
			t.true(
				await resolveToolApproval(
					'write_file',
					target,
					JSON.stringify({path: 'alias/new.txt'}),
					ctx,
				),
			);
			t.false(
				await resolveToolApproval('write_file', target, {path: 'new.txt'}, ctx),
			);
			for (const [operation, path, destination, expected] of [
				['move', join(extra, 'a'), 'b', true],
				['move', 'a', join(extra, 'b'), true],
				['copy', join(extra, 'a'), 'b', false],
				['copy', 'a', join(extra, 'b'), true],
			] as const) {
				t.is(
					await resolveToolApproval(
						'file_op',
						fileOp,
						{operation, path, destination},
						ctx,
					),
					expected,
				);
			}
		});
	});
}
