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
import {
	findWxcExec,
	mxcProbeError,
	mxcRequest,
	planMxcSpawn,
} from './bash-sandbox-mxc.js';

console.log('\nbash-sandbox-mxc.spec.ts');

type Input = Parameters<typeof planMxcSpawn>[0];
type Request = {
	process: {commandLine: string; cwd: string; env: string[]};
	filesystem: {readwritePaths: string[]; readonlyPaths: string[]};
	network: unknown;
};

const WXC = 'C:\\mxc\\bin\\x64\\wxc-exec.exe';

function input(overrides: Partial<Input> = {}): Input {
	return {
		shell: 'C:\\Windows\\System32\\cmd.exe',
		spawnCommand: 'echo hi',
		cwd: 'C:\\proj\\sub',
		projectRoot: 'C:\\proj',
		tmpDir: 'C:\\temp\\nc-sbx-1',
		protectedPaths: ['C:\\proj\\.git', 'C:\\proj\\.mcp.json'],
		homeDir: 'C:\\Users\\me',
		configDir: 'C:\\Users\\me\\AppData\\Roaming\\nanocoder',
		env: {PATH: 'C:\\Windows'},
		...overrides,
	};
}

function plan(overrides: Partial<Input> = {}) {
	return planMxcSpawn(
		input(overrides),
		() => WXC,
		() => undefined,
	);
}

function refusal(result: ReturnType<typeof planMxcSpawn>): string {
	return 'error' in result ? result.error : 'not refused';
}

test('mxcRequest allows writes in the project and temp dir only, and no network', t => {
	const request = mxcRequest(input()) as Request;
	t.deepEqual(request.filesystem.readwritePaths, [
		'C:\\proj',
		'C:\\temp\\nc-sbx-1',
	]);
	for (const path of ['C:\\', 'D:\\', 'C:\\proj\\.git', 'C:\\proj\\.mcp.json']) {
		t.true(request.filesystem.readonlyPaths.includes(path), path);
	}
	t.deepEqual(request.network, {
		egress: {default: 'deny'},
		ingress: {default: 'deny', hostLoopback: 'deny'},
	});
	t.is(request.process.cwd, 'C:\\proj\\sub');
	t.true(
		request.process.commandLine.startsWith(
			'"C:\\Windows\\System32\\cmd.exe" /d ',
		),
	);
});

test('mxcRequest does not list a project drive as both writable and read-only', t => {
	const {filesystem} = mxcRequest(input({projectRoot: 'D:\\'})) as Request;
	t.true(filesystem.readwritePaths.includes('D:\\'));
	t.false(filesystem.readonlyPaths.includes('D:\\'));
});

test('mxcRequest keeps the last value of a variable set in two letter cases', t => {
	const request = mxcRequest(
		input({env: {Temp: 'C:\\host', TEMP: 'C:\\jail', UNSET: undefined}}),
	) as Request;
	t.deepEqual(request.process.env, ['TEMP=C:\\jail']);
});

test('mxcRequest lets commands run programs in their own folder by name', t => {
	const request = mxcRequest(
		input({env: {A: '1', NoDefaultCurrentDirectoryInExePath: '1'}}),
	) as Request;
	t.deepEqual(request.process.env, ['A=1']);
});

test('findWxcExec prefers MXC_BIN_DIR and never looks in a relative folder', t => {
	const all = () => true;
	const env = {MXC_BIN_DIR: 'C:\\mxc\\bin', PATH: 'C:\\tools'};
	t.is(findWxcExec(env, 'x64', all), WXC);
	t.is(findWxcExec(env, 'arm64', all), 'C:\\mxc\\bin\\arm64\\wxc-exec.exe');
	t.is(
		findWxcExec({PATH: '.;;bin;"C:\\tools"'}, 'x64', all),
		'C:\\tools\\wxc-exec.exe',
	);
	t.is(findWxcExec({MXC_BIN_DIR: '.\\bin', PATH: '.'}, 'x64', all), undefined);
	t.is(
		findWxcExec(env, 'x64', () => false),
		undefined,
	);
});

test('mxcProbeError accepts only the base-container tier', t => {
	t.is(mxcProbeError('{"tier":"base-container"}'), undefined);
	t.regex(mxcProbeError('{"tier":"appcontainer-dacl"}') ?? '', /Windows 11/);
	t.regex(mxcProbeError('{}') ?? '', /Windows 11/);
	t.regex(mxcProbeError('null') ?? '', /Windows 11/);
	t.regex(mxcProbeError('') ?? '', /--probe failed/);
});

test('planMxcSpawn passes the command and its environment in the request', t => {
	const result = plan({env: {NC_CMD_SCRIPT: '"echo hi"'}});
	if ('error' in result) {
		t.fail(result.error);
		return;
	}
	t.is(result.wxcExec, WXC);
	const request = JSON.parse(
		Buffer.from(result.config, 'base64').toString(),
	) as Request;
	t.deepEqual(request.process.env, ['NC_CMD_SCRIPT="echo hi"']);
});

