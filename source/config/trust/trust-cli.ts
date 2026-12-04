/**
 * CLI surface for `nanocoder trust`. Lets a client check a folder's trust,
 * save it for the fingerprint it showed the user, list the trusted folders and
 * remove trust, without starting Nanocoder in that folder: nothing the folder
 * defines is loaded or run.
 *
 * Follows `config/config-cli.ts`: the handler returns an `{exitCode, output}`
 * pair and `cli.tsx` decides which stream to print it on.
 */

import path from 'node:path';
import {
	loadGlobalOnlyPreferences,
	saveGlobalOnlyPreferences,
} from '@/config/preferences';
import {
	grantDirectoryTrust,
	isDirectoryTrusted,
	revokeDirectoryTrust,
	trustedDirectoryPaths,
	trustRecheck,
} from '@/config/trust/directory-trust';
import {describeProjectTrust} from '@/config/trust/project-trust';
import {normalizeForCompare} from '@/utils/fs/path-validation';

interface TrustCliResult {
	exitCode: 0 | 1;
	output: string;
}

type TrustStatus = 'trusted' | 'not-trusted' | 'changed' | 'needs-re-approval';

const TRUST_CLI_USAGE = `Usage: nanocoder trust --status [--json]
       nanocoder trust --grant <fingerprint>
       nanocoder trust --revoke [<path>]
       nanocoder trust --list [--json]

Checks, saves or removes trust for the current folder. Nothing the folder
defines is loaded or run.

Options:
  --status             Show whether the folder is trusted (trusted, not-trusted,
                       changed or needs-re-approval), what it will run, and its
                       fingerprint
  --grant <fingerprint>
                       Trust the folder only if its fingerprint still matches
                       <fingerprint>. Fails if the folder changed since then.
  --revoke [<path>]    Remove the saved trust for the folder, or for <path>, so
                       it is asked about again. <path> can be a folder that no
                       longer exists.
  --list               List the folders that have saved trust
  --json               Emit machine-readable JSON with --status or --list`;

/**
 * Always about the current folder, except `--revoke <path>` and `--list`. The
 * trust list is read from and written to the global preferences file only: a
 * preferences file in the folder is never opened, so it can neither hide the
 * list nor be changed by granting or revoking trust.
 */
export function runTrustCli(args: readonly string[]): TrustCliResult {
	const cwd = process.cwd();
	const rest = args.filter(arg => arg !== '--json');
	const jsonFlags = args.length - rest.length;

	// `--json` only applies to --status and --list, and only once.
	if (rest.length === 1 && rest[0] === '--status' && jsonFlags <= 1) {
		return status(cwd, jsonFlags === 1);
	}
	if (rest.length === 1 && rest[0] === '--list' && jsonFlags <= 1) {
		return list(jsonFlags === 1);
	}
	if (rest.length === 2 && rest[0] === '--grant' && jsonFlags === 0) {
		return grant(cwd, rest[1]);
	}
	// A path that starts with `-` is a mistyped flag, so it is refused instead of
	// reporting that nothing was saved for it. `./-name` still names such a folder.
	if (
		rest[0] === '--revoke' &&
		rest.length <= 2 &&
		!rest[1]?.startsWith('-') &&
		jsonFlags === 0
	) {
		return revoke(path.resolve(cwd, rest[1] ?? '.')); // nosemgrep
	}
	const help = args.length === 0 || args[0] === '--help' || args[0] === '-h';
	return {
		exitCode: help ? 0 : 1,
		output: help
			? TRUST_CLI_USAGE
			: `Invalid trust arguments: ${args.join(' ')}\n\n${TRUST_CLI_USAGE}`,
	};
}

function status(cwd: string, json: boolean): TrustCliResult {
	const preferences = loadGlobalOnlyPreferences();
	const {fingerprint, summary} = describeProjectTrust(cwd);
	const recheck = trustRecheck(cwd, preferences);
	const trustStatus: TrustStatus = isDirectoryTrusted(cwd, preferences)
		? 'trusted'
		: recheck === 'changed'
			? 'changed'
			: recheck === 'upgrade'
				? 'needs-re-approval'
				: 'not-trusted';

	if (json) {
		return {
			exitCode: 0,
			output: JSON.stringify(
				{path: cwd, status: trustStatus, summary, fingerprint},
				null,
				2,
			),
		};
	}
	return {
		exitCode: 0,
		output: [
			`Directory: ${cwd}`,
			`Status: ${trustStatus}`,
			summary ?? 'This folder contains nothing that Nanocoder runs.',
			`Fingerprint: ${fingerprint}`,
		].join('\n'),
	};
}

function grant(cwd: string, fingerprint: string): TrustCliResult {
	const current = describeProjectTrust(cwd).fingerprint;
	if (current !== fingerprint) {
		return {
			exitCode: 1,
			output: `Not trusted: ${cwd} changed since that fingerprint was taken. Run "nanocoder trust --status" and review it again.`,
		};
	}
	const {trustedDirectories} = grantDirectoryTrust(
		loadGlobalOnlyPreferences(),
		cwd,
		current,
	);
	if (!saveGlobalOnlyPreferences({trustedDirectories})) {
		return {exitCode: 1, output: `Could not save trust for ${cwd}.`};
	}
	return {exitCode: 0, output: `Trusted ${cwd}.`};
}

function list(json: boolean): TrustCliResult {
	const folders = trustedDirectoryPaths(loadGlobalOnlyPreferences());
	if (json) {
		return {
			exitCode: 0,
			output: JSON.stringify(
				{trustedDirectories: folders.map(folder => ({path: folder}))},
				null,
				2,
			),
		};
	}
	return {
		exitCode: 0,
		output: folders.length > 0 ? folders.join('\n') : 'No folders are trusted.',
	};
}

function revoke(target: string): TrustCliResult {
	const preferences = loadGlobalOnlyPreferences();
	const normalized = normalizeForCompare(target); // nosemgrep
	if (
		!trustedDirectoryPaths(preferences).some(
			folder => normalizeForCompare(folder) === normalized, // nosemgrep
		)
	) {
		return {exitCode: 0, output: `No trust was saved for ${target}.`};
	}
	const {trustedDirectories} = revokeDirectoryTrust(preferences, target);
	if (!saveGlobalOnlyPreferences({trustedDirectories})) {
		return {exitCode: 1, output: `Could not remove trust for ${target}.`};
	}
	return {exitCode: 0, output: `Removed trust for ${target}.`};
}
