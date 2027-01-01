import {loadPreferences, savePreferences} from '@/config/preferences';
import {TIMEOUT_UPDATE_CHECK_MS} from '@/constants';
import type {NpmRegistryResponse, UpdateInfo} from '@/types/index';
import {formatError} from '@/utils/error-formatter';
import {getLogger} from '@/utils/logging';
import {isNewerVersion} from '@/utils/version-compare';
import {getPackageVersion, UNKNOWN_VERSION} from '../utils/package-version';
import {detectInstallationMethod} from './installation-detector';

const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

const UPDATE_COMMANDS = {
	// `npm i -g ...@latest` (not `npm update -g`): `npm update` only moves
	// within the already-installed semver range and can exit 0 without
	// touching anything, so /update used to report success on a stale copy.
	NPM: 'npm i -g @nanocollective/nanocoder@latest',
	PNPM: 'pnpm add -g @nanocollective/nanocoder@latest',
	BUN: 'bun add -g @nanocollective/nanocoder@latest',
	// Check if package exists before upgrading to provide better error messages
	HOMEBREW:
		'brew list nanocoder >/dev/null 2>&1 && brew upgrade nanocoder || (echo "Error: nanocoder not found in Homebrew. Please install it first with: brew install nanocoder" && exit 1)',
} as const;

const UPDATE_MESSAGES = {
	NIX: 'To update, re-run: nix run github:Nano-Collective/nanocoder (or update your flake).',
	UNKNOWN:
		'A new version is available. Please update using your package manager.',
} as const;

/**
 * Fetch the latest version from npm registry
 */
async function fetchLatestVersion(): Promise<string | null> {
	try {
		const response = await fetch(
			'https://registry.npmjs.org/@nanocollective/nanocoder/latest',
			{
				method: 'GET',
				headers: {
					Accept: 'application/json',
					'User-Agent': 'nanocoder-update-checker',
				},
				// Add timeout
				signal: AbortSignal.timeout(TIMEOUT_UPDATE_CHECK_MS),
			},
		);

		if (!response.ok) {
			throw new Error(`HTTP ${response.status}: ${response.statusText}`);
		}

		const data = (await response.json()) as NpmRegistryResponse;
		if (typeof data.version !== 'string' || data.version.length === 0) {
			throw new Error('Registry response did not contain a version');
		}

		return data.version;
	} catch (error) {
		const errorMessage = formatError(error);
		getLogger().warn(
			{error: errorMessage},
			'Failed to fetch the latest Nanocoder version',
		);
		return null;
	}
}

/**
 * Record a successful check: its time, and the latest version it found so
 * a throttled launch can still show the update banner.
 */
function recordSuccessfulCheck(latestVersion: string): void {
	const preferences = loadPreferences();
	preferences.lastUpdateCheck = Date.now();
	preferences.lastUpdateCheckLatestVersion = latestVersion;
	savePreferences(preferences);
}

/**
 * Automatic checks run at most once every 24 hours after a successful check.
 * Future timestamps are ignored so a clock change cannot disable checks.
 * Returns the latest version that check recorded (if any), or `null` when
 * there is no recent successful check.
 */
function getRecentSuccessfulCheck(): {latestVersion?: string} | null {
	const {lastUpdateCheck, lastUpdateCheckLatestVersion} = loadPreferences();
	const now = Date.now();

	const isRecent =
		typeof lastUpdateCheck === 'number' &&
		Number.isFinite(lastUpdateCheck) &&
		lastUpdateCheck > 0 &&
		lastUpdateCheck <= now &&
		now - lastUpdateCheck < UPDATE_CHECK_INTERVAL_MS;
	if (!isRecent) return null;

	return typeof lastUpdateCheckLatestVersion === 'string' &&
		lastUpdateCheckLatestVersion.length > 0
		? {latestVersion: lastUpdateCheckLatestVersion}
		: {};
}

function getUpdateDetails(): {command?: string; message?: string} {
	switch (detectInstallationMethod()) {
		case 'npm':
			return {command: UPDATE_COMMANDS.NPM};
		case 'pnpm':
			return {command: UPDATE_COMMANDS.PNPM};
		case 'bun':
			return {command: UPDATE_COMMANDS.BUN};
		case 'homebrew':
			return {command: UPDATE_COMMANDS.HOMEBREW};
		case 'nix':
			return {message: UPDATE_MESSAGES.NIX};
		default:
			// For 'unknown' fallback to a general message (do not attempt to run a command)
			return {message: UPDATE_MESSAGES.UNKNOWN};
	}
}

function buildUpdateInfo(
	currentVersion: string,
	latestVersion: string,
): UpdateInfo {
	const hasUpdate = isNewerVersion(currentVersion, latestVersion);
	const updateDetails = hasUpdate ? getUpdateDetails() : {};
	return {
		hasUpdate,
		currentVersion,
		latestVersion,
		updateCommand: updateDetails.command,
		updateMessage: updateDetails.message,
	};
}

/**
 * Check for package updates. Pass `force` for an explicit user-requested check.
 */
export async function checkForUpdates(
	options: {force?: boolean} = {},
): Promise<UpdateInfo> {
	const currentVersion = getPackageVersion();

	// A broken install has no version to compare. The banner and /doctor
	// already show "unknown"; posting an error to the chat on top of that (it
	// used to, and it pushed the welcome screen away) helps nobody.
	if (currentVersion === UNKNOWN_VERSION) {
		return {hasUpdate: false, currentVersion};
	}

	if (!options.force) {
		if (process.env.NANOCODER_NO_UPDATE_CHECK === '1') {
			return {hasUpdate: false, currentVersion};
		}
		const recentCheck = getRecentSuccessfulCheck();
		if (recentCheck) {
			// Throttled: no network call, but an update the last check found
			// is still pending until the user installs it, so keep reporting
			// it rather than hiding the banner for the rest of the window.
			const cached = recentCheck.latestVersion;
			if (cached && isNewerVersion(currentVersion, cached)) {
				return buildUpdateInfo(currentVersion, cached);
			}
			return {hasUpdate: false, currentVersion};
		}
	}

	try {
		const latestVersion = await fetchLatestVersion();
		if (!latestVersion) {
			// The registry check failed (offline machine, HTTP error,
			// malformed response). hasUpdate stays false because nothing
			// was found to update TO, but the caller must be able to tell
			// "checked and found nothing" apart from "did not check at
			// all" — /update used to claim "already on the latest
			// version" for a check that never reached the registry.
			return {
				hasUpdate: false,
				currentVersion,
				checkError:
					'Could not reach the npm registry to check for updates. Check your network connection and try again.',
			};
		}

		recordSuccessfulCheck(latestVersion);
		return buildUpdateInfo(currentVersion, latestVersion);
	} catch (error) {
		const errorMessage = formatError(error);
		getLogger().error({error: errorMessage}, 'Update check failed');

		return {
			hasUpdate: false,
			currentVersion,
			checkError:
				'Could not reach the npm registry to check for updates. Check your network connection and try again.',
		};
	}
}
