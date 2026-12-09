import React from 'react';
import {
	ErrorMessage,
	InfoMessage,
	SuccessMessage,
} from '@/components/message-box';
import {getToolManager} from '@/message-handler';
import {detectInstallationMethod} from '@/services/installation-detector';
import {checkForUpdates} from '@/services/update-checker';
import {Command} from '@/types/index';
import {formatError} from '@/utils/error-formatter';
import {notifyError, notifyInfo} from '@/utils/message-queue-core';
import {getPackageVersion} from '@/utils/package-version';

/**
 * Determines if a command execution failed based on multiple signals.
 * Checks exit code first (most reliable), then looks for specific error patterns.
 * Exported for testing purposes.
 */
export function hasCommandFailed(output: string): boolean {
	const outputStr = String(output || '');

	// Strategy 1: Check exit code (most reliable)
	const exitCodeMatch = outputStr.match(/^EXIT_CODE:\s*(\d+)/m);
	if (exitCodeMatch) {
		const exitCode = parseInt(exitCodeMatch[1], 10);
		// Non-zero exit code indicates failure
		if (exitCode !== 0) {
			return true;
		}
		// The command exited 0: it succeeded. Benign summaries such as
		// "0 vulnerabilities (0 failed)" must not flip this into a failure,
		// so only unambiguous error indicators are still checked below.
		return (
			/\bcommand not found\b/i.test(outputStr) ||
			/\bno such file or directory\b/i.test(outputStr) ||
			/\bpermission denied\b/i.test(outputStr) ||
			/^error:/im.test(outputStr) ||
			/\bfatal\b/i.test(outputStr)
		);
	}

	// Strategy 2: Check for critical error patterns
	// Use word boundaries and case-sensitive matching to avoid false positives
	const normalized = outputStr.toLowerCase();

	// Critical errors that definitively indicate failure
	const criticalErrors = [
		/\bcommand not found\b/i,
		/\bno such file or directory\b/i,
		/\bpermission denied\b/i,
		/^error:/im, // Error at start of line
		/\berror:\s*(?!0\b)/i, // "error:" not followed by 0
		/\bfatal\b/i,
		/\bfailed\b/i,
		/\bcannot\b/i,
	];

	for (const pattern of criticalErrors) {
		if (pattern.test(normalized)) {
			return true;
		}
	}

	// Strategy 3: Check if STDERR has content (warning: not always an error)
	// Some tools write progress to stderr, so this is a weak signal
	// Only use this if no other signals present
	const hasStderr = /^STDERR:\s*\S/m.test(outputStr);
	if (hasStderr) {
		// Check if stderr contains actual error indicators, not just warnings/info
		const stderrMatch = outputStr.match(/^STDERR:\s*([\s\S]*?)(?:^STDOUT:|$)/m);
		if (stderrMatch) {
			const stderrContent = stderrMatch[1].toLowerCase();
			// Only treat as error if stderr contains error-like content
			if (/\berror\b|\bfatal\b|\bfailed\b|\bcannot\b/i.test(stderrContent)) {
				return true;
			}
		}
	}

	return false;
}

export const updateCommand: Command = {
	name: 'update',
	description: 'Update Nanocoder to the latest version',
	handler: async (_args: string[]) => {
		// Show initial checking message
		notifyInfo('Checking for available updates...', true);

		try {
			// The user explicitly requested an update check, so bypass the startup
			// cooldown and NANOCODER_NO_UPDATE_CHECK opt-out.
			const updateInfo = await checkForUpdates({force: true});

			if (updateInfo.hasUpdate) {
				// Show updating message
				notifyInfo(
					'Downloading and installing the latest Nanocoder update...',
					true,
				);

				// Run update command if provided; otherwise show informative message
				if (updateInfo.updateCommand) {
					try {
						const executeBash =
							getToolManager()?.getToolHandler('execute_bash');
						if (!executeBash) {
							throw new Error('execute_bash tool not available');
						}
						const rawResult = await executeBash({
							command: updateInfo.updateCommand,
						});
						// execute_bash always returns a string; collapse the
						// handler's structured-output union for the checks below.
						const result =
							typeof rawResult === 'string' ? rawResult : rawResult.llmContent;

						// Check for command failure using multiple strategies
						if (hasCommandFailed(result)) {
							notifyError(
								'Update command executed but returned an error',
								true,
							);
							return React.createElement(ErrorMessage, {
								message: `Update command failed. Output: ${String(result)}`,
								hideBox: true,
							});
						}

						// The package manager can exit 0 without updating the
						// copy this process is running from, so do not claim
						// success until the installed version actually moved.
						// Only npm and bun installs are re-read: their install
						// paths are stable, so the running copy is replaced in
						// place. Homebrew (`Cellar/nanocoder/<version>/...`)
						// and pnpm (`.pnpm/...@<version>/...`) install into a
						// new versioned directory and remove the old one, so
						// the running process still reads the old package.json
						// (or none at all) after a good upgrade — asserting on
						// it would report a failure that did not happen.
						const method = detectInstallationMethod();
						if (method === 'npm' || method === 'bun') {
							const installedVersion = getPackageVersion();
							if (installedVersion !== updateInfo.latestVersion) {
								notifyError(
									`Update command ran but the installed version is still ${installedVersion} (expected ${updateInfo.latestVersion}).`,
									true,
								);
								return React.createElement(InfoMessage, {
									message: `Update command ran, but the installed version is still ${installedVersion} (expected ${updateInfo.latestVersion}). Your package manager may have updated a different copy — try updating @nanocollective/nanocoder with your package manager manually, then restart your session.`,
									hideBox: true,
								});
							}
						}

						// Show success message
						return React.createElement(SuccessMessage, {
							message:
								'Nanocoder has been updated to the latest version. Please restart your session to apply the update.',
							hideBox: true,
						});
					} catch (err) {
						const errorMessage = formatError(err);
						notifyError(
							`Failed to execute update command: ${errorMessage}`,
							true,
						);
						return React.createElement(ErrorMessage, {
							message: `Failed to execute update command: ${errorMessage}`,
							hideBox: true,
						});
					}
				}

				if (updateInfo.updateMessage) {
					// We cannot run an automated update; show instructions to user
					return React.createElement(InfoMessage, {
						message: updateInfo.updateMessage,
						hideBox: true,
					});
				}

				// Fallback for unknown installation method
				return React.createElement(InfoMessage, {
					message:
						'A new version is available. Please update using your package manager.',
					hideBox: true,
				});
			} else if (updateInfo.checkError) {
				// The registry check itself failed, so nothing was compared.
				// Saying "already on the latest version" here would claim a
				// check that never happened.
				return React.createElement(InfoMessage, {
					message: `Could not check for updates: ${updateInfo.checkError}`,
					hideBox: true,
				});
			} else {
				// Already up to date
				return React.createElement(InfoMessage, {
					message: 'You are already on the latest version.',
					hideBox: true,
				});
			}
		} catch (error) {
			const errorMessage = formatError(error);
			notifyError(`Failed to update Nanocoder: ${errorMessage}`, true);
			return React.createElement(ErrorMessage, {
				message: `Failed to check for updates: ${errorMessage}`,
				hideBox: true,
			});
		}
	},
};
