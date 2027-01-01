import {type ChildProcess, spawn, spawnSync} from 'node:child_process';
import {lstatSync, readlinkSync, realpathSync, statSync} from 'node:fs';
import {win32} from 'node:path';
import {getLogger} from '@/utils/logging';
import {isWindowsCmd, shellArgs} from '@/utils/shell-args';

export type MxcSpawnPlan = {
	bin: 'mxc';
	wxcExec: string;
	/** Base64 of the JSON request: the policy, the command and its environment. */
	config: string;
	detached: false;
};

type MxcInput = {
	/** cmd.exe; no other shell is supported. */
	shell: string;
	spawnCommand: string;
	cwd: string;
	projectRoot: string;
	tmpDir: string;
	/** Paths in the project root that stay read-only. */
	protectedPaths: string[];
	homeDir: string;
	/** nanocoder's user-level config folder. */
	configDir: string;
	env: NodeJS.ProcessEnv;
};

// Windows' limit for one environment variable, without the final NUL.
const MAX_CONFIG_LENGTH = 32_766;
const PROBE_TIMEOUT_MS = 30_000;

/**
 * `wxc-exec.exe` from `MXC_BIN_DIR` (its `x64` or `arm64` folder, as MXC's own
 * SDK reads it), then from `PATH`. Relative entries are skipped: they would
 * resolve against the project, which commands can write to.
 */
export function findWxcExec(
	env: NodeJS.ProcessEnv = process.env,
	arch: string = process.arch,
	isFile: (path: string) => boolean = isExistingFile,
): string | undefined {
	const dirs = (env.PATH ?? '').split(';');
	const binDir = env.MXC_BIN_DIR?.trim();
	if (binDir) dirs.unshift(win32.join(binDir, arch === 'arm64' ? arch : 'x64'));
	for (const entry of dirs) {
		const dir = entry.trim().replaceAll('"', '');
		if (!/^[a-z]:[\\/]/i.test(dir)) continue;
		const candidate = win32.join(dir, 'wxc-exec.exe');
		if (isFile(candidate)) return candidate;
	}
	return undefined;
}

function isExistingFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Why `wxc-exec --probe` output rules MXC out, or undefined when it doesn't.
 * On every tier but `base-container`, MXC can ignore read-only paths without
 * saying so.
 */
export function mxcProbeError(stdout: string): string | undefined {
	let tier: unknown;
	try {
		tier = (JSON.parse(stdout) as {tier?: unknown} | null)?.tier;
	} catch {
		return 'wxc-exec --probe failed. Reinstall MXC.';
	}
	return tier === 'base-container'
		? undefined
		: 'this version of Windows cannot enforce it. Install the latest Windows 11 updates.';
}

const probed = new Set<string>();

function probeError(wxcExec: string): string | undefined {
	if (probed.has(wxcExec)) return undefined;
	const result = spawnSync(wxcExec, ['--probe'], {
		cwd: win32.dirname(wxcExec),
		encoding: 'utf8',
		timeout: PROBE_TIMEOUT_MS,
		windowsHide: true,
	});
	const error = mxcProbeError(result.status === 0 ? result.stdout : '');
	if (!error) probed.add(wxcExec);
	return error;
}

/**
 * The MXC request for one command: no network, reads everywhere, writes in the
 * project and the per-command temp dir only. In MXC the rule nearest to a path
 * decides.
 *
 * A rule follows the path, not the file, so a read-only path below a folder
 * that commands can rename would not hold. The protected paths are safe because
 * they sit directly in the project root, whose own parent is never writable.
 */
export function mxcRequest(input: MxcInput): object {
	const {shell, spawnCommand, cwd, projectRoot, tmpDir} = input;
	// MXC skips drives that don't exist.
	const drives = Array.from({length: 26}, (_, i) =>
		String.fromCharCode(65 + i).concat(':\\'),
	).filter(drive => drive !== projectRoot.toUpperCase());
	// Windows ignores case in variable names; the last one set wins.
	const env = new Map<string, string>();
	for (const [name, value] of Object.entries(input.env)) {
		if (value !== undefined) env.set(name.toUpperCase(), `${name}=${value}`);
	}
	// Set for nanocoder itself. In the sandbox, `build.bat` runs as usual.
	env.delete('NODEFAULTCURRENTDIRECTORYINEXEPATH');
	return {
		version: '1.0.0',
		containment: 'processcontainer',
		process: {
			commandLine: [`"${shell}"`, ...shellArgs(shell, spawnCommand)].join(' '),
			cwd,
			env: [...env.values()],
		},
		filesystem: {
			readwritePaths: [projectRoot, tmpDir],
			readonlyPaths: [...drives, ...input.protectedPaths],
		},
		network: {
			egress: {default: 'deny'},
			ingress: {default: 'deny', hostLoopback: 'deny'},
		},
		// PowerShell and Python don't start with the UI subsystem disabled.
		ui: {disable: false, clipboard: 'none', injection: false},
	};
}

