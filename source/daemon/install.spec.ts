import {chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, isAbsolute, join} from 'node:path';
import test from 'ava';
import {
	resetPreferencesCache,
	savePreferences,
} from '@/config/preferences';
import {
	describeProjectTrust,
	TRUST_FINGERPRINT_VERSION,
} from '@/config/trust/project-trust';
import {
	buildLaunchAgentPlist,
	buildScheduledTaskXml,
	buildSystemdUnit,
	installAutoStart,
	isAutoStartInstalled,
	launchAgentPath,
	projectHash,
	readUnitOrPlist,
	resolveDaemonCommand,
	scheduledTaskName,
	scheduledTaskXmlPath,
	systemdUnitPath,
	uninstallAutoStart,
} from './install';

console.log(`\ninstall.spec.ts`);

async function withTempHome(
	fn: (home: string, projectRoot: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), 'nanocoder-install-'));
	const home = join(dir, 'home');
	const project = join(dir, 'project');
	try {
		await fn(home, project);
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
}

/**
 * installAutoStart's trust check reads/writes preferences through the real
 * `@/config/preferences` module, so point NANOCODER_CONFIG_DIR at a scratch
 * directory rather than touching whatever preferences file the machine
 * running the suite already has (mirrors cli.spec.ts's own helper).
 */
async function withIsolatedPreferences<T>(fn: () => Promise<T>): Promise<T> {
	const configDir = await mkdtemp(join(tmpdir(), 'nanocoder-install-prefs-'));
	const previous = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = configDir;
	resetPreferencesCache();
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.NANOCODER_CONFIG_DIR;
		else process.env.NANOCODER_CONFIG_DIR = previous;
		resetPreferencesCache();
		await rm(configDir, {recursive: true, force: true});
	}
}

test('projectHash is stable and short', t => {
	const h = projectHash('/path/to/project');
	t.is(h, projectHash('/path/to/project'));
	t.is(h.length, 10);
	t.not(h, projectHash('/path/to/other'));
});

