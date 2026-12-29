/**
 * VS Code extension installation utilities
 */

import {execFile as execFileAsync, spawn} from 'child_process';
import {existsSync} from 'fs';
import {dirname, join} from 'path';
import {platform} from 'process';
import {fileURLToPath} from 'url';
import {promisify} from 'util';
import {formatError} from '@/utils/error-formatter';
import {isNewerVersion} from '@/utils/version-compare';

const execFile = promisify(execFileAsync);
const __dirname = dirname(fileURLToPath(import.meta.url));
const isWindows = platform === 'win32';

/**
 * List of supported VS Code CLI executables (including forks).
 * These are known to support the --install-extension and --list-extensions CLI flags.
 */
const SUPPORTED_CLIS = [
	'code',
	'code-insiders',
	'cursor',
	'codium',
	'vscodium',
	'windsurf',
	'trae',
	'positron',
];

/**
 * Version of the bundled extension, as in plugins/vscode/package.json (a spec
 * keeps the two equal). That file is not published, and the VSIX is a zip.
 */
export const BUNDLED_EXTENSION_VERSION = '0.5.0';

/**
 * Interface for VS Code flavor status
 */
export interface VSCodeStatus {
	cli: string;
	available: boolean;
	extensionInstalled: boolean;
	/** Installed, but older than the bundled extension. */
	extensionOutdated?: boolean;
}

/** Reads one editor's `--list-extensions --show-versions` output. */
export function parseExtensionList(
	stdout: string,
): Pick<VSCodeStatus, 'extensionInstalled' | 'extensionOutdated'> {
	const match = /^nanocollective\.nanocoder-vscode(?:@(\S+))?\s*$/im.exec(
		stdout,
	);
	return {
		extensionInstalled: match !== null,
		extensionOutdated:
			match?.[1] !== undefined &&
			isNewerVersion(match[1], BUNDLED_EXTENSION_VERSION),
	};
}

// Cache for available CLIs to avoid repeated slow PATH lookups
let cachedAvailableClis: string[] | null = null;

/**
 * Get the path to the bundled VSIX file
 */
export function getVsixPath(): string {
	// In development: assets folder is at project root
	// In production (npm install): assets folder is in package root
	const possiblePaths = [
		join(__dirname, '../../assets/nanocoder-vscode.vsix'), // development
		join(__dirname, '../../../assets/nanocoder-vscode.vsix'), // npm installed
	];

	for (const path of possiblePaths) {
		if (existsSync(path)) {
			return path;
		}
	}

	throw new Error('VS Code extension VSIX not found in package');
}

/**
 * Get all available VS Code (or fork) CLIs in the PATH.
 * Uses parallel async checks with timeouts for better performance.
 */
async function getAvailableClis(forceRefresh = false): Promise<string[]> {
	if (cachedAvailableClis && !forceRefresh) {
		return cachedAvailableClis;
	}

	const results = await Promise.all(
		SUPPORTED_CLIS.map(async cli => {
			try {
				// Use a short timeout (2s) to avoid hanging on unresponsive executables
				// execFile without shell avoids shell interpretation on all platforms,
				// preventing command injection. cli is always from SUPPORTED_CLIS allowlist.
				await execFile(cli, ['--version'], {
					timeout: 2000,
				});
				return cli;
			} catch {
				return null;
			}
		}),
	);

	cachedAvailableClis = results.filter((cli): cli is string => cli !== null);
	return cachedAvailableClis;
}

/**
 * Check if any VS Code CLI is available
 */
export async function isVSCodeCliAvailable(): Promise<boolean> {
	const available = await getAvailableClis();
	return available.length > 0;
}

/**
 * Get detailed status for all supported VS Code flavors
 */
