import crypto from 'node:crypto';
import {
	chmodSync,
	createWriteStream,
	existsSync,
	mkdirSync,
	rmSync,
	symlinkSync,
	unlinkSync,
} from 'node:fs';
import https from 'node:https';
import {cpus, homedir} from 'node:os';
import {delimiter, join} from 'node:path';
import {platform} from 'node:process';
import crossSpawn from 'cross-spawn';

export interface DependencyCheckResult {
	installed: boolean;
	missing: ('sox' | 'whisper' | 'piper')[];
	details: {
		sox: boolean;
		whisper: boolean;
		piper: boolean;
	};
}

export type DownloadFunction = (
	url: string,
	destPath: string,
	expectedSha256?: string,
) => Promise<void>;

export type ExecFunction = (command: string, args: string[]) => Promise<void>;

export interface InstallDependenciesOptions {
	onProgress?: (step: string, percent: number) => void;
	execRunner?: ExecFunction;
	downloadFn?: DownloadFunction;
	/** Decides which tools are already installed. Defaults to running them. */
	commandChecker?: CommandChecker;
	/** Homebrew details for the macOS branch. Detected when omitted. */
	brewEnvironment?: BrewEnvironment;
}

export interface BrewEnvironment {
	/** The `brew` executable to run. */
	brewPath: string;
	/** Whether this is an Apple silicon Mac. */
	appleSilicon: boolean;
}

const NATIVE_BREW = '/opt/homebrew/bin/brew';
const INTEL_BREW_PREFIX = '/usr/local';

/**
 * Which Homebrew to use. On Apple silicon a native install in /opt/homebrew
 * wins over an Intel one in /usr/local even when that comes first on PATH:
 * the Intel build runs under Rosetta and has no prebuilt packages there.
 */
export function detectBrewEnvironment(): BrewEnvironment {
	const appleSilicon = /^Apple/i.test(cpus()[0]?.model ?? '');
	if (appleSilicon && existsSync(NATIVE_BREW)) {
		return {brewPath: NATIVE_BREW, appleSilicon};
	}
	for (const dir of (process.env.PATH ?? '').split(delimiter)) {
		if (dir && existsSync(join(dir, 'brew'))) {
			return {brewPath: join(dir, 'brew'), appleSilicon};
		}
	}
	return {brewPath: 'brew', appleSilicon};
}

/**
 * A short, actionable reason for a failed `brew install`, instead of
 * Homebrew's full output, which is mostly unrelated warnings. Ends with the
 * command to rerun for the full output.
 */
export function explainBrewFailure(
	output: string,
	formulae: string[],
	env: BrewEnvironment,
): string {
	const rerun = `To see Homebrew's full output, run: brew install ${formulae.join(' ')}`;
	const intelBrewOnAppleSilicon =
		env.appleSilicon && env.brewPath.startsWith(`${INTEL_BREW_PREFIX}/`);
	if (intelBrewOnAppleSilicon || /Tier 3/i.test(output)) {
		const why = intelBrewOnAppleSilicon
			? 'Homebrew in /usr/local is the Intel build, running under Rosetta on this Apple silicon Mac.'
			: 'Homebrew reports an unsupported (Tier 3) setup.';
		return [
			`Homebrew could not install ${formulae.join(' and ')}. ${why} It has no prebuilt packages for that setup, so it tried to compile them and failed.`,
			'Install native Homebrew in /opt/homebrew (https://brew.sh), or update Xcode and the Command Line Tools, then run /voice again.',
			rerun,
		].join('\n');
	}
	if (
		/Xcode .*is (outdated|too old)/i.test(output) ||
		/Command Line Tools .*(outdated|release is available|too old)/i.test(output)
	) {
		return [
			`Homebrew needs a newer Xcode or Command Line Tools to compile ${formulae.join(' and ')}.`,
			'Update them in Software Update (Xcode from the App Store), then run /voice again.',
			rerun,
		].join('\n');
	}
	const errors = output
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.startsWith('Error:'))
		.slice(0, 3);
	const reason =
		errors.length > 0
			? errors.join('\n')
			: output.split(/\r?\n/).filter(Boolean).slice(-3).join('\n');
	return [
		`Homebrew could not install ${formulae.join(' and ')}.`,
		reason,
		rerun,
	]
		.filter(Boolean)
		.join('\n');
}

export type CommandChecker = (cmd: string, args?: string[]) => Promise<boolean>;

