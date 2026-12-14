import {existsSync} from 'fs';
import {dirname, join, sep} from 'path';
import {fileURLToPath} from 'url';
import {notifyWarning} from '../utils/message-queue-core';

export type InstallationMethod =
	| 'npm'
	| 'pnpm'
	| 'bun'
	| 'homebrew'
	| 'nix'
	| 'unknown';

// Define a safe process wrapper to avoid using `any` while keeping compatibility
type MaybeProcess = {
	env?: {[key: string]: string | undefined};
	argv?: string[];
};

const safeProcess: MaybeProcess =
	typeof process !== 'undefined' ? (process as unknown as MaybeProcess) : {};

/**
 * Detects installation method from a given module path.
 * Exported for testing purposes.
 * @param modulePath The path to check
 * @returns The detected installation method or null if not detected from path
 */
export function detectFromPath(modulePath: string): InstallationMethod | null {
	// Strategy 1: Check for Nix installation (most specific)
	// Nix store has `/nix/store/` path with store hashes - this is very reliable
	if (modulePath.includes('/nix/store/')) {
		return 'nix';
	}

	// Strategy 2: Check for pnpm / bun global installs before the generic
	// node_modules check: their global paths contain `node_modules` too,
	// so a plain node_modules match would misreport them as npm.
	// pnpm 11 links global packages into the shared store
	// (`pnpm/store/v11/links/`), so the resolved path has neither segment
	// pnpm 10 used.
	if (
		modulePath.includes(`${sep}.pnpm${sep}`) ||
		/[\\/]pnpm[\\/](global|store[\\/]v\d+[\\/]links)[\\/]/.test(modulePath)
	) {
		return 'pnpm';
	}

	if (modulePath.includes(`${sep}.bun${sep}install${sep}global${sep}`)) {
		return 'bun';
	}

	// Strategy 3: Check for a real Homebrew formula install.
	// Only a `/Cellar/nanocoder/` path means Homebrew owns the package.
	// A Homebrew-installed Node still puts npm globals under
	// `/opt/homebrew/lib/node_modules/`, which is an npm install, so a
	// generic `/homebrew/` match must NOT run before the node_modules check.
	if (modulePath.includes(`${sep}Cellar${sep}nanocoder${sep}`)) {
		return 'homebrew';
	}

	// Strategy 4: Check for npm/pnpm/yarn installation using multiple signals
	if (isNpmBasedInstallation(modulePath)) {
		return 'npm';
	}

	return null;
}

/**
 * Detects installation method from environment variables.
 * Exported for testing purposes.
 * @returns The detected installation method or null if not detected from env
 */
export function detectFromEnv(): InstallationMethod | null {
	// PNPM_HOME and BUN_INSTALL are set in the shell profile of anyone who
	// has those tools, however nanocoder was installed, so they say nothing
	// about this install. npm is the safer guess when the path says nothing
	// (a real pnpm/bun install is caught by the path check first).
	if (safeProcess.env?.PNPM_HOME || safeProcess.env?.BUN_INSTALL) {
		return 'npm';
	}

	// Check npm-specific env vars first (more specific to npm context)
	if (
		safeProcess.env?.npm_config_prefix ||
		safeProcess.env?.npm_config_global ||
		safeProcess.env?.npm_execpath
	) {
		return 'npm';
	}

	// Homebrew env vars are a weak signal — HOMEBREW_PREFIX is set system-wide
	// on any macOS with Homebrew installed, not just for Homebrew-installed packages.
	// Only use as a last resort fallback.
	if (safeProcess.env?.HOMEBREW_PREFIX || safeProcess.env?.HOMEBREW_CELLAR) {
		return 'homebrew';
	}

	return null;
}

/**
 * Detects how Nanocoder was installed by using multiple detection strategies.
 * Uses a combination of path inspection, environment variables, and file system markers.
 * An environment variable `NANOCODER_INSTALL_METHOD` can be used to override detection for testing.
 * @returns {InstallationMethod} The detected installation method.
 */
export function detectInstallationMethod(): InstallationMethod {
	// Env var override has highest priority for testing / debugging
	const envOverride = safeProcess.env?.NANOCODER_INSTALL_METHOD;
	if (envOverride) {
		const validMethods: InstallationMethod[] = [
			'npm',
			'pnpm',
			'bun',
			'homebrew',
			'nix',
			'unknown',
		];
		if (validMethods.includes(envOverride as InstallationMethod)) {
			return envOverride as InstallationMethod;
		}
		// Warn about invalid value but continue with normal detection
		notifyWarning(
			`Invalid NANOCODER_INSTALL_METHOD: "${envOverride}". Valid values: ${validMethods.join(
				', ',
			)}`,
		);
	}

	// Strategy 1: Path-based detection (most reliable — checks actual install location)
	const modulePath = dirname(fileURLToPath(import.meta.url));
	const pathResult = detectFromPath(modulePath);
	if (pathResult) {
		return pathResult;
	}

	// Strategy 2: Environment variables as fallback
	const envResult = detectFromEnv();
	if (envResult) {
		return envResult;
	}

	return 'unknown';
}

/**
 * Checks if this is an npm-based installation (npm or yarn) based on the module path.
 * pnpm and bun paths are detected before this runs (see detectFromPath),
 * so they never reach here.
 * Environment variable checks are handled separately by detectFromEnv().
 */
function isNpmBasedInstallation(modulePath: string): boolean {
	// Check 1: Standard node_modules path (npm, yarn v1)
	if (modulePath.includes('node_modules')) {
		return true;
	}

	// Check 2: Look for .bin directory in parent paths (all package managers use this)
	// This handles symlinked executables
	const binDirPattern = `${sep}.bin${sep}`;
	if (modulePath.includes(binDirPattern)) {
		return true;
	}

	// Check 3: Look for package.json in expected locations relative to the module
	// For global installs, package.json should be in parent directories
	// This handles edge cases like custom install locations
	return hasPackageJsonMarker(modulePath);
}

/**
 * Walks up the directory tree looking for package.json as a marker of npm installation.
 * Only checks a few levels to avoid excessive file system operations.
 */
function hasPackageJsonMarker(startPath: string): boolean {
	let currentPath = startPath;
	const maxLevelsToCheck = 4; // Limit to prevent excessive traversal

	for (let i = 0; i < maxLevelsToCheck; i++) {
		const packageJsonPath = join(currentPath, 'package.json'); // nosemgrep
		if (existsSync(packageJsonPath)) {
			return true;
		}

		const parentPath = dirname(currentPath);
		// Stop if we've reached the root
		if (parentPath === currentPath) {
			break;
		}
		currentPath = parentPath;
	}

	return false;
}
