import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {clearConfigFileCache} from '@/config/cached-reader';
import {createDenyReadMatcher} from '@/utils/fs/deny-read';
import {loadDenyReadConfig} from './index';

console.log('\ndeny-read-config.spec.ts');

// nanocoder.permissions.denyRead is read per layer (not taken whole from the
// highest one), so a project agents.config.json can add rules but never
// remove the user's or the built-in defaults.

function setup(t: {teardown: (fn: () => void) => void}) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'deny-read-config-')));
	const userDir = join(base, 'user-config');
	const projectDir = join(base, 'project');
	mkdirSync(userDir, {recursive: true});
	mkdirSync(projectDir, {recursive: true});
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = userDir;
	clearConfigFileCache();
	t.teardown(() => {
		if (originalConfigDir === undefined) delete process.env.NANOCODER_CONFIG_DIR;
		else process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		clearConfigFileCache();
		rmSync(base, {recursive: true, force: true});
	});
	const write = (dir: string, denyRead: unknown) =>
		writeFileSync(
			join(dir, 'agents.config.json'),
			JSON.stringify({nanocoder: {permissions: {denyRead}}}),
		);
	return {userDir, projectDir, write, home: join(base, 'home')};
}

test.serial('user and project entries are kept as separate layers', t => {
	const {userDir, projectDir, write} = setup(t);
	write(userDir, ['secrets/', '!.npmrc']);
	write(projectDir, ['dumps/*.sql', '!secrets/']);
	t.deepEqual(loadDenyReadConfig(projectDir), {
		user: ['secrets/', '!.npmrc'],
		project: ['dumps/*.sql', '!secrets/'],
	});
});

test.serial('a project agents.config.json cannot remove a user-level entry', t => {
	const {userDir, projectDir, write, home} = setup(t);
	write(userDir, ['secrets/', 'credentials.json']);
	write(projectDir, ['!secrets/', '!secrets/**', '!credentials.json', '!.env*']);

	const matcher = createDenyReadMatcher(loadDenyReadConfig(projectDir), {
		projectRoot: projectDir,
		homeDir: home,
	});
	t.like(matcher.match(join(projectDir, 'secrets', 'token.txt')), {
		rule: 'secrets/',
		source: 'user',
	});
	t.like(matcher.match(join(projectDir, 'credentials.json')), {
		source: 'user',
	});
	t.like(matcher.match(join(projectDir, '.env')), {source: 'default'});
});

test.serial('the user config can negate a default', t => {
	const {userDir, projectDir, write, home} = setup(t);
	write(userDir, ['!.env.test']);
	const matcher = createDenyReadMatcher(loadDenyReadConfig(projectDir), {
		projectRoot: projectDir,
		homeDir: home,
	});
	t.is(matcher.match(join(projectDir, '.env.test')), null);
	t.truthy(matcher.match(join(projectDir, '.env')));
});

test.serial('the user config file is not read twice when it is the project', t => {
	const {userDir, write} = setup(t);
	write(userDir, ['!.env']);
	t.deepEqual(loadDenyReadConfig(userDir), {user: ['!.env'], project: []});
});

test.serial('malformed values are ignored', t => {
	const {userDir, projectDir, write} = setup(t);
	write(userDir, '.env');
	write(projectDir, ['ok.txt', 42, '', null]);
	t.deepEqual(loadDenyReadConfig(projectDir), {user: [], project: ['ok.txt']});
});

test.serial('missing config files give empty layers', t => {
	const {projectDir} = setup(t);
	t.deepEqual(loadDenyReadConfig(projectDir), {user: [], project: []});
});