test('buildLaunchAgentPlist contains required keys', t => {
	const plist = buildLaunchAgentPlist('/some/project', 'abcd1234ef', ['nanocoder']);
	t.regex(plist, /<key>Label<\/key>\s*<string>com\.nanocoder\.daemon\.abcd1234ef<\/string>/);
	t.regex(plist, /<key>WorkingDirectory<\/key>\s*<string>\/some\/project<\/string>/);
	t.regex(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
	t.regex(
		plist,
		/<string>daemon<\/string>\s*<string>start<\/string>\s*<string>--foreground<\/string>/,
	);
	t.regex(
		plist,
		/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/,
	);
});

test('buildLaunchAgentPlist escapes ampersands and angle brackets', t => {
	const plist = buildLaunchAgentPlist('/Users/me/R&D <x>', 'abcd1234ef', ['a&b']);
	t.regex(plist, /<string>\/Users\/me\/R&amp;D &lt;x&gt;<\/string>/);
	t.regex(plist, /<string>a&amp;b<\/string>/);
	t.notRegex(plist, /R&D|<x>|a&b/);
});

test('buildSystemdUnit escapes % and quotes the Environment= value', t => {
	const unit = buildSystemdUnit('/home/me/my proj/100%', 'abcd1234ef', ['nanocoder']);
	t.regex(unit, /Description=nanocoder daemon for \/home\/me\/my proj\/100%%\n/);
	t.regex(unit, /WorkingDirectory=\/home\/me\/my proj\/100%%\n/);
	t.regex(unit, /Environment="NANOCODER_PROJECT_ROOT=\/home\/me\/my proj\/100%%"\n/);
});

test('buildSystemdUnit escapes quotes and backslashes inside the Environment= value', t => {
	const unit = buildSystemdUnit('/home/me/a"b\\c', 'abcd1234ef', ['nanocoder']);
	t.true(unit.includes('Environment="NANOCODER_PROJECT_ROOT=/home/me/a\\"b\\\\c"\n'));
});

test('buildSystemdUnit contains required keys', t => {
	const unit = buildSystemdUnit('/some/project', 'abcd1234ef', ['nanocoder']);
	t.regex(unit, /Description=nanocoder daemon for \/some\/project/);
	t.regex(unit, /WorkingDirectory=\/some\/project/);
	t.regex(unit, /ExecStart="nanocoder" daemon start --foreground\n/);
	t.regex(unit, /KillMode=mixed/);
	t.regex(unit, /Restart=on-failure/);
});

for (const field of ['projectRoot', 'daemonCommand'] as const) {
	test(`buildSystemdUnit rejects control characters in ${field}`, t => {
		const controls = [
			...Array.from({length: 32}, (_, code) => String.fromCharCode(code)),
			'\u007f',
			'\u0085',
			'\u009f',
		];
		for (const control of controls) {
			const projectRoot =
				field === 'projectRoot' ? `/home/me/a${control}b` : '/home/me/project';
			const command =
				field === 'daemonCommand' ? `/opt/a${control}b/nanocoder` : 'nanocoder';
			t.throws(() => buildSystemdUnit(projectRoot, 'abcd1234ef', [command]), {
				message: /control characters/,
			});
		}
	});
}

test('buildSystemdUnit keeps a trailing path backslash off the end of raw directives', t => {
	const root = '/home/me/trail\\';
	const unit = buildSystemdUnit(root, 'abcd1234ef', ['nanocoder']);

	// Description= and WorkingDirectory= do not decode C-style escapes.
	// A directory separator preserves the path while avoiding a continuation.
	t.true(unit.includes(`Description=nanocoder daemon for ${root}/\nAfter=default.target\n`));
	t.true(unit.includes(`WorkingDirectory=${root}/\nEnvironment=`));
	t.true(unit.includes('Environment="NANOCODER_PROJECT_ROOT=/home/me/trail\\\\"\n'));
});

test('buildSystemdUnit quotes and escapes the executable as one argument', t => {
	const unit = buildSystemdUnit(
		'/home/me/project',
		'abcd1234ef',
		['/opt/工具 100%/nano coder'],
	);

	t.true(
		unit.includes(
			String.raw`ExecStart="/opt/工具 100%%/nano coder" daemon start --foreground` + '\n',
		),
	);
});

test.serial('installAutoStart rejects an injected command before replacing a systemd unit', async t => {
	await withIsolatedPreferences(async () => {
		await withTempHome(async (home, projectRoot) => {
			const options = {projectRoot, platform: 'linux' as const, home, loadService: false};
			await installAutoStart(options);
			const target = systemdUnitPath(home, projectHash(projectRoot));
			const before = await readFile(target);

			await t.throwsAsync(
				installAutoStart({
					...options,
					daemonCommand: ['nanocoder\nExecStartPre=/bin/true'],
				}),
				{message: /control characters/},
			);
			t.deepEqual(await readFile(target), before);
		});
	});
});

async function withFakeInstall(
	cliSegments: string[],
	fn: (cliPath: string, binDirectory: string) => Promise<void> | void,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), 'nanocoder-command-'));
	const cliPath = join(dir, ...cliSegments);
	const binDirectory = join(dir, 'bin');
	try {
		await mkdir(join(cliPath, '..'), {recursive: true});
		await mkdir(binDirectory);
		await writeFile(cliPath, '');
		await fn(cliPath, binDirectory);
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
}

const onPosix = process.platform === 'win32' ? test.skip : test;

onPosix('resolveDaemonCommand uses the absolute command a package manager put on PATH', async t => {
	await withFakeInstall(['node_modules', 'nanocoder', 'dist', 'cli.js'], async (cliPath, bin) => {
		const command = join(bin, 'nanocoder');
		await writeFile(command, '#!/bin/sh\n');
		await chmod(command, 0o755);
		t.deepEqual(
			resolveDaemonCommand({
				cliPath,
				pathVariable: ['/nonexistent', bin].join(delimiter),
				platform: 'darwin',
			}),
			[command],
		);
	});
});

onPosix('resolveDaemonCommand keeps a source checkout apart from another install on PATH', async t => {
	await withFakeInstall(['checkout', 'dist', 'cli.js'], async (cliPath, bin) => {
		const command = join(bin, 'nanocoder');
		await writeFile(command, '');
		const options = {cliPath, pathVariable: bin, platform: 'linux' as const};
		t.deepEqual(resolveDaemonCommand(options), [process.execPath, cliPath]);

		await rm(command);
		await symlink(cliPath, command);
		t.deepEqual(resolveDaemonCommand(options), [command]);
	});
});

test('resolveDaemonCommand never returns a bare command name', t => {
	for (const platform of ['darwin', 'linux', 'win32'] as const) {
		const command = resolveDaemonCommand({pathVariable: '', platform});
		t.is(command.length, 2);
		t.true(command.every(word => isAbsolute(word)));
	}
});

