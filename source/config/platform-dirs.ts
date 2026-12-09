import {homedir} from 'node:os';
import {join, resolve} from 'node:path';

/**
 * Where Nanocoder keeps its files on each platform. Pure path resolution
 * from the environment and OS, with no other imports, so both config/paths
 * and utils/logging can use it without importing each other.
 *
 * Every directory has an explicit NANOCODER_* override, checked first.
 */

/**
 * A NANOCODER_* override, honoured only when set and non-empty. A relative
 * value is resolved against the current working directory once, so the
 * location never depends on which folder a command happens to run in.
 */
function envOverride(name: string): string | null {
	const value = process.env[name];
	if (value === undefined || value.trim() === '') return null;
	return resolve(value);
}

/**
 * A base directory from the environment (APPDATA, XDG_*, LOCALAPPDATA).
 * Treated exactly like unset when the value is empty, so `APPDATA=""`
 * cannot produce a relative path such as `nanocoder`.
 */
function envBaseDir(value: string | undefined): string | null {
	if (value === undefined || value.trim() === '') return null;
	return value;
}

/** Sessions, stats, artifacts. */
export function getAppDataPath(): string {
	// Allow explicit override via environment variable
	const override = envOverride('NANOCODER_DATA_DIR');
	if (override !== null) {
		return override;
	}

	// Check XDG_DATA_HOME first (works cross-platform for testing)
	const xdgDataHome = envBaseDir(process.env.XDG_DATA_HOME);
	if (xdgDataHome !== null) {
		return join(xdgDataHome, 'nanocoder');
	}

	// Platform-specific app data directories
	let baseAppDataPath: string;
	switch (process.platform) {
		case 'win32': {
			baseAppDataPath =
				envBaseDir(process.env.APPDATA) ??
				join(homedir(), 'AppData', 'Roaming');
			break;
		}
		case 'darwin': {
			baseAppDataPath = join(homedir(), 'Library', 'Application Support');
			break;
		}
		default: {
			baseAppDataPath = join(homedir(), '.local', 'share');
		}
	}
	return join(baseAppDataPath, 'nanocoder');
}

/** agents.config.json, preferences, personal commands/agents/tools. */
export function getConfigPath(): string {
	// Allow explicit override via environment variable
	const override = envOverride('NANOCODER_CONFIG_DIR');
	if (override !== null) {
		return override;
	}

	// Platform-specific defaults
	let baseConfigPath: string;
	switch (process.platform) {
		case 'win32':
			baseConfigPath =
				envBaseDir(process.env.APPDATA) ??
				join(homedir(), 'AppData', 'Roaming');
			break;
		case 'darwin':
			baseConfigPath = join(homedir(), 'Library', 'Preferences');
			break;
		default:
			baseConfigPath =
				envBaseDir(process.env.XDG_CONFIG_HOME) ?? join(homedir(), '.config');
	}
	return join(baseConfigPath, 'nanocoder');
}

/**
 * Log files. Follows OS conventions:
 * - macOS: ~/Library/Logs/nanocoder
 * - Linux: ~/.local/state/nanocoder/logs (XDG_STATE_HOME)
 * - Windows: %LOCALAPPDATA%/nanocoder/logs
 */
export function getLogPath(): string {
	const override = envOverride('NANOCODER_LOG_DIR');
	if (override !== null) {
		return override;
	}

	switch (process.platform) {
		case 'win32':
			return join(
				envBaseDir(process.env.LOCALAPPDATA) ??
					join(homedir(), 'AppData', 'Local'),
				'nanocoder',
				'logs',
			);
		case 'darwin':
			return join(homedir(), 'Library', 'Logs', 'nanocoder');
		default:
			return join(
				envBaseDir(process.env.XDG_STATE_HOME) ??
					join(homedir(), '.local', 'state'),
				'nanocoder',
				'logs',
			);
	}
}

/**
 * Re-downloadable caches (the models.dev database). XDG_CACHE_HOME wins on
 * every platform when set; otherwise:
 * - macOS: ~/Library/Caches/nanocoder
 * - Linux: ~/.cache/nanocoder
 * - Windows: %LOCALAPPDATA%/nanocoder/cache
 */
export function getCachePath(): string {
	const xdgCacheHome = envBaseDir(process.env.XDG_CACHE_HOME);
	if (xdgCacheHome !== null) {
		return join(xdgCacheHome, 'nanocoder');
	}

	switch (process.platform) {
		case 'win32':
			return join(
				envBaseDir(process.env.LOCALAPPDATA) ??
					join(homedir(), 'AppData', 'Local'),
				'nanocoder',
				'cache',
			);
		case 'darwin':
			return join(homedir(), 'Library', 'Caches', 'nanocoder');
		default:
			return join(homedir(), '.cache', 'nanocoder');
	}
}
