import test from 'ava';
import {mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const testConfigDir = mkdtempSync(join(tmpdir(), 'nanocoder-voice-deps-'));
const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
test.before(() => {
	process.env.NANOCODER_CONFIG_DIR = testConfigDir;
});
test.after.always(() => {
	if (originalConfigDir === undefined) delete process.env.NANOCODER_CONFIG_DIR;
	else process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
});
import {
	checkDependenciesInstalled,
	installDependencies,
	ASSET_CHECKSUMS,
	getVoiceBinDir,
	getConfigDir,
	defaultExec,
	tailOutput,
	getWhisperModelPath,
	explainBrewFailure,
	resolveCommand,
} from './dependencies.js';

function writeWhisperModel(): string {
	mkdirSync(getVoiceBinDir(), {recursive: true});
	const modelPath = join(getVoiceBinDir(), 'ggml-base.en.bin');
	writeFileSync(modelPath, 'model');
	return modelPath;
}

test.serial('checkDependenciesInstalled returns true when all commands succeed', async (t) => {
	const modelPath = writeWhisperModel();
	t.teardown(() => rmSync(modelPath, {force: true}));
	const mockChecker = async () => true;
	const result = await checkDependenciesInstalled(mockChecker);
	t.true(result.installed);
	t.is(result.missing.length, 0);
	t.true(result.details.sox);
	t.true(result.details.whisper);
	t.true(result.details.piper);
});

test('checkDependenciesInstalled identifies missing dependencies correctly', async (t) => {
	const mockChecker = async (cmd: string) => {
		if (cmd.includes('sox') || cmd.includes('rec')) return true;
		return false;
	};
	const result = await checkDependenciesInstalled(mockChecker);
	t.false(result.installed);
	t.deepEqual(result.missing, ['whisper', 'piper']);
	t.true(result.details.sox);
	t.false(result.details.whisper);
	t.false(result.details.piper);
});

test('getVoiceBinDir respects NANOCODER_CONFIG_DIR environment variable', (t) => {
	const original = process.env.NANOCODER_CONFIG_DIR;
	try {
		process.env.NANOCODER_CONFIG_DIR = '/custom/config/dir';
		t.is(getConfigDir(), '/custom/config/dir');
		t.true(getVoiceBinDir().startsWith(join('/custom/config/dir')));
	} finally {
		if (original !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = original;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test('ASSET_CHECKSUMS contains non-empty valid sha256 hashes for all required assets', (t) => {
	const requiredAssets = [
		'piper_linux_x86_64.tar.gz',
		'piper_linux_aarch64.tar.gz',
		'piper_windows_amd64.zip',
		'en_US-lessac-medium.onnx',
		'en_US-lessac-medium.onnx.json',
		'ggml-base.en.bin',
		'whisper-bin-x64.zip',
		'whisper-source-v1.8.2.tar.gz',
	];

	for (const asset of requiredAssets) {
		const hash = ASSET_CHECKSUMS[asset];
		t.truthy(hash, `Checksum must exist for ${asset}`);
		t.is(hash.length, 64, `Checksum for ${asset} must be a 64-char hex SHA256 string`);
		t.regex(hash, /^[a-f0-9]{64}$/i, `Checksum for ${asset} must be hex`);
	}
});

test('installDependencies exercises real URL construction and SHA256 verification', async (t) => {
	const downloaded: { url: string; destPath: string; expectedSha256?: string }[] = [];
	const executed: string[] = [];
	const progressLogs: { step: string; percent: number }[] = [];

	const mockDownloadFn = async (url: string, destPath: string, expectedSha256?: string) => {
		downloaded.push({ url, destPath, expectedSha256 });
	};

	const mockExecRunner = async (cmd: string, args: string[]) => {
		executed.push(`${cmd} ${args.join(' ')}`);
	};

	await installDependencies({
		onProgress: (step, percent) => {
			progressLogs.push({ step, percent });
		},
		downloadFn: mockDownloadFn,
		execRunner: mockExecRunner,
		commandChecker: async () => true,
	});

	// Verify progress was logged and reached 100%
	t.true(progressLogs.length > 0);
	t.is(progressLogs.at(-1)?.percent, 100);

	// Verify downloads happened through real URL construction
	t.true(downloaded.length > 0, 'Downloads must be triggered with constructed URLs');
	for (const item of downloaded) {
		t.true(item.url.startsWith('https://'), `Downloaded URL must be HTTPS: ${item.url}`);
		t.truthy(item.expectedSha256, `Downloaded URL must have a pinned SHA256: ${item.url}`);
		t.is(item.expectedSha256?.length, 64);
	}
});

test('installDependencies handles non-root sudo error gracefully on Linux', async (t) => {
	if (process.platform !== 'linux' || process.getuid?.() === 0) {
		t.pass();
		return;
	}

	await t.throwsAsync(
		async () => {
			await installDependencies({
				execRunner: async (cmd: string) => {
					if (cmd === 'sudo') {
						throw new Error('sudo: a password is required');
					}
				},
				downloadFn: async () => {},
			});
		},
		{ message: /root\/sudo permissions required/i },
	);
});

test('installDependencies fails gracefully on download failure', async (t) => {
	await t.throwsAsync(
		async () => {
			await installDependencies({
				execRunner: async () => {},
				downloadFn: async () => {
					throw new Error('SHA256 checksum mismatch');
				},
			});
		},
		{ message: /failed/i },
	);
});

test.serial('checkDependenciesInstalled reports whisper missing when the ggml model is absent', async (t) => {
	rmSync(join(getVoiceBinDir(), 'ggml-base.en.bin'), {force: true});
	const result = await checkDependenciesInstalled(async () => true);
	t.false(result.installed);
	t.deepEqual(result.missing, ['whisper']);
	t.false(result.details.whisper);
});

test.serial('checkDependenciesInstalled honours WHISPER_MODEL for the model check', async (t) => {
	const original = process.env.WHISPER_MODEL;
	const customModel = join(testConfigDir, 'custom-model.bin');
	t.teardown(() => {
		if (original === undefined) delete process.env.WHISPER_MODEL;
		else process.env.WHISPER_MODEL = original;
		rmSync(customModel, {force: true});
	});
	process.env.WHISPER_MODEL = customModel;
	t.is(getWhisperModelPath(), customModel);
	t.false((await checkDependenciesInstalled(async () => true)).details.whisper);
	writeFileSync(customModel, 'model');
	t.true((await checkDependenciesInstalled(async () => true)).installed);
});

test.serial('installDependencies downloads the checksummed whisper model on every platform', async (t) => {
	rmSync(join(getVoiceBinDir(), 'ggml-base.en.bin'), {force: true});
	const downloaded: {url: string; destPath: string; expectedSha256?: string}[] = [];
	await installDependencies({
		execRunner: async () => {},
		commandChecker: async () => true,
		downloadFn: async (url, destPath, expectedSha256) => {
			downloaded.push({url, destPath, expectedSha256});
		},
	});
	const model = downloaded.find(d => d.url.endsWith('/ggml-base.en.bin'));
	t.truthy(model, `no whisper model download on ${process.platform}`);
	t.is(model?.destPath, join(getVoiceBinDir(), 'ggml-base.en.bin'));
	t.is(model?.expectedSha256, ASSET_CHECKSUMS['ggml-base.en.bin']);
});

test.serial('macOS: a failed Piper install still fetches the whisper model, with monotonic progress', async (t) => {
	if (process.platform !== 'darwin') {
		t.pass('darwin-only install branch');
		return;
	}
	rmSync(join(getVoiceBinDir(), 'ggml-base.en.bin'), {force: true});
	rmSync(join(getVoiceBinDir(), 'piper'), {force: true});
	const downloaded: string[] = [];
	const progress: number[] = [];
	await t.throwsAsync(
		installDependencies({
			execRunner: async (command, args) => {
				if (args.includes('pip')) throw new Error('piper install failed');
			},
			commandChecker: async cmd => cmd === 'rec' || cmd === 'whisper-cli',
			onProgress: (_message, percent) => {
				progress.push(percent);
			},
			downloadFn: async url => {
				downloaded.push(url);
			},
		}),
		{message: /piper install failed[\s\S]*PIPER_CMD/},
	);
	t.true(downloaded.some(url => url.endsWith('/ggml-base.en.bin')));
	t.deepEqual(progress, [...progress].sort((a, b) => a - b));
});

test('tailOutput keeps only the last non-empty lines', t => {
	const text = Array.from({length: 30}, (_, i) => `line ${i}`).join('\n');
	const tail = tailOutput(`${text}\n\n`, 3);
	t.is(tail, 'line 27\nline 28\nline 29');
});

test('defaultExec pipes output and reports its tail on failure', async t => {
	const error = await t.throwsAsync(
		defaultExec(process.execPath, [
			'-e',
			"console.log('building'); console.error('fatal: no compiler'); process.exit(3)",
		]),
	);
	t.regex(error?.message ?? '', /exit code 3/);
	t.regex(error?.message ?? '', /building\nfatal: no compiler/);
});

test('defaultExec resolves on success', async t => {
	await t.notThrowsAsync(
		defaultExec(process.execPath, ['-e', "console.log('ok')"]),
	);
});

// The output a real `brew install sox whisper-cpp` printed with Intel Homebrew
// under Rosetta on an M4 Mac: warnings, no "Error:" line, exit code 1.
const TIER3_BREW_OUTPUT = `Command brew install sox whisper-cpp failed with exit code 1:
Warning: Your Xcode (26.6) is outdated.
Please update to Xcode 27.0 (or delete it).
Xcode can be updated from the App Store.
Warning: A newer Command Line Tools release is available.
Update them from Software Update in System Settings.
This is a Tier 3 configuration:
  https://docs.brew.sh/Support-Tiers#tier-3
You can report issues with Tier 3 configurations to Homebrew/* repositories!
Read the above document before opening any issues or PRs.`;

test('explainBrewFailure names Intel Homebrew under Rosetta and the fix, not the raw warnings', t => {
	const message = explainBrewFailure(TIER3_BREW_OUTPUT, ['sox', 'whisper.cpp'], {
		brewPath: '/usr/local/bin/brew',
		appleSilicon: true,
	});
	t.regex(message, /Intel build, running under Rosetta/);
	t.regex(message, /\/opt\/homebrew/);
	t.regex(message, /brew install sox whisper\.cpp/);
	t.notRegex(message, /report issues with Tier 3/);
	t.true(message.split('\n').length <= 3);
});

test('explainBrewFailure explains an outdated Xcode on a supported setup', t => {
	const message = explainBrewFailure(
		'Warning: Your Xcode (26.6) is outdated.\nError: whisper.cpp: failed to build',
		['whisper.cpp'],
		{brewPath: '/opt/homebrew/bin/brew', appleSilicon: true},
	);
	t.regex(message, /newer Xcode or Command Line Tools/);
	t.notRegex(message, /Rosetta/);
});

test('explainBrewFailure falls back to Homebrew\'s own Error lines', t => {
	const message = explainBrewFailure(
		'==> Fetching sox\nWarning: something unrelated\nError: No such keg: /opt/homebrew/Cellar/sox',
		['sox'],
		{brewPath: '/opt/homebrew/bin/brew', appleSilicon: true},
	);
	t.regex(message, /Error: No such keg/);
	t.notRegex(message, /something unrelated/);
});

test.serial('macOS: Homebrew installs only the missing formulae, under their current names', async t => {
	if (process.platform !== 'darwin') {
		t.pass('darwin-only install branch');
		return;
	}
	const calls: string[][] = [];
	await installDependencies({
		execRunner: async (command, args) => {
			calls.push([command, ...args]);
		},
		downloadFn: async () => {},
		// sox's `rec` is already installed, whisper-cli is not.
		commandChecker: async cmd => cmd === 'rec' || cmd.includes('piper'),
		brewEnvironment: {brewPath: '/opt/homebrew/bin/brew', appleSilicon: true},
	});
	const brewCalls = calls.filter(call => call[0].endsWith('brew'));
	t.deepEqual(brewCalls, [['/opt/homebrew/bin/brew', 'install', 'whisper.cpp']]);
});

test.serial('macOS: nothing is asked of Homebrew when sox and whisper-cli are present', async t => {
	if (process.platform !== 'darwin') {
		t.pass('darwin-only install branch');
		return;
	}
	const calls: string[][] = [];
	await installDependencies({
		execRunner: async (command, args) => {
			calls.push([command, ...args]);
		},
		downloadFn: async () => {},
		commandChecker: async cmd =>
			cmd === 'rec' || cmd === 'whisper-cli' || cmd === 'piper',
		brewEnvironment: {brewPath: '/opt/homebrew/bin/brew', appleSilicon: true},
	});
	t.deepEqual(calls, []);
});

test.serial('macOS: a failed Homebrew install throws the short explanation', async t => {
	if (process.platform !== 'darwin') {
		t.pass('darwin-only install branch');
		return;
	}
	const error = await t.throwsAsync(
		installDependencies({
			execRunner: async command => {
				if (command.endsWith('brew')) throw new Error(TIER3_BREW_OUTPUT);
			},
			downloadFn: async () => {},
			commandChecker: async () => false,
			brewEnvironment: {brewPath: '/usr/local/bin/brew', appleSilicon: true},
		}),
	);
	t.regex(error?.message ?? '', /running under Rosetta/);
	t.regex(error?.message ?? '', /brew install sox whisper\.cpp/);
	t.notRegex(error?.message ?? '', /Read the above document/);
});

test.serial('macOS: a Piper that does not run is replaced by the native build', async t => {
	if (process.platform !== 'darwin') {
		t.pass('darwin-only install branch');
		return;
	}
	const piperBin = join(getVoiceBinDir(), 'piper');
	mkdirSync(getVoiceBinDir(), {recursive: true});
	writeFileSync(piperBin, 'broken');
	t.teardown(() => rmSync(piperBin, {force: true}));
	const venvPiper = join(getVoiceBinDir(), 'piper-venv', 'bin', 'piper');
	const calls: string[][] = [];
	await installDependencies({
		execRunner: async (command, args) => {
			calls.push([command, ...args]);
		},
		downloadFn: async () => {},
		commandChecker: async cmd =>
			cmd === 'rec' || cmd === 'whisper-cli' || cmd === venvPiper,
	});
	t.true(calls.some(call => call.includes('piper-tts==1.4.2')));
	t.is(readlinkSync(piperBin), venvPiper);
});

test.serial('resolveCommand prefers the copy that runs', async t => {
	if (process.platform === 'win32') {
		t.pass('uses POSIX scripts');
		return;
	}
	const pathDir = mkdtempSync(join(tmpdir(), 'nanocoder-voice-path-'));
	const originalPath = process.env.PATH;
	process.env.PATH = `${pathDir}:${originalPath}`;
	mkdirSync(getVoiceBinDir(), {recursive: true});
	const script = (path: string, code: number) =>
		writeFileSync(path, `#!/bin/sh\nexit ${code}\n`, {mode: 0o755});
	const local = (name: string) => join(getVoiceBinDir(), name);
	t.teardown(() => {
		process.env.PATH = originalPath;
		rmSync(pathDir, {recursive: true, force: true});
		rmSync(local('tool-a'), {force: true});
		rmSync(local('tool-b'), {force: true});
	});
	script(local('tool-a'), 1);
	script(join(pathDir, 'tool-a'), 0);
	script(local('tool-b'), 0);
	script(join(pathDir, 'tool-b'), 1);
	t.is(await resolveCommand('tool-a'), 'tool-a');
	t.is(await resolveCommand('tool-b'), local('tool-b'));
});
