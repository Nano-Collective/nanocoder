import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'ava';
import {
	updatePreferencesNestedValue,
	writeConfigFileAtomic,
} from './config-writer';

const posixOnly = process.platform === 'win32' ? test.serial.skip : test.serial;

test.serial('writeConfigFileAtomic writes JSON to the target', t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-writer-'));
	try {
		const filePath = path.join(dir, 'agents.config.json');
		writeConfigFileAtomic(filePath, {nanocoder: {}});

		t.deepEqual(
			JSON.parse(fs.readFileSync(filePath, 'utf-8')),
			{nanocoder: {}},
		);
	} finally {
		fs.rmSync(dir, {recursive: true, force: true});
	}
});

posixOnly(
	'writeConfigFileAtomic keeps an existing owner-only file owner-only',
	t => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-writer-'));
		try {
			const filePath = path.join(dir, 'agents.config.json');
			fs.writeFileSync(filePath, '{}', {mode: 0o600});

			writeConfigFileAtomic(filePath, {nanocoder: {}});

			t.is(fs.statSync(filePath).mode & 0o777, 0o600);
		} finally {
			fs.rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'updatePreferencesNestedValue writes sessions to the global file even when the project has one',
	t => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-writer-'));
		const project = path.join(base, 'project');
		fs.mkdirSync(project);
		const projectFile = path.join(project, 'nanocoder-preferences.json');
		fs.writeFileSync(projectFile, '{}');
		const saved = {
			cwd: process.cwd(),
			HOME: process.env.HOME,
			APPDATA: process.env.APPDATA,
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			NANOCODER_CONFIG_DIR: process.env.NANOCODER_CONFIG_DIR,
		};
		const restore = (key: string, value: string | undefined) => {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		};
		try {
			delete process.env.NANOCODER_CONFIG_DIR;
			process.env.HOME = base;
			process.env.APPDATA = base;
			process.env.XDG_CONFIG_HOME = base;
			process.chdir(project);

			updatePreferencesNestedValue('sessions', 'maxSessions', 7);

			t.deepEqual(JSON.parse(fs.readFileSync(projectFile, 'utf-8')), {});
			const globalFile = path.join(
				process.platform === 'darwin'
					? path.join(base, 'Library', 'Preferences')
					: base,
				'nanocoder',
				'nanocoder-preferences.json',
			);
			t.is(
				JSON.parse(fs.readFileSync(globalFile, 'utf-8')).nanocoder.sessions
					.maxSessions,
				7,
			);
		} finally {
			process.chdir(saved.cwd);
			restore('HOME', saved.HOME);
			restore('APPDATA', saved.APPDATA);
			restore('XDG_CONFIG_HOME', saved.XDG_CONFIG_HOME);
			restore('NANOCODER_CONFIG_DIR', saved.NANOCODER_CONFIG_DIR);
			fs.rmSync(base, {recursive: true, force: true});
		}
	},
);
