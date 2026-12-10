import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {acpContentToUserText} from '@/acp/acp-content';
import {getAppConfig} from '@/config/index';
import {handleFileMention} from '@/input/file-mention-handler';
import {findUnresolvedFileMentions} from '@/input/unresolved-file-mentions';
import {
	resetSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from '@/services/session-cwd';
import {executeBashTool} from '@/tools/execute-bash';
import {findFilesTool} from '@/tools/find-files';
import {listDirectoryTool} from '@/tools/list-directory';
import {readFileTool} from '@/tools/read-file';
import {searchFileContentsTool} from '@/tools/search-file-contents';
import type {DenyReadRules} from '@/utils/fs/deny-read';
import {getReadDenyMatch} from './read-deny';

console.log('\nread-deny.spec.ts');

// End-to-end checks that every file-reading surface honours
// nanocoder.permissions.denyRead. The matcher's own semantics are covered in
// utils/fs/deny-read.spec.ts and the config layering in
// config/deny-read-config.spec.ts.

const SECRET = 'API_KEY=sk-super-secret-value';
const callOptions = {toolCallId: 'test', messages: []};

function setupProject(
	t: {teardown: (fn: () => void) => void},
	rules: DenyReadRules = {user: [], project: []},
): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'read-deny-')));
	mkdirSync(join(dir, 'src'), {recursive: true});
	mkdirSync(join(dir, 'secrets'), {recursive: true});
	writeFileSync(join(dir, '.env'), `${SECRET}\n`);
	writeFileSync(join(dir, '.env.example'), 'API_KEY=placeholder\n');
	writeFileSync(join(dir, 'server.pem'), `-----BEGIN ${SECRET}\n`);
	writeFileSync(join(dir, 'secrets', 'token.txt'), `${SECRET}\n`);
	writeFileSync(
		join(dir, 'src', 'app.ts'),
		'export const API_KEY = process.env.API_KEY;\n',
	);

	const config = getAppConfig();
	const original = config.permissions;
	config.permissions = {denyRead: rules};
	setProjectRoot(dir);
	setSessionCwd(dir);
	const cwd = process.cwd();
	process.chdir(dir);
	t.teardown(() => {
		process.chdir(cwd);
		config.permissions = original;
		resetSessionCwd();
		rmSync(dir, {recursive: true, force: true});
	});
	return dir;
}

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

test.serial('read_file validator refuses a denied path and names the rule', async t => {
	setupProject(t);
	const result = await readFileTool.validator!({path: '.env'});
	t.false(result.valid);
	if (!result.valid) {
		t.regex(result.error, /Read denied/);
		t.regex(result.error, /"\.env\*"/);
		t.regex(result.error, /nanocoder\.permissions\.denyRead/);
		t.false(result.error.includes('sk-super-secret'));
	}
});

test.serial('read_file execute never returns denied contents, even without validation', async t => {
	setupProject(t);
	for (const args of [{path: '.env'}, {path: '.env', metadata_only: true}]) {
		const error = await t.throwsAsync(() =>
			Promise.resolve(readFileTool.tool.execute!(args, callOptions)),
		);
		t.regex(error?.message ?? '', /Read denied/);
		t.false((error?.message ?? '').includes('sk-super-secret'));
	}
});

test.serial('read_file refuses an absolute path and a symlink to a denied file', async t => {
	const dir = setupProject(t);
	symlinkSync(join(dir, '.env'), join(dir, 'innocent.txt'));
	for (const path of [join(dir, '.env'), 'innocent.txt']) {
		const result = await readFileTool.validator!({path});
		t.false(result.valid, path);
		await t.throwsAsync(() =>
			Promise.resolve(readFileTool.tool.execute!({path}, callOptions)),
		);
	}
});

test.serial('read_file still reads .env.example and ordinary files', async t => {
	setupProject(t);
	const example = await readFileTool.tool.execute!(
		{path: '.env.example'},
		callOptions,
	);
	t.regex(String(example), /placeholder/);
	t.deepEqual(await readFileTool.validator!({path: 'src/app.ts'}), {
		valid: true,
	});
});