export const ASSET_CHECKSUMS: Record<string, string> = {
	'piper_linux_x86_64.tar.gz':
		'a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992',
	'piper_linux_aarch64.tar.gz':
		'fea0fd2d87c54dbc7078d0f878289f404bd4d6eea6e7444a77835d1537ab88eb',
	'piper_windows_amd64.zip':
		'f3c58906402b24f3a96d92145f58acba6d86c9b5db896d207f78dc80811efcea',
	'en_US-lessac-medium.onnx':
		'5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f',
	'en_US-lessac-medium.onnx.json':
		'efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0',
	'ggml-base.en.bin':
		'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
	'whisper-bin-x64.zip':
		'b1514ebc099765e39fa37eb780b92a140a94c86bb0b3b3d98226b38825979732',
	'whisper-source-v1.8.2.tar.gz':
		'bcee25589bb8052d9e155369f6759a05729a2022d2a8085c1aa4345108523077',
};

async function defaultCheckCommand(
	cmd: string,
	args: string[] = ['--version'],
): Promise<boolean> {
	return new Promise(resolve => {
		try {
			const proc = crossSpawn.spawn(cmd, args, {stdio: 'ignore'});
			proc.on('close', code => resolve(code === 0));
			proc.on('error', () => resolve(false));
		} catch {
			resolve(false);
		}
	});
}

export function getConfigDir(): string {
	if (process.env.NANOCODER_CONFIG_DIR) {
		return process.env.NANOCODER_CONFIG_DIR;
	}
	let baseConfigPath: string;
	switch (process.platform) {
		case 'win32':
			baseConfigPath =
				process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
			break;
		case 'darwin':
			baseConfigPath = join(homedir(), 'Library', 'Preferences');
			break;
		default:
			baseConfigPath =
				process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
	}
	return join(baseConfigPath, 'nanocoder');
}

export function getVoiceBinDir(): string {
	return join(getConfigDir(), 'voice-bin');
}