test.serial('installAutoStart writes absolute commands and the directories the daemon must share', async t => {
	await withIsolatedPreferences(async () => {
		await withTempHome(async (home, project) => {
			const previousKey = process.env.OPENAI_API_KEY;
			process.env.OPENAI_API_KEY = 'must-not-be-written';
			try {
				for (const platform of ['darwin', 'linux'] as const) {
					const {written} = await installAutoStart({
						projectRoot: project,
						platform,
						home,
						loadService: false,
					});
					const contents = await readFile(written ?? '', 'utf-8');
					t.notRegex(contents, /(<string>|ExecStart=")nanocoder/);
					t.true(contents.includes(process.env.NANOCODER_CONFIG_DIR ?? 'unset'));
					t.regex(contents, /\bPATH\b/);
					t.notRegex(contents, /must-not-be-written/);
				}
			} finally {
				if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
				else process.env.OPENAI_API_KEY = previousKey;
			}
		});
	});
});

test.serial('installAutoStart on darwin writes plist at expected path', async t => {
	await withTempHome(async (home, project) => {
		const result = await installAutoStart({
			projectRoot: project,
			platform: 'darwin',
			home,
			loadService: false,
		});
		t.is(result.platform, 'darwin');
		const expected = launchAgentPath(home, projectHash(project));
		t.is(result.written, expected);
		const contents = await readFile(expected, 'utf-8');
		t.regex(contents, /com\.nanocoder\.daemon/);
		t.true(await isAutoStartInstalled({projectRoot: project, platform: 'darwin', home}));
	});
});

test.serial('installAutoStart on linux writes service at expected path', async t => {
	await withTempHome(async (home, project) => {
		const result = await installAutoStart({
			projectRoot: project,
			platform: 'linux',
			home,
			loadService: false,
		});
		const expected = systemdUnitPath(home, projectHash(project));
		t.is(result.written, expected);
		const contents = await readFile(expected, 'utf-8');
		t.regex(contents, /\[Service\]/);
	});
});

test.serial(
	'installAutoStart warns when the project is not trusted',
	async t => {
		await withIsolatedPreferences(async () => {
			await withTempHome(async (home, project) => {
				const result = await installAutoStart({
					projectRoot: project,
					platform: 'linux',
					home,
					loadService: false,
				});
				// Install still succeeds - the file is written either way - but
				// names both remedies so the service doesn't just fail forever
				// with no explanation.
				t.regex(result.message, /not trusted/);
				t.regex(result.message, /Run `nanocoder` here once/);
				t.regex(
					result.message,
					/`NANOCODER_TRUST_DIRECTORY=1 nanocoder daemon start`/,
				);
				// A per-run flag never persists, so it can't fix the service.
				t.notRegex(result.message, /--trust-directory/);
				t.true(await isAutoStartInstalled({projectRoot: project, platform: 'linux', home}));
			});
		});
	},
);

test.serial(
	'installAutoStart carries no trust warning once the project is trusted',
	async t => {
		await withIsolatedPreferences(async () => {
			await withTempHome(async (home, project) => {
				savePreferences({
					trustedDirectories: [
						{
							path: project,
							fingerprint: describeProjectTrust(project).fingerprint,
							fingerprintVersion: TRUST_FINGERPRINT_VERSION,
						},
					],
				});
				const result = await installAutoStart({
					projectRoot: project,
					platform: 'linux',
					home,
					loadService: false,
				});
				t.notRegex(result.message, /not trusted/);
				t.notRegex(result.message, /NANOCODER_TRUST_DIRECTORY/);
			});
		});
	},
);

test.serial('install is idempotent: running twice keeps a single file', async t => {
	await withTempHome(async (home, project) => {
		await installAutoStart({
			projectRoot: project,
			platform: 'darwin',
			home,
			loadService: false,
		});
		await installAutoStart({
			projectRoot: project,
			platform: 'darwin',
			home,
			loadService: false,
		});
		t.true(await isAutoStartInstalled({projectRoot: project, platform: 'darwin', home}));
	});
});

test.serial('uninstall removes the file (idempotent if missing)', async t => {
	await withTempHome(async (home, project) => {
		await installAutoStart({
			projectRoot: project,
			platform: 'darwin',
			home,
			loadService: false,
		});
		await uninstallAutoStart({
			projectRoot: project,
			platform: 'darwin',
			home,
			loadService: false,
		});
		t.false(await isAutoStartInstalled({projectRoot: project, platform: 'darwin', home}));

		// idempotent
		await uninstallAutoStart({
			projectRoot: project,
			platform: 'darwin',
			home,
			loadService: false,
		});
		t.false(await isAutoStartInstalled({projectRoot: project, platform: 'darwin', home}));
	});
});

test('unsupported platform reports manual fallback', async t => {
	const result = await installAutoStart({
		projectRoot: '/whatever',
		platform: 'unsupported',
		home: '/tmp/nowhere',
		loadService: false,
	});
	t.is(result.platform, 'unsupported');
	t.regex(result.message, /not supported/i);
});

// ============================================================================
// Windows auto-start
// ============================================================================

test('buildScheduledTaskXml contains required pieces', t => {
	const xml = buildScheduledTaskXml(
		'C:\\path\\to\\project',
		'abcd1234ef',
		['nanocoder'],
	);
	// Must declare the schema and a LogonTrigger
	t.regex(xml, /<\?xml version="1\.0" encoding="UTF-16"\?>/);
	t.regex(xml, /<LogonTrigger>/);
	// Must reference the project root for the Description + WorkingDirectory
	t.regex(xml, /C:\\path\\to\\project/);
	// Must drive `nanocoder daemon start`
	t.regex(xml, /<Command>nanocoder<\/Command>/);
	t.regex(xml, /<Arguments>daemon start<\/Arguments>/);
	// Restart-on-failure mirrors KeepAlive / Restart=on-failure
	t.regex(xml, /<RestartOnFailure>/);
});

test('buildScheduledTaskXml passes a script path as a quoted argument', t => {
	const xml = buildScheduledTaskXml('C:\\project', 'abcd1234ef', [
		'C:\\Program Files\\nodejs\\node.exe',
		'C:\\Users\\me\\App Data\\cli.js',
	]);
	t.true(
		xml.includes('<Command>C:\\Program Files\\nodejs\\node.exe</Command>'),
	);
	t.true(
		xml.includes(
			'<Arguments>&quot;C:\\Users\\me\\App Data\\cli.js&quot; daemon start</Arguments>',
		),
	);
});

test('buildScheduledTaskXml escapes ampersands and angle brackets', t => {
	const xml = buildScheduledTaskXml(
		'C:\\R&D\\<staging>\\proj',
		'abcd1234ef',
		['nanocoder'],
	);
	t.regex(xml, /C:\\R&amp;D\\&lt;staging&gt;\\proj/);
	t.notRegex(xml, /<staging>/);
});

test('scheduledTaskName is unique per project hash', t => {
	t.is(scheduledTaskName('aaaaaaaaaa'), 'nanocoder-daemon-aaaaaaaaaa');
	t.not(scheduledTaskName('aaaaaaaaaa'), scheduledTaskName('bbbbbbbbbb'));
});

test.serial(
	'installAutoStart on win32 writes UTF-16 XML at expected path',
	async t => {
		await withTempHome(async (home, project) => {
			const result = await installAutoStart({
				projectRoot: project,
				platform: 'win32',
				home,
				loadService: false, // skip schtasks - we're not on Windows
			});
			t.is(result.platform, 'win32');
			const expected = scheduledTaskXmlPath(home, projectHash(project));
			t.is(result.written, expected);

			// readUnitOrPlist strips the BOM and returns clean XML.
			const xml = await readUnitOrPlist({
				projectRoot: project,
				platform: 'win32',
				home,
			});
			t.truthy(xml);
			t.regex(xml ?? '', /<LogonTrigger>/);
			t.true(xml?.includes(`<Command>${process.execPath}</Command>`));

			t.true(
				await isAutoStartInstalled({
					projectRoot: project,
					platform: 'win32',
					home,
				}),
			);
		});
	},
);

test.serial(
	'win32 install is idempotent and uninstall removes the XML',
	async t => {
		await withTempHome(async (home, project) => {
			const opts = {
				projectRoot: project,
				platform: 'win32' as const,
				home,
				loadService: false,
			};
			await installAutoStart(opts);
			await installAutoStart(opts); // idempotent
			t.true(await isAutoStartInstalled(opts));

			await uninstallAutoStart(opts);
			t.false(await isAutoStartInstalled(opts));

			// idempotent on missing
			await uninstallAutoStart(opts);
			t.false(await isAutoStartInstalled(opts));
		});
	},
);
