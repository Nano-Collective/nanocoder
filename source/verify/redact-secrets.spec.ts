import test from 'ava';
import {redactSecrets} from './redact-secrets';

console.log('\nredact-secrets.spec.ts');

const EMPTY_ENV = {};

test('redacts common token shapes', t => {
	const samples = [
		'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
		'gho_abcdefghijklmnopqrstuvwxyz0123456789',
		'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
		'sk-abcdefghijklmnopqrstuvwx',
		'sk-ant-api03-abcdefghijklmnopqrstuvwx',
		'AKIAIOSFODNN7EXAMPLE',
		'xoxb-1234567890-abcdefghij',
		'xoxp-1234567890-abcdefghij',
	];
	for (const secret of samples) {
		const out = redactSecrets(`before ${secret} after`, EMPTY_ENV);
		t.is(out, 'before [REDACTED] after', secret);
	}
});

test('redacts Google, GitLab, Stripe, Slack and JWT token shapes', t => {
	const samples = [
		'AIzaSyD-abcdefghijklmnopqrstuvwxyz01234',
		'glpat-abcdefghij0123456789',
		'gldt-abcdefghij0123456789xy',
		'sk_live_abcdefghijklmnop0123',
		'rk_live_abcdefghijklmnop0123',
		'sk_test_abcdefghijklmnop0123',
		'xoxa-1234567890-abcdefghij',
		'xoxr-1234567890-abcdefghij',
		'xoxs-1234567890-abcdefghij',
		'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
	];
	for (const secret of samples) {
		const out = redactSecrets(`before ${secret} after`, EMPTY_ENV);
		t.is(out, 'before [REDACTED] after', secret);
	}
});

test('new token shapes leave ordinary code alone', t => {
	const text = [
		// Identifiers that merely contain a prefix.
		'const risk_live_window = desk_test_mode;',
		'function AIzaHelper() { return glpatch; }',
		// Too short to be a Google key.
		'const key = "AIzaShort";',
		// A dotted name starting with eyJ but without three long segments.
		'eyJ.foo.bar',
		'import {eyJunk} from "./x";',
	].join('\n');
	t.is(redactSecrets(text, EMPTY_ENV), text);
});

test('redacts a PEM private key block', t => {
	const key = [
		'-----BEGIN OPENSSH PRIVATE KEY-----',
		'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ',
		'-----END OPENSSH PRIVATE KEY-----',
	].join('\n');
	t.is(redactSecrets(`x\n${key}\ny`, EMPTY_ENV), 'x\n[REDACTED]\ny');
});

// #2328: every shape below reached a CI report or a PR comment unchanged.
test('redacts an Authorization: Bearer token but keeps the scheme', t => {
	t.is(
		redactSecrets(
			'Authorization: Bearer abcdef0123456789abcdef0123456789',
			EMPTY_ENV,
		),
		'Authorization: Bearer [REDACTED]',
	);
});

test('redacts npm, Hugging Face, Twilio and SendGrid token shapes', t => {
	const samples = [
		'npm_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
		'hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
		'SK0123456789abcdef0123456789abcdef',
		'SG.abcdefghijklmnopqrstuv.abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
	];
	for (const secret of samples) {
		t.is(
			redactSecrets(`before ${secret} after`, EMPTY_ENV),
			'before [REDACTED] after',
			secret,
		);
	}
});

test('redacts an AWS secret access key written next to its name', t => {
	t.is(
		redactSecrets(
			'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
			EMPTY_ENV,
		),
		'aws_secret_access_key = [REDACTED]',
	);
	t.is(
		redactSecrets(
			'"aws_secret_access_key": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"',
			EMPTY_ENV,
		),
		'"aws_secret_access_key": "[REDACTED]"',
	);
});

test('redacts an Azure storage AccountKey', t => {
	t.is(
		redactSecrets(
			'AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==',
			EMPTY_ENV,
		),
		'AccountKey=[REDACTED]',
	);
});

test('redacts the password in a URL and keeps the user and host', t => {
	t.is(
		redactSecrets(
			'DATABASE_URL=postgres://admin:S3cretPassw0rd@db.internal:5432/app',
			EMPTY_ENV,
		),
		'DATABASE_URL=postgres://admin:[REDACTED]@db.internal:5432/app',
	);
	t.is(
		redactSecrets(
			'git clone https://deploy:ghx-S3cretToken99@example.com/org/repo.git',
			EMPTY_ENV,
		),
		'git clone https://deploy:[REDACTED]@example.com/org/repo.git',
	);
});

test('masks DB_PASS and other env names the longer words miss', t => {
	const env = {DB_PASS: 'hunter2hunter2', AWS_CREDENTIALS: 'longenoughvalue'};
	t.is(
		redactSecrets(
			'env DB_PASS=hunter2hunter2, then "connecting with hunter2hunter2" and longenoughvalue',
			env,
		),
		'env DB_PASS=[REDACTED], then "connecting with [REDACTED]" and [REDACTED]',
	);
});

