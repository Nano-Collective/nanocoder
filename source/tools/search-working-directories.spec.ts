import {
	mkdtempSync,
	mkdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {addWorkingDirectory} from '@/services/working-directories';
import {searchFileContentsTool} from './search-file-contents';

for (const scopedPath of ['src', 'src/a.txt']) {
	test(`scoped search through a symlinked project root: ${scopedPath}`, async t => {
		const parent = realpathSync(
			mkdtempSync(join(tmpdir(), 'nano-search-link-')),
		);
		t.teardown(() => rmSync(parent, {recursive: true, force: true}));
		const primary = join(parent, 'primary');
		const alias = join(parent, 'alias');
		mkdirSync(join(primary, 'src'), {recursive: true});
		writeFileSync(join(primary, 'src', 'a.txt'), 'symlink needle');
		symlinkSync(primary, alias, 'dir');
		await runInSessionContext(createSessionContext(alias), async () => {
			const result = await searchFileContentsTool.tool.execute!(
				{query: 'symlink needle', path: scopedPath},
				{toolCallId: 'test', messages: []},
			);
			t.regex(result, /src[/\\]a\.txt:1:symlink needle/);
		});
	});
}

test('nested roots under a symlinked project do not consume the parent result budget', async t => {
	const parent = realpathSync(
		mkdtempSync(join(tmpdir(), 'nano-search-nested-')),
	);
	t.teardown(() => rmSync(parent, {recursive: true, force: true}));
	const primary = join(parent, 'primary');
	const alias = join(parent, 'alias');
	const nested = join(primary, 'a');
	mkdirSync(nested, {recursive: true});
	writeFileSync(join(nested, '.nanocoderignore'), '*.txt\n');
	for (const name of [
		'ignored-one.txt',
		'ignored-two.txt',
		'ignored-three.txt',
	]) {
		writeFileSync(join(nested, name), 'budget needle');
	}
	writeFileSync(join(primary, 'z.txt'), 'budget needle');
	symlinkSync(primary, alias, 'dir');
	await runInSessionContext(createSessionContext(alias), async () => {
		addWorkingDirectory({path: nested}, true);
		for (const path of [undefined, alias]) {
			const result = await searchFileContentsTool.tool.execute!(
				{query: 'budget needle', maxResults: 1, path},
				{toolCallId: 'test', messages: []},
			);
			t.regex(result, /z\.txt:1:budget needle/);
			t.false(result.includes('ignored-'));
		}
	});
});

test('a missing search path reports a filesystem error rather than an escape', async t => {
	const primary = realpathSync(
		mkdtempSync(join(tmpdir(), 'nano-search-missing-')),
	);
	t.teardown(() => rmSync(primary, {recursive: true, force: true}));
	await runInSessionContext(createSessionContext(primary), async () => {
		const result = await searchFileContentsTool.tool.execute!(
			{query: 'needle', path: 'missing'},
			{toolCallId: 'test', messages: []},
		);
		t.regex(result, /ENOENT|not exist|not found/i);
		t.false(result.includes('escapes project directory'));
	});
});
