import test from 'ava';
import {createDenyReadMatcher} from '@/utils/fs/deny-read';
import {findDeniedBashRead} from './bash-read-deny';

console.log('\nbash-read-deny.spec.ts');

const PROJECT = '/work/project';
const HOME = '/home/user';

const matcher = createDenyReadMatcher(
	{user: [], project: []},
	{projectRoot: PROJECT, homeDir: HOME, platform: 'linux'},
);

function check(command: string, cwd = PROJECT) {
	return findDeniedBashRead(command, {
		cwd,
		homeDir: HOME,
		match: absolutePath => matcher.match(absolutePath),
	});
}

test('flags obvious reads of a denied path', t => {
	for (const [command, path] of [
		['cat .env', '.env'],
		['cat -n ./.env', './.env'],
		['head -n 20 .env.local', '.env.local'],
		['tail -f certs/server.pem', 'certs/server.pem'],
		['less ~/.ssh/id_rsa', '~/.ssh/id_rsa'],
		['more $HOME/.netrc', '$HOME/.netrc'],
		['cat "${HOME}/.aws/credentials"', '${HOME}/.aws/credentials'],
		['/bin/cat .npmrc', '.npmrc'],
		['cp .env /tmp/leak', '.env'],
		['cp -r .env backup/', '.env'],
		['wc -c < .env', '.env'],
		['sort <.env', '.env'],
		['sudo cat ~/.kube/config', '~/.kube/config'],
		['FOO=1 cat .env', '.env'],
		['env -i cat .env', '.env'],
		['cat -- .env', '.env'],
		["cat '.env'", '.env'],
		['ls && cat .env', '.env'],
		['true; cat .env | base64', '.env'],
		['echo $(cat .env)', '.env'],
		['cat README.md \\\n  .env', '.env'],
	] as const) {
		const result = check(command);
		t.is(result?.path, path, command);
	}
});

test('resolves relative paths against the cwd', t => {
	t.is(check('cat .env', `${PROJECT}/packages/api`)?.path, '.env');
	t.is(check('cat ../../.env', `${PROJECT}/packages/api`)?.path, '../../.env');
});

test('the match names the rule', t => {
	t.deepEqual(check('cat .env')?.match, {rule: '.env*', source: 'default'});
});

test('leaves other commands and paths alone', t => {
	for (const command of [
		'cat src/index.ts',
		'cat .env.example',
		'cp .env.example .env', // the destination is written, not read
		'echo "cat .env"',
		"git commit -m 'stop cat .env from leaking'",
		'grep -r TODO src',
		'ls -la',
		'cat $SECRET_FILE', // a variable only the shell can expand
		'cat .env.example > .env', // output redirection is a write
		'cat <<EOF\n.env\nEOF',
		'',
	]) {
		t.is(check(command), null, command);
	}
});

test('is only best effort: other ways to read a file are not detected', t => {
	// Documented limitation: only cat/head/tail/less/more/cp and `<` are parsed.
	t.is(check("grep '' .env"), null);
	t.is(check('python3 -c "print(open(\'.env\').read())"'), null);
	t.is(check('base64 .env'), null);
});