test('redacts a URL password with an empty user', t => {
	t.is(
		redactSecrets('redis://:S3cretPassw0rd@cache:6379/0', EMPTY_ENV),
		'redis://:[REDACTED]@cache:6379/0',
	);
});

test('keeps the working directory and author names visible', t => {
	const env = {
		PWD: '/home/runner/work/nanocoder/nanocoder',
		OLDPWD: '/home/runner/work/nanocoder',
		GIT_AUTHOR_NAME: 'Someone Longname',
		GIT_AUTHOR_EMAIL: 'someone@example.com',
		BYPASS_CACHE: 'enabled-always',
		AUTH_URL: 'https://auth.example.com',
	};
	const text =
		'error in /home/runner/work/nanocoder/nanocoder/source/x.ts by Someone Longname <someone@example.com>, cache enabled-always, via https://auth.example.com';
	t.is(redactSecrets(text, env), text);
});

test('still masks PASS, PASSWD and CREDENTIALS env names', t => {
	const env = {
		PGPASSWORD: 'pg-secret-value',
		SMTP_PASSWD: 'smtp-secret-value',
		GCP_CREDENTIALS: 'gcp-secret-value',
		PASS: 'bare-pass-value',
	};
	t.is(
		redactSecrets(
			'pg-secret-value smtp-secret-value gcp-secret-value bare-pass-value',
			env,
		),
		'[REDACTED] [REDACTED] [REDACTED] [REDACTED]',
	);
});

test('the new credential shapes leave ordinary text alone', t => {
	const text = [
		// The scheme word without a credential.
		'Stop sending Bearer tokens in logs.',
		// Twilio SIDs sit next to identifiers that merely start with SK.
		'const SKU_012345 = task0123456789abcdef0123456789abcdef;',
		// A URL without credentials, and a relative path with a colon.
		'see https://example.com/org/repo and src/a:b.ts',
		// An env name that looks secret but whose value is too short to mask.
		'GIT_AUTHOR_NAME=flow',
	].join('\n');
	t.is(redactSecrets(text, EMPTY_ENV), text);
});

test('redacts values of secret-looking env vars of length >= 8', t => {
	const env = {
		MY_API_KEY: 'hunter2hunter2',
		DB_PASSWORD: 'correct-horse',
		SHORT_TOKEN: 'abc',
		HOME: '/home/someone',
	};
	const out = redactSecrets(
		'key hunter2hunter2, pw correct-horse, short abc, home /home/someone',
		env,
	);
	t.is(
		out,
		'key [REDACTED], pw [REDACTED], short abc, home /home/someone',
	);
});

test('escapes regex metacharacters in env values', t => {
	const env = {CLIENT_SECRET: 'a.b*c+d(e)'};
	t.is(redactSecrets('v=a.b*c+d(e) and axbbbcd', env), 'v=[REDACTED] and axbbbcd');
});

test('leaves ordinary text alone', t => {
	const text = '### Summary\nThe test `sk-foo` failed at src/a.ts:12 (task-key).';
	t.is(redactSecrets(text, EMPTY_ENV), text);
});

test('redacts extra literal values, longest first with env values', t => {
	const env = {MY_API_KEY: 'abcdefgh'};
	t.is(
		redactSecrets('k=config-key-abcdefgh-123 e=abcdefgh', env, [
			'config-key-abcdefgh-123',
		]),
		'k=[REDACTED] e=[REDACTED]',
	);
});

test('ignores extra literal values shorter than 8 characters', t => {
	t.is(redactSecrets('the abc test', EMPTY_ENV, ['abc', '']), 'the abc test');
});

test('does not mask non-secret env vars whose names contain KEY as a substring or prefix', t => {
	const env = {
		KEYBOARD_LAYOUT: 'us-international',
		MONKEY_COUNT: '12345678',
		SSH_KEY_PATH: '/home/user/.ssh/id_ed25519',
		OPENAI_API_KEY: 'custom-secret-value',
	};
	const text =
		'layout=us-international count=12345678 ssh=/home/user/.ssh/id_ed25519 key=custom-secret-value';
	t.is(
		redactSecrets(text, env),
		'layout=us-international count=12345678 ssh=/home/user/.ssh/id_ed25519 key=[REDACTED]',
	);
});

test('skips env values that look like file paths or plain numbers', t => {
	const env = {
		API_KEY: '12345678',
		TLS_SECRET_KEY: '/etc/ssl/private/server.key',
		WIN_API_KEY: 'C:\\secrets\\api.key',
		REAL_API_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
	};
	const text =
		'num=12345678 unix=/etc/ssl/private/server.key win=C:\\secrets\\api.key real=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
	t.is(
		redactSecrets(text, env),
		'num=12345678 unix=/etc/ssl/private/server.key win=C:\\secrets\\api.key real=[REDACTED]',
	);
});