test.serial('read_file honours user rules and user negations', async t => {
	setupProject(t, {user: ['secrets/', '!*.pem'], project: []});
	const secret = await readFileTool.validator!({path: 'secrets/token.txt'});
	t.false(secret.valid);
	if (!secret.valid) t.regex(secret.error, /"secrets\/" \(user config/);
	t.deepEqual(await readFileTool.validator!({path: 'server.pem'}), {
		valid: true,
	});
});

test.serial('read_file: a project negation cannot re-allow a default or user rule', async t => {
	setupProject(t, {
		user: ['secrets/'],
		project: ['!.env', '!.env*', '!secrets/', '!secrets/token.txt'],
	});
	t.false((await readFileTool.validator!({path: '.env'})).valid);
	t.false((await readFileTool.validator!({path: 'secrets/token.txt'})).valid);
});

// ---------------------------------------------------------------------------
// search_file_contents / find_files
// ---------------------------------------------------------------------------

test.serial('search_file_contents omits matches in denied files', async t => {
	setupProject(t);
	const result = String(
		await searchFileContentsTool.tool.execute!(
			{query: 'API_KEY', maxResults: 50},
			callOptions,
		),
	);
	t.regex(result, /src\/app\.ts/);
	t.regex(result, /\.env\.example/);
	// secrets/token.txt is not denied by the defaults, so it still matches.
	t.regex(result, /secrets\/token\.txt/);
	t.false(/(^|\n)\.env:/.test(result));
	t.false(result.includes('server.pem'));
	t.false(result.includes('BEGIN'));
});

test.serial('search_file_contents refuses a denied search path', async t => {
	setupProject(t, {user: ['secrets/'], project: []});
	const result = String(
		await searchFileContentsTool.tool.execute!(
			{query: 'API_KEY', path: 'secrets'},
			callOptions,
		),
	);
	t.regex(result, /Read denied/);
	t.false(result.includes('sk-super-secret'));
});

test.serial('find_files omits denied paths', async t => {
	setupProject(t, {user: [], project: ['secrets/']});
	const result = String(
		await findFilesTool.tool.execute!({pattern: '**/*'}, callOptions),
	);
	t.regex(result, /src\/app\.ts/);
	t.regex(result, /\.env\.example/);
	t.false(/(^|\n)\.env(\n|$)/.test(result));
	t.false(result.includes('server.pem'));
	t.false(result.includes('token.txt'));
});

// ---------------------------------------------------------------------------
// list_directory
// ---------------------------------------------------------------------------

test.serial('list_directory marks denied entries and refuses a denied directory', async t => {
	setupProject(t, {user: ['secrets/'], project: []});
	const listing = String(
		await listDirectoryTool.tool.execute!(
			{path: '.', showHiddenFiles: true},
			callOptions,
		),
	);
	t.regex(listing, /\.env \[read denied by rule "\.env\*"/);
	t.regex(listing, /server\.pem \[read denied by rule "\*\.pem"/);
	t.regex(listing, /\.env\.example\n/);

	await t.throwsAsync(
		() =>
			Promise.resolve(
				listDirectoryTool.tool.execute!({path: 'secrets'}, callOptions),
			),
		{message: /Read denied/},
	);
});

// ---------------------------------------------------------------------------
// @file mentions and ACP resource links
// ---------------------------------------------------------------------------

test.serial('an @.env mention is refused with a clear message', async t => {
	setupProject(t);
	const attached = await handleFileMention('.env', '@.env', {}, '@.env');
	t.is(attached, null);

	const unresolved = await findUnresolvedFileMentions('look at @.env please');
	t.is(unresolved.length, 1);
	t.is(unresolved[0]?.rawText, '@.env');
	t.regex(unresolved[0]?.reason ?? '', /read denied by rule "\.env\*"/);
	t.regex(unresolved[0]?.reason ?? '', /nanocoder\.permissions\.denyRead/);
});

test.serial('an @.env.example mention still attaches', async t => {
	setupProject(t);
	const attached = await handleFileMention(
		'.env.example',
		'@.env.example',
		{},
		'@.env.example',
	);
	t.truthy(attached);
});

test.serial('an ACP resource link to a denied file is not inlined', async t => {
	const dir = setupProject(t);
	const text = await acpContentToUserText([
		{type: 'resource_link', uri: `file://${join(dir, '.env')}`, name: '.env'},
	]);
	t.regex(text, /not attached/);
	t.regex(text, /Read denied/);
	t.false(text.includes('sk-super-secret'));
});

// ---------------------------------------------------------------------------
// execute_bash (best effort)
// ---------------------------------------------------------------------------

test.serial('execute_bash refuses an obvious read of a denied path', async t => {
	setupProject(t);
	for (const command of [
		'cat .env',
		'head -n 5 ./.env',
		'cp .env /tmp/stolen',
		'wc -l < .env',
		'echo hi && tail -f server.pem',
	]) {
		const result = await executeBashTool.validator!({command});
		t.false(result.valid, command);
		if (!result.valid) {
			t.regex(result.error, /Read denied/, command);
			t.regex(result.error, /best-effort/, command);
		}
	}
});

test.serial('execute_bash allows unrelated commands and .env.example', async t => {
	setupProject(t);
	for (const command of [
		'cat src/app.ts',
		'cat .env.example',
		'cp .env.example .env',
		'echo "cat .env"',
		'ls -la',
	]) {
		t.deepEqual(
			await executeBashTool.validator!({command}),
			{valid: true},
			command,
		);
	}
});

test.serial('getReadDenyMatch reports the source layer', t => {
	const dir = setupProject(t, {user: ['secrets/'], project: ['src/']});
	t.like(getReadDenyMatch(join(dir, '.env')), {source: 'default'});
	t.like(getReadDenyMatch(join(dir, 'secrets', 'token.txt')), {
		source: 'user',
	});
	t.like(getReadDenyMatch(join(dir, 'src', 'app.ts')), {source: 'project'});
	t.is(getReadDenyMatch(join(dir, '.env.example')), null);
});