test('planMxcSpawn refuses when MXC is missing or cannot enforce the policy', t => {
	t.regex(
		refusal(planMxcSpawn(input(), () => undefined)),
		/did not run.*wxc-exec\.exe was not found/,
	);
	t.regex(
		refusal(
			planMxcSpawn(
				input(),
				() => WXC,
				() => mxcProbeError('{"tier":"appcontainer-dacl"}'),
			),
		),
		/did not run.*Windows 11 updates/,
	);
});

test('planMxcSpawn refuses a wxc-exec.exe that commands could replace', t => {
	const inProject = (path: string) =>
		planMxcSpawn(
			input(),
			() => path,
			() => undefined,
		);
	t.regex(
		refusal(inProject('c:\\PROJ\\node_modules\\mxc\\wxc-exec.exe')),
		/inside the project/,
	);
	t.false('error' in inProject('C:\\proj-tools\\wxc-exec.exe'));
});

test('planMxcSpawn refuses a wxc-exec.exe behind a link in the project', t => {
	if (process.platform !== 'win32') {
		t.pass();
		return;
	}
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'nc-mxc-link-')));
	try {
		const projectRoot = join(dir, 'proj');
		mkdirSync(projectRoot);
		mkdirSync(join(dir, 'mxc'));
		writeFileSync(join(dir, 'mxc', 'wxc-exec.exe'), '');
		symlinkSync(join(dir, 'mxc'), join(projectRoot, 'bin'), 'junction');
		symlinkSync(join(projectRoot, 'bin'), join(dir, 'indirect'), 'junction');
		symlinkSync(join(dir, 'mxc'), join(dir, 'outside'), 'junction');
		const via = (folder: string) =>
			planMxcSpawn(
				input({projectRoot}),
				() => join(folder, 'wxc-exec.exe'),
				() => undefined,
			);
		t.regex(refusal(via(join(projectRoot, 'bin'))), /inside the project/);
		t.regex(refusal(via(join(dir, 'indirect'))), /inside the project/);
		t.false('error' in via(join(dir, 'outside')));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('planMxcSpawn refuses other shells, network folders and oversized requests', t => {
	t.regex(refusal(plan({shell: 'C:\\Git\\bin\\bash.exe'})), /cmd\.exe/);
	t.regex(refusal(plan({projectRoot: '\\\\server\\share'})), /local drive/);
	t.regex(refusal(plan({env: {BIG: 'x'.repeat(32_000)}})), /too large/);
});

test('planMxcSpawn refuses a project that overlaps the user-level config', t => {
	const configDir = 'D:\\settings\\nanocoder';
	for (const overrides of [
		{projectRoot: 'C:\\Users\\me'},
		{projectRoot: 'c:\\USERS'},
		{projectRoot: 'C:\\'},
		{projectRoot: 'C:\\Users\\me\\AppData'},
		{projectRoot: 'C:\\Users\\me\\AppData\\Roaming\\nanocoder\\tools'},
		{projectRoot: 'D:\\settings', configDir},
		{projectRoot: 'C:\\Users\\me', configDir},
	]) {
		t.regex(
			refusal(plan(overrides)),
			/did not run.*user-level config/,
			overrides.projectRoot,
		);
	}
	for (const projectRoot of [
		'C:\\Users\\me\\code\\app',
		'C:\\Users\\me\\AppData\\Roaming\\nanocoder-app',
	]) {
		t.false('error' in plan({projectRoot}), projectRoot);
	}
});

test('planMxcSpawn follows links to the user-level config', t => {
	if (process.platform !== 'win32') {
		t.pass();
		return;
	}
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'nc-mxc-link-')));
	try {
		const projectRoot = join(dir, 'proj');
		mkdirSync(projectRoot);
		mkdirSync(join(dir, 'settings'));
		symlinkSync(projectRoot, join(dir, 'into'), 'junction');
		symlinkSync(join(dir, 'settings'), join(projectRoot, 'out'), 'junction');
		symlinkSync(join(dir, 'settings'), join(dir, 'outside'), 'junction');
		const at = (folder: string) =>
			plan({projectRoot, configDir: join(folder, 'nanocoder')});
		t.regex(refusal(at(join(dir, 'into'))), /user-level config/);
		t.regex(refusal(at(join(projectRoot, 'out'))), /user-level config/);
		t.false('error' in at(join(dir, 'outside')));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('planMxcSpawn refuses a protected entry that is a link', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-mxc-link-'));
	try {
		const target = join(dir, 'target');
		const link = join(dir, '.nanocoder');
		mkdirSync(target);
		symlinkSync(target, link, 'junction');
		t.regex(refusal(plan({protectedPaths: [link]})), /is a link/);
		t.false('error' in plan({protectedPaths: [target]}));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});