export const WHISPER_MODEL_FILE = 'ggml-base.en.bin';
const WHISPER_MODEL_URL = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL_FILE}`;

/**
 * Path of the Whisper ggml model the STT step will load: `WHISPER_MODEL` when
 * set, otherwise the model the installer downloads into voice-bin.
 */
export function getWhisperModelPath(): string {
	return (
		process.env.WHISPER_MODEL || join(getVoiceBinDir(), WHISPER_MODEL_FILE)
	);
}

/**
 * Downloads the checksummed Whisper model into voice-bin unless it is
 * already there. Shared by every platform branch of the installer.
 */
async function ensureWhisperModel(
	binDir: string,
	downloadFn: DownloadFunction,
): Promise<void> {
	const modelPath = join(binDir, WHISPER_MODEL_FILE);
	if (existsSync(modelPath)) return;
	await downloadFn(
		WHISPER_MODEL_URL,
		modelPath,
		ASSET_CHECKSUMS[WHISPER_MODEL_FILE],
	);
}

/**
 * Whether a tool runs, from PATH or from voice-bin (where the installer puts
 * its own copies). For whisper, older install names count too.
 */
async function findCommand(
	cmd: string,
	args: string[],
	check: CommandChecker,
): Promise<string | undefined> {
	if (await check(cmd, args)) return cmd;

	const winExt = platform === 'win32' ? '.exe' : '';
	const names = cmd === 'whisper-cli' ? [cmd, 'whisper-cpp', 'whisper'] : [cmd];
	for (const name of names) {
		const localBin = join(getVoiceBinDir(), `${name}${winExt}`);
		if (existsSync(localBin) && (await check(localBin, args))) return localBin;
	}
	return undefined;
}

async function isCommandAvailable(
	cmd: string,
	args: string[],
	check: CommandChecker,
): Promise<boolean> {
	return (await findCommand(cmd, args, check)) !== undefined;
}

const resolvedCommands = new Map<string, string>();

/**
 * The copy of a tool to run: the same one the dependency check accepted, so a
 * broken copy in voice-bin never hides a working one on PATH.
 */
export async function resolveCommand(cmd: string): Promise<string> {
	const cached = resolvedCommands.get(cmd);
	if (cached) return cached;
	const found = await findCommand(cmd, ['--help'], defaultCheckCommand);
	if (found) resolvedCommands.set(cmd, found);
	return found ?? cmd;
}

const PIPER_PACKAGE = 'piper-tts==1.4.2';

/**
 * Piper's old macOS release archives are Intel-only and lack the libraries
 * they link to, so install the maintained native build from PyPI instead.
 */
async function installMacPiper(
	binDir: string,
	run: ExecFunction,
	check: CommandChecker,
): Promise<void> {
	const venv = join(binDir, 'piper-venv');
	const piperBin = join(binDir, 'piper');
	rmSync(venv, {recursive: true, force: true});
	rmSync(piperBin, {recursive: true, force: true});
	try {
		await run('python3', ['-m', 'venv', venv]);
		await run(join(venv, 'bin', 'python3'), [
			'-m',
			'pip',
			'install',
			'--disable-pip-version-check',
			'--only-binary=:all:',
			PIPER_PACKAGE,
		]);
		const installed = join(venv, 'bin', 'piper');
		if (!(await check(installed, ['--help']))) {
			throw new Error('The installed Piper does not run.');
		}
		symlinkSync(installed, piperBin);
	} catch (err) {
		rmSync(venv, {recursive: true, force: true});
		throw new Error(
			[
				'Piper could not be installed.',
				err instanceof Error ? err.message : String(err),
				'Python 3.9 or newer is needed. You can also install Piper yourself (for example: pipx install piper-tts) or set PIPER_CMD, then run /voice again.',
			].join('\n'),
		);
	}
}

/**
 * Checks whether sox, whisper-cli/whisper.cpp, and piper are available on the system or in voice-bin.
 */
export async function checkDependenciesInstalled(
	customCheck?: CommandChecker,
): Promise<DependencyCheckResult> {
	const check = customCheck || defaultCheckCommand;

	const recCmd = process.env.REC_CMD || (platform === 'win32' ? 'sox' : 'rec');
	const whisperCmd = process.env.WHISPER_CMD || 'whisper-cli';
	const piperCmd = process.env.PIPER_CMD || 'piper';

	const [soxOk, whisperBinOk, piperOk] = await Promise.all([
		isCommandAvailable(
			recCmd,
			platform === 'win32' ? ['--version'] : ['--help'],
			check,
		),
		isCommandAvailable(whisperCmd, ['--help'], check),
		isCommandAvailable(piperCmd, ['--help'], check),
	]);

	// whisper-cli is useless without its model: Homebrew's whisper.cpp ships
	// no model, so a present binary alone must not count as installed.
	const whisperOk = whisperBinOk && existsSync(getWhisperModelPath());

	const missing: ('sox' | 'whisper' | 'piper')[] = [];
	if (!soxOk) missing.push('sox');
	if (!whisperOk) missing.push('whisper');
	if (!piperOk) missing.push('piper');

	return {
		installed: missing.length === 0,
		missing,
		details: {
			sox: soxOk,
			whisper: whisperOk,
			piper: piperOk,
		},
	};
}

const OUTPUT_TAIL_BYTES = 4096;
const OUTPUT_TAIL_LINES = 15;

/**
 * Keeps the last `OUTPUT_TAIL_BYTES` of a child's combined output and returns
 * its final non-empty lines, so a failure can say why without the child ever
 * writing to the terminal the TUI owns.
 */
export function tailOutput(chunks: string, maxLines = OUTPUT_TAIL_LINES) {
	return chunks
		.split(/\r?\n|\r/)
		.map(line => line.trimEnd())
		.filter(line => line.length > 0)
		.slice(-maxLines)
		.join('\n');
}

/**
 * Runs an installer step with its output piped, not inherited: an inherited
 * stdout lets brew/make/cmake draw over the Ink UI. On failure the error
 * carries a short tail of the output.
 */
export async function defaultExec(
	command: string,
	args: string[],
): Promise<void> {
	return new Promise((resolve, reject) => {
		let tail = '';
		const append = (data: Buffer) => {
			tail += data.toString();
			if (tail.length > OUTPUT_TAIL_BYTES) {
				tail = tail.slice(-OUTPUT_TAIL_BYTES);
			}
		};
		const proc = crossSpawn.spawn(command, args, {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		proc.stdout?.on('data', append);
		proc.stderr?.on('data', append);
		proc.on('close', code => {
			if (code === 0) {
				resolve();
				return;
			}
			const output = tailOutput(tail);
			reject(
				new Error(
					`Command ${command} ${args.join(' ')} failed with exit code ${code}` +
						(output ? `:\n${output}` : ''),
				),
			);
		});
		proc.on('error', err => {
			reject(new Error(`Failed to execute ${command}: ${err.message}`));
		});
	});
}

export function defaultDownloadFile(
	url: string,
	destPath: string,
	expectedSha256?: string,
	maxRedirects = 5,
): Promise<void> {
	return new Promise((resolve, reject) => {
		if (maxRedirects <= 0) {
			return reject(new Error(`Too many redirects downloading ${url}`));
		}

		// Enforce HTTPS-only to prevent protocol downgrade attacks
		if (!url.startsWith('https://')) {
			return reject(
				new Error(
					`Insecure download protocol rejected: ${url} (must be https://)`,
				),
			);
		}

		const request = https.get(
			url,
			{headers: {'User-Agent': 'nanocoder-voice-installer'}},
			response => {
				if (
					response.statusCode === 301 ||
					response.statusCode === 302 ||
					response.statusCode === 307 ||
					response.statusCode === 308
				) {
					const redirectUrl = response.headers.location;
					if (!redirectUrl) {
						return reject(
							new Error(`Redirect without location header downloading ${url}`),
						);
					}
					// Verify redirect target is also HTTPS
					const resolvedRedirect = new URL(redirectUrl, url).toString();
					if (!resolvedRedirect.startsWith('https://')) {
						return reject(
							new Error(
								`Insecure redirect downgrade rejected: ${resolvedRedirect}`,
							),
						);
					}
					return defaultDownloadFile(
						resolvedRedirect,
						destPath,
						expectedSha256,
						maxRedirects - 1,
					)
						.then(resolve)
						.catch(reject);
				}

				if (response.statusCode !== 200) {
					return reject(
						new Error(`HTTP ${response.statusCode} downloading ${url}`),
					);
				}

				const file = createWriteStream(destPath);
				const hash = crypto.createHash('sha256');

				response.on('data', chunk => {
					hash.update(chunk);
				});

				response.pipe(file);
				file.on('finish', () => {
					file.close(() => {
						if (expectedSha256) {
							const computedSha256 = hash.digest('hex');
							if (
								computedSha256.toLowerCase() !== expectedSha256.toLowerCase()
							) {
								try {
									unlinkSync(destPath);
								} catch {}
								return reject(
									new Error(
										`SHA256 checksum mismatch for ${url}:\nExpected: ${expectedSha256}\nReceived: ${computedSha256}`,
									),
								);
							}
						}
						resolve();
					});
				});
				file.on('error', err => {
					try {
						unlinkSync(destPath);
					} catch {}
					reject(err);
				});
			},
		);

		request.on('error', err => {
			try {
				unlinkSync(destPath);
			} catch {}
			reject(err);
		});
	});
}

