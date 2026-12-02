import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {commandExists} from './command-exists.js';

test('commandExists finds commands on PATH', t => {
	t.true(commandExists(process.platform === 'win32' ? 'where' : 'which'));
	t.false(commandExists('nanocoder-definitely-missing-binary-xyz'));
});

test('commandExists accepts an executable path', t => {
	const dir = mkdtempSync(join(tmpdir(), 'command-exists-'));
	t.teardown(() => rmSync(dir, {recursive: true, force: true}));
	const script = join(dir, 'probe.sh');
	writeFileSync(script, '#!/bin/sh\nexit 0\n');
	chmodSync(script, 0o755);
	t.true(commandExists(script));
	t.false(commandExists(join(dir, 'missing.sh')));
});