export async function getExtensionStatus(): Promise<VSCodeStatus[]> {
	const availableClis = await getAvailableClis();

	return Promise.all(
		availableClis.map(async cli => {
			try {
				// execFile without shell avoids shell interpretation on all platforms,
				// preventing command injection. cli is always from SUPPORTED_CLIS allowlist.
				const {stdout} = await execFile(
					cli,
					['--list-extensions', '--show-versions'],
					{
						timeout: 5000,
						encoding: 'utf-8',
					},
				);

				return {
					cli,
					available: true,
					...parseExtensionList(stdout),
				};
			} catch {
				return {
					cli,
					available: true,
					extensionInstalled: false,
				};
			}
		}),
	);
}

/**
 * Check if the nanocoder VS Code extension is installed, and not older than the
 * bundled one, in any available VS Code flavor
 * @deprecated Use getExtensionStatus() for richer information
 */
export async function isExtensionInstalled(): Promise<boolean> {
	const status = await getExtensionStatus();
	return status.some(s => s.extensionInstalled && !s.extensionOutdated);
}

/**
 * Install the VS Code extension to a specific CLI
 */
async function installToCli(cli: string, vsixPath: string): Promise<boolean> {
	// Validate CLI is in the allowed list to prevent command injection
	// This check satisfies semgrep's detect-child-process rule
	if (!SUPPORTED_CLIS.includes(cli)) {
		return false;
	}

	return new Promise(resolve => {
		// nosemgrep
		const child = spawn(cli, ['--install-extension', vsixPath], {
			stdio: ['ignore', 'pipe', 'pipe'],
			...(isWindows && {shell: 'cmd.exe'}),
		});

		// Add a timeout for installation (30s)
		const timeout = setTimeout(() => {
			child.kill();
			resolve(false);
		}, 30000);

		child.on('close', code => {
			clearTimeout(timeout);
			resolve(code === 0);
		});

		child.on('error', () => {
			clearTimeout(timeout);
			resolve(false);
		});
	});
}

/**
 * Install the VS Code extension from the bundled VSIX to all or specific available VS Code flavors.
 * Returns a promise that resolves when installation is complete.
 */
export async function installExtension(targetClis?: string[]): Promise<{
	success: boolean;
	message: string;
	results: {cli: string; success: boolean}[];
}> {
	const availableClis = await getAvailableClis();
	const clisToInstall = targetClis
		? targetClis.filter(cli => availableClis.includes(cli))
		: availableClis;

	if (clisToInstall.length === 0) {
		const checkedList = SUPPORTED_CLIS.join(', ');
		return {
			success: false,
			message:
				`No supported VS Code flavor found. Checked: ${checkedList}\n\n` +
				"Please ensure your editor's CLI is in your PATH. To enable it:\n" +
				'  1. Open VS Code or your preferred editor\n' +
				'  2. Press Cmd+Shift+P (Mac) or Ctrl+Shift+P (Windows/Linux)\n' +
				'  3. Search for "Shell Command: Install \'code\' command in PATH"',
			results: [],
		};
	}

	try {
		const vsixPath = getVsixPath();
		const results = await Promise.all(
			clisToInstall.map(async cli => ({
				cli,
				success: await installToCli(cli, vsixPath),
			})),
		);

		const successful = results.filter(r => r.success);

		if (successful.length === 0) {
			return {
				success: false,
				message: `Failed to install extension to: ${clisToInstall.join(', ')}.`,
				results,
			};
		}

		const successMessage =
			successful.length === clisToInstall.length
				? `VS Code extension installed successfully for: ${successful
						.map(r => r.cli)
						.join(', ')}!`
				: `VS Code extension installed for: ${successful
						.map(r => r.cli)
						.join(', ')}. (Failed for: ${results
						.filter(r => !r.success)
						.map(r => r.cli)
						.join(', ')})`;

		return {
			success: true,
			message: `${successMessage} Please reload your editor to activate it.`,
			results,
		};
	} catch (error) {
		return {
			success: false,
			message: `Failed to install extension: ${formatError(error)}`,
			results: [],
		};
	}
}