function isInside(path: string, root: string): boolean {
	const rel = win32.relative(root, path);
	return rel !== '..' && !rel.startsWith('..\\') && !win32.isAbsolute(rel);
}

function isLink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Whether `path` goes through a link in `root`, which commands could replace. */
function goesThroughLinkIn(path: string, root: string): boolean {
	for (let entry = path; win32.dirname(entry) !== entry; ) {
		const parent = win32.dirname(entry);
		if (isLink(entry)) {
			const folder = realpathSync.native(parent);
			const target = win32.resolve(folder, readlinkSync(entry));
			if (isInside(folder, root) || goesThroughLinkIn(target, root))
				return true;
		}
		entry = parent;
	}
	return false;
}

/** `path` with the links in the part that exists resolved. */
function realPath(path: string): string {
	let entry = path;
	while (win32.dirname(entry) !== entry) {
		try {
			return win32.join(
				realpathSync.native(entry),
				win32.relative(entry, path),
			);
		} catch {
			entry = win32.dirname(entry);
		}
	}
	return path;
}

/**
 * Whether commands could change the user-level config, which nanocoder loads
 * hooks, tools and MCP servers from. It can be several folders below the
 * project root, where a read-only rule would not hold.
 */
function canWriteUserConfig(input: MxcInput): boolean {
	const {projectRoot} = input;
	const config = win32.resolve(input.configDir);
	const realConfig = realPath(config);
	return (
		isInside(realPath(input.homeDir), projectRoot) ||
		isInside(realConfig, projectRoot) ||
		isInside(projectRoot, realConfig) ||
		goesThroughLinkIn(config, projectRoot)
	);
}

/**
 * Plan a command in a Microsoft MXC process container. Anything that keeps the
 * policy from being enforced is an error, so the command does not run.
 */
export function planMxcSpawn(
	input: MxcInput,
	findExec: () => string | undefined = findWxcExec,
	probe: (wxcExec: string) => string | undefined = probeError,
): MxcSpawnPlan | {error: string} {
	const refuse = (reason: string) => {
		getLogger().warn('MXC sandbox refused a command', {reason});
		return {error: `The command did not run. MXC sandbox is on but ${reason}`};
	};

	if (!isWindowsCmd(input.shell)) {
		return refuse(`it only supports cmd.exe, and ComSpec is ${input.shell}.`);
	}
	if (!/^[a-z]:\\/i.test(input.projectRoot)) {
		return refuse(`the project is not on a local drive: ${input.projectRoot}`);
	}
	if (canWriteUserConfig(input)) {
		return refuse(
			`the project folder ${input.projectRoot} overlaps your home folder or nanocoder's user-level config, which commands could then change. Start nanocoder in a project folder.`,
		);
	}
	const link = input.protectedPaths.find(isLink);
	if (link) {
		return refuse(
			`${link} is a link, so it cannot be kept read-only. Replace it with a real file or folder.`,
		);
	}

	const found = findExec();
	if (!found) {
		return refuse(
			'wxc-exec.exe was not found. Install MXC and set MXC_BIN_DIR, or unset nanocoder.mxcSandbox.',
		);
	}
	let wxcExec = found;
	let replaceable = false;
	try {
		wxcExec = realpathSync.native(found);
		replaceable = goesThroughLinkIn(found, input.projectRoot);
	} catch {
		// Keep the path as found; starting it reports the error.
	}
	if (replaceable || isInside(wxcExec, input.projectRoot)) {
		return refuse(
			`${found} is inside the project, where commands could replace it. Install MXC somewhere else.`,
		);
	}
	const unsupported = probe(wxcExec);
	if (unsupported) return refuse(unsupported);

	const config = Buffer.from(JSON.stringify(mxcRequest(input))).toString(
		'base64',
	);
	if (config.length > MAX_CONFIG_LENGTH) {
		return refuse(
			'the command and its environment variables are too large for it. Shorten the command or remove large variables.',
		);
	}
	return {bin: 'mxc', wxcExec, config, detached: false};
}

export function spawnMxc(plan: MxcSpawnPlan): ChildProcess {
	// The request holds the command's environment, so it goes in a variable
	// rather than on the command line, where other processes could read it.
	// codeql[js/shell-command-built-from-environment] resolved MXC binary; fixed argv, no shell
	return spawn(plan.wxcExec, ['--config-env'], {
		cwd: win32.dirname(plan.wxcExec),
		env: {...process.env, MXC_CONFIG_BASE64: plan.config},
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}
