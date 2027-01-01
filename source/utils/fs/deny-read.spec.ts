import test from 'ava';
import {
	createDenyReadMatcher,
	DEFAULT_DENY_READ_PATTERNS,
	type DenyReadRules,
	describeDenyReadMatch,
	formatDenyReadError,
} from './deny-read';

console.log('\ndeny-read.spec.ts');

const PROJECT = '/work/project';
const HOME = '/home/user';

function matcher(rules: Partial<DenyReadRules> = {}) {
	return createDenyReadMatcher(
		{user: rules.user ?? [], project: rules.project ?? []},
		{projectRoot: PROJECT, homeDir: HOME, platform: 'linux'},
	);
}

test('the built-in defaults cover the documented secret files', t => {
	t.deepEqual(
		[...DEFAULT_DENY_READ_PATTERNS],
		[
			'.env',
			'.env.*',
			'*.pem',
			'id_rsa*',
			'id_ed25519*',
			'id_ecdsa*',
			'id_dsa*',
			'.aws/credentials',
			'.npmrc',
			'.netrc',
			'~/.kube/config',
		],
	);
	const m = matcher();
	for (const [path, rule] of [
		[`${PROJECT}/.env`, '.env'],
		[`${PROJECT}/.env.local`, '.env.*'],
		[`${PROJECT}/packages/api/.env.production`, '.env.*'],
		[`${PROJECT}/certs/server.pem`, '*.pem'],
		[`${HOME}/.ssh/id_rsa`, 'id_rsa*'],
		[`${PROJECT}/.aws/credentials`, '.aws/credentials'],
		[`${HOME}/.aws/credentials`, '.aws/credentials'],
		[`${PROJECT}/.npmrc`, '.npmrc'],
		[`${HOME}/.netrc`, '.netrc'],
		[`${HOME}/.kube/config`, '~/.kube/config'],
	] as const) {
		t.deepEqual(m.match(path), {rule, source: 'default'}, path);
	}
});

test('ordinary files are not denied', t => {
	const m = matcher();
	for (const path of [
		`${PROJECT}/src/env.ts`,
		`${PROJECT}/environment.md`,
		`${PROJECT}/aws/credentials.md`,
		`${PROJECT}/.kube/config`, // ~/.kube/config is anchored at home
		PROJECT,
	]) {
		t.is(m.match(path), null, path);
	}
});

test('*.example is always excluded from the defaults', t => {
	const m = matcher();
	t.is(m.match(`${PROJECT}/.env.example`), null);
	t.is(m.match(`${PROJECT}/config/.env.local.example`), null);
	t.is(m.match(`${PROJECT}/certs/test.pem.example`), null);
});

test('a user entry can still deny an .example file', t => {
	const m = matcher({user: ['.env.example']});
	t.deepEqual(m.match(`${PROJECT}/.env.example`), {
		rule: '.env.example',
		source: 'user',
	});
});

test('user negations re-allow a default', t => {
	const m = matcher({user: ['!.npmrc', '!~/.kube/config']});
	t.is(m.match(`${PROJECT}/.npmrc`), null);
	t.is(m.match(`${HOME}/.kube/config`), null);
	// Other defaults are untouched.
	t.truthy(m.match(`${PROJECT}/.env`));
});

test('a user negation can narrow a default to specific files', t => {
	const m = matcher({user: ['!.env.test']});
	t.is(m.match(`${PROJECT}/.env.test`), null);
	t.truthy(m.match(`${PROJECT}/.env`));
});

test('user entries add rules, including ~ anchored ones', t => {
	const m = matcher({user: ['secrets/', '~/.config/gh/hosts.yml', '*.key']});
	t.deepEqual(m.match(`${PROJECT}/secrets/db.json`), {
		rule: 'secrets/',
		source: 'user',
	});
	t.deepEqual(m.match(`${PROJECT}/secrets`, true), {
		rule: 'secrets/',
		source: 'user',
	});
	t.deepEqual(m.match(`${HOME}/.config/gh/hosts.yml`), {
		rule: '~/.config/gh/hosts.yml',
		source: 'user',
	});
	t.is(m.match(`${PROJECT}/.config/gh/hosts.yml`), null);
	t.truthy(m.match(`${PROJECT}/tls/private.key`));
});