/**
 * Installs missing voice dependencies based on the host OS.
 */
export async function installDependencies(
	options: InstallDependenciesOptions = {},
): Promise<void> {
	const {onProgress, execRunner, downloadFn = defaultDownloadFile} = options;
	const run = execRunner || defaultExec;

	onProgress?.('Detecting system package manager...', 10);
	const binDir = getVoiceBinDir();

	if (!existsSync(binDir)) {
		mkdirSync(binDir, {recursive: true});
	}

	if (platform === 'darwin') {
		// Only ask Homebrew for what is missing: a working sox or whisper-cli
		// already on the system needs no install (and no compile).
		const check = options.commandChecker ?? defaultCheckCommand;
		const recCmd = process.env.REC_CMD || 'rec';
		const whisperCmd = process.env.WHISPER_CMD || 'whisper-cli';
		const piperCmd = process.env.PIPER_CMD || 'piper';
		const [haveSox, haveWhisper] = await Promise.all([
			isCommandAvailable(recCmd, ['--help'], check),
			isCommandAvailable(whisperCmd, ['--help'], check),
		]);
		const formulae = [
			...(haveSox ? [] : ['sox']),
			...(haveWhisper ? [] : ['whisper.cpp']),
		];
		if (formulae.length > 0) {
			const brew = options.brewEnvironment ?? detectBrewEnvironment();
			onProgress?.(`Installing ${formulae.join(' and ')} via Homebrew...`, 30);
			try {
				await run(brew.brewPath, ['install', ...formulae]);
				onProgress?.('Homebrew packages installed successfully.', 50);
			} catch (err) {
				throw new Error(
					explainBrewFailure(
						err instanceof Error ? err.message : String(err),
						formulae,
						brew,
					),
				);
			}
		}

		// The Whisper model is what speech-to-text needs, so fetch it on its own
		// first: a failed Piper (text-to-speech) download must not skip it.
		onProgress?.('Fetching Whisper ggml model...', 60);
		try {
			await ensureWhisperModel(binDir, downloadFn);
		} catch (err) {
			throw new Error(
				`macOS Whisper model download failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		onProgress?.('Installing Piper TTS & voice model...', 70);
		const piperModel = join(binDir, 'en_US-lessac-medium.onnx');
		const piperConfig = join(binDir, 'en_US-lessac-medium.onnx.json');

		const modelUrl =
			'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx';
		const configUrl =
			'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json';

		try {
			if (!(await isCommandAvailable(piperCmd, ['--help'], check))) {
				await installMacPiper(binDir, run, check);
			}

			if (!existsSync(piperModel)) {
				await downloadFn(
					modelUrl,
					piperModel,
					ASSET_CHECKSUMS['en_US-lessac-medium.onnx'],
				);
			}
			if (!existsSync(piperConfig)) {
				await downloadFn(
					configUrl,
					piperConfig,
					ASSET_CHECKSUMS['en_US-lessac-medium.onnx.json'],
				);
			}
		} catch (err) {
			throw new Error(
				`Text-to-speech setup failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		onProgress?.('macOS voice setup complete.', 95);
	} else if (platform === 'linux') {
		onProgress?.('Installing sox via apt...', 30);
		try {
			const isRoot =
				typeof process.getuid === 'function' && process.getuid() === 0;
			if (isRoot) {
				await run('apt-get', ['update']);
				await run('apt-get', ['install', '-y', 'sox']);
			} else {
				try {
					await run('sudo', ['-n', 'apt-get', 'update']);
					await run('sudo', ['-n', 'apt-get', 'install', '-y', 'sox']);
				} catch {
					throw new Error(
						'Failed to install sox via apt-get: root/sudo permissions required. Please run manually: sudo apt install sox',
					);
				}
			}
			onProgress?.('sox installed successfully.', 45);
		} catch (err) {
			throw new Error(
				'Linux installation failed for sox: ' +
					(err instanceof Error ? err.message : String(err)),
			);
		}

		onProgress?.('Fetching whisper.cpp binary & ggml model...', 65);
		const whisperBin = join(binDir, 'whisper-cli');

		try {
			await ensureWhisperModel(binDir, downloadFn);

			if (!existsSync(whisperBin)) {
				// Build whisper.cpp from verified release source tarball
				const sourceTarUrl =
					'https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.8.2.tar.gz';
				const sourceTarPath = join(binDir, 'whisper-source.tar.gz');
				await downloadFn(
					sourceTarUrl,
					sourceTarPath,
					ASSET_CHECKSUMS['whisper-source-v1.8.2.tar.gz'],
				);
				const srcDir = join(binDir, 'whisper.cpp-1.8.2');
				await run('tar', ['-xzf', sourceTarPath, '-C', binDir]);
				try {
					unlinkSync(sourceTarPath);
				} catch {}

				try {
					await run('cmake', [
						'-B',
						join(srcDir, 'build'),
						srcDir,
						'-DWHISPER_BUILD_TESTS=OFF',
						'-DWHISPER_BUILD_EXAMPLES=ON',
					]);
					await run('cmake', [
						'--build',
						join(srcDir, 'build'),
						'--config',
						'Release',
						'--target',
						'whisper-cli',
					]);
					const builtBin = join(srcDir, 'build', 'bin', 'whisper-cli');
					if (existsSync(builtBin)) {
						await run('cp', [builtBin, whisperBin]);
						chmodSync(whisperBin, 0o755);
					}
				} catch {
					// Fallback to make if cmake not available
					await run('make', ['-C', srcDir, 'whisper-cli']);
					const builtBin = join(srcDir, 'whisper-cli');
					if (existsSync(builtBin)) {
						await run('cp', [builtBin, whisperBin]);
						chmodSync(whisperBin, 0o755);
					}
				}
			}
		} catch (err) {
			throw new Error(
				`Failed to set up whisper.cpp binary or model: ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		onProgress?.('Fetching piper TTS binary & voice model...', 85);
		const piperBin = join(binDir, 'piper');
		const piperModel = join(binDir, 'en_US-lessac-medium.onnx');
		const piperConfig = join(binDir, 'en_US-lessac-medium.onnx.json');

		const isArm64 = process.arch === 'arm64';
		const piperAsset = isArm64
			? 'piper_linux_aarch64.tar.gz'
			: 'piper_linux_x86_64.tar.gz';
		const piperUrl = `https://github.com/rhasspy/piper/releases/download/2023.11.14-2/${piperAsset}`;
		const piperChecksum = ASSET_CHECKSUMS[piperAsset];

		const piperModelUrl =
			'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx';
		const piperConfigUrl =
			'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json';

		try {
			if (!existsSync(piperBin)) {
				const tarPath = join(binDir, 'piper.tar.gz');
				await downloadFn(piperUrl, tarPath, piperChecksum);
				await run('tar', [
					'-xzf',
					tarPath,
					'-C',
					binDir,
					'--strip-components=1',
				]);
				try {
					unlinkSync(tarPath);
				} catch {}
				if (existsSync(piperBin)) {
					chmodSync(piperBin, 0o755);
				}
			}

			if (!existsSync(piperModel)) {
				await downloadFn(
					piperModelUrl,
					piperModel,
					ASSET_CHECKSUMS['en_US-lessac-medium.onnx'],
				);
			}
			if (!existsSync(piperConfig)) {
				await downloadFn(
					piperConfigUrl,
					piperConfig,
					ASSET_CHECKSUMS['en_US-lessac-medium.onnx.json'],
				);
			}
		} catch (err) {
			throw new Error(
				`Failed to download piper binary or model: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		onProgress?.('Linux voice setup complete.', 95);
	} else if (platform === 'win32') {
		onProgress?.('Attempting Windows installation via winget...', 30);
		let wingetSuccess = false;
		try {
			await run('winget', [
				'install',
				'--id',
				'Sox.Sox',
				'-e',
				'--accept-source-agreements',
				'--accept-package-agreements',
			]);
			wingetSuccess = true;
			onProgress?.('sox installed via winget.', 50);
		} catch {
			onProgress?.(
				'winget unavailable or failed. Setting up sox binary...',
				40,
			);
		}

		if (!wingetSuccess) {
			const soxBin = join(binDir, 'sox.exe');
			if (!existsSync(soxBin)) {
				onProgress?.(
					'Note: sox.exe required on Windows. Please install sox via winget or add to PATH.',
					45,
				);
			}
		}

		onProgress?.('Fetching whisper.cpp & piper Windows binaries...', 70);
		const whisperBin = join(binDir, 'whisper-cli.exe');
		const piperBin = join(binDir, 'piper.exe');
		const piperModel = join(binDir, 'en_US-lessac-medium.onnx');
		const piperConfig = join(binDir, 'en_US-lessac-medium.onnx.json');

		try {
			const piperModelUrl =
				'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx';
			const piperConfigUrl =
				'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json';

			await ensureWhisperModel(binDir, downloadFn);
			if (!existsSync(piperModel)) {
				await downloadFn(
					piperModelUrl,
					piperModel,
					ASSET_CHECKSUMS['en_US-lessac-medium.onnx'],
				);
			}
			if (!existsSync(piperConfig)) {
				await downloadFn(
					piperConfigUrl,
					piperConfig,
					ASSET_CHECKSUMS['en_US-lessac-medium.onnx.json'],
				);
			}

			const whisperZipUrl =
				'https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.2/whisper-bin-x64.zip';
			const piperZipUrl =
				'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip';

			if (!existsSync(whisperBin)) {
				const zipPath = join(binDir, 'whisper.zip');
				await downloadFn(
					whisperZipUrl,
					zipPath,
					ASSET_CHECKSUMS['whisper-bin-x64.zip'],
				);
				await run('powershell', [
					'-Command',
					`Expand-Archive -Path "${zipPath}" -DestinationPath "${binDir}" -Force`,
				]);
				try {
					unlinkSync(zipPath);
				} catch {}
			}

			if (!existsSync(piperBin)) {
				const zipPath = join(binDir, 'piper.zip');
				await downloadFn(
					piperZipUrl,
					zipPath,
					ASSET_CHECKSUMS['piper_windows_amd64.zip'],
				);
				await run('powershell', [
					'-Command',
					`Expand-Archive -Path "${zipPath}" -DestinationPath "${binDir}" -Force`,
				]);
				try {
					unlinkSync(zipPath);
				} catch {}
			}
		} catch (err) {
			throw new Error(
				`Windows binary/model download failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		onProgress?.('Windows voice setup complete.', 95);
	} else {
		throw new Error(
			'Unsupported platform for automatic voice dependency installation: ' +
				platform,
		);
	}

	onProgress?.('Installation completed successfully.', 100);
}