test('a project config can add rules', t => {
	const m = matcher({project: ['fixtures/prod-dump.sql']});
	t.deepEqual(m.match(`${PROJECT}/fixtures/prod-dump.sql`), {
		rule: 'fixtures/prod-dump.sql',
		source: 'project',
	});
});

test('a project negation cannot remove a default entry', t => {
	const m = matcher({project: ['!.env', '!.env*', '!*.pem', '!~/.kube/config']});
	t.like(m.match(`${PROJECT}/.env`), {source: 'default'});
	t.like(m.match(`${PROJECT}/server.pem`), {source: 'default'});
	t.like(m.match(`${HOME}/.kube/config`), {source: 'default'});
});

test('a project negation cannot remove a user entry', t => {
	const m = matcher({
		user: ['secrets/', '*.sqlite'],
		project: ['!secrets/', '!secrets/**', '!*.sqlite'],
	});
	t.like(m.match(`${PROJECT}/secrets/a.txt`), {rule: 'secrets/', source: 'user'});
	t.like(m.match(`${PROJECT}/data.sqlite`), {source: 'user'});
});

test('a project negation still applies to the project its own entries', t => {
	const m = matcher({project: ['private/', '!private/README.md']});
	t.truthy(m.match(`${PROJECT}/private/keys.txt`));
	// gitignore semantics: a file under an excluded directory cannot be
	// re-included, so the directory form keeps everything in it denied.
	t.truthy(m.match(`${PROJECT}/private/README.md`));

	const files = matcher({project: ['private/*', '!private/README.md']});
	t.truthy(files.match(`${PROJECT}/private/keys.txt`));
	t.is(files.match(`${PROJECT}/private/README.md`), null);
});

test('a user negation does not stop a project from denying the same file', t => {
	const m = matcher({user: ['!.npmrc'], project: ['.npmrc']});
	t.deepEqual(m.match(`${PROJECT}/.npmrc`), {
		rule: '.npmrc',
		source: 'project',
	});
});

test('unanchored defaults apply outside the project and home too', t => {
	const m = matcher();
	t.truthy(m.match('/srv/shared/.env'));
	t.is(m.match('/srv/shared/readme.md'), null);
});

test('comments and blank entries are ignored', t => {
	const m = matcher({user: ['', '   ', '# comment', '!']});
	t.truthy(m.match(`${PROJECT}/.env`));
	t.is(m.match(`${PROJECT}/# comment`), null);
});

test('the error names the rule, its source and the config key', t => {
	const message = formatDenyReadError('.env', {
		rule: '.env',
		source: 'default',
	});
	t.regex(message, /^Read denied: "\.env" matches the denyRead rule "\.env"/);
	t.regex(message, /built-in default/);
	t.regex(message, /nanocoder\.permissions\.denyRead/);
	t.regex(message, /Ask the user/);
	t.is(
		describeDenyReadMatch({rule: 'secrets/', source: 'project'}),
		'read denied by rule "secrets/" (project config)',
	);
});

test('default patterns deny modern SSH keys (ed25519, ecdsa, dsa) under home', t => {
	const m = matcher();
	for (const keyName of [
		'id_ed25519',
		'id_ed25519.pub',
		'id_ecdsa',
		'id_dsa',
	]) {
		const match = m.match(`${HOME}/.ssh/${keyName}`);
		t.truthy(match, `expected ${keyName} to be denied`);
		t.is(match?.source, 'default');
	}
});

test('default .env rules do not deny unrelated files like .environment.md', t => {
	const m = matcher();
	t.is(m.match(`${PROJECT}/.environment.md`), null);
	t.is(m.match(`${PROJECT}/.env`)?.rule, '.env');
	t.is(m.match(`${PROJECT}/.env.local`)?.rule, '.env.*');
});

test('user negation can re-allow a doc matching a default SSH key pattern', t => {
	const m = matcher({user: ['!docs/id_rsa_guide.md']});
	t.is(m.match(`${PROJECT}/docs/id_rsa_guide.md`), null);
	t.truthy(m.match(`${HOME}/.ssh/id_rsa`));
});
