import {statSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {getAppConfig} from '@/config/index';
import {getProjectRoot} from '@/services/session-cwd';
import {
	createDenyReadMatcher,
	type DenyReadMatch,
	type DenyReadMatcher,
	type DenyReadRules,
	formatDenyReadError,
} from '@/utils/fs/deny-read';
import {realResolvedPrefix} from '@/utils/fs/path-validation';

/**
 * The one place file tools ask "may this path be read?" against
 * `nanocoder.permissions.denyRead`. read_file, search_file_contents,
 * find_files, list_directory, `@file` mentions, ACP resource links, the file
 * explorer and the execute_bash best-effort check all go through here, so the
 * rules (and their project-cannot-remove layering, see `utils/fs/deny-read.ts`)
 * are applied the same way everywhere.
 */

const EMPTY_RULES: DenyReadRules = {user: [], project: []};

const matchers = new WeakMap<DenyReadRules, Map<string, DenyReadMatcher>>();

function currentMatcher(): DenyReadMatcher {
	const rules = getAppConfig().permissions?.denyRead ?? EMPTY_RULES;
	const projectRoot = getProjectRoot();
	const homeDir = homedir();
	const key = `${projectRoot}\0${homeDir}`;
	let byRoot = matchers.get(rules);
	if (!byRoot) {
		byRoot = new Map();
		matchers.set(rules, byRoot);
	}
	let matcher = byRoot.get(key);
	if (!matcher) {
		matcher = createDenyReadMatcher(rules, {projectRoot, homeDir});
		byRoot.set(key, matcher);
	}
	return matcher;
}

function isExistingDirectory(absolutePath: string): boolean {
	try {
		return statSync(absolutePath).isDirectory();
	} catch {
		return false;
	}
}

/**
 * The denyRead rule that blocks reading `absolutePath`, or null. Both the path
 * as written and its real path are checked, so an innocently named symlink to
 * `.env` (or a symlinked directory leading to `~/.ssh`) is denied too.
 *
 * `isDirectory` decides whether a `dir/` rule matches the path itself; when
 * the caller does not know, the filesystem is asked.
 */
export function getReadDenyMatch(
	absolutePath: string,
	isDirectory?: boolean,
): DenyReadMatch | null {
	const matcher = currentMatcher();
	const lexical = path.resolve(absolutePath);
	isDirectory ??= isExistingDirectory(lexical);
	const direct = matcher.match(lexical, isDirectory);
	if (direct) return direct;
	let real: string;
	try {
		real = realResolvedPrefix(lexical);
	} catch {
		return null; // symlink loop: nothing to read
	}
	return real === lexical ? null : matcher.match(real, isDirectory);
}

/** Whether `absolutePath` is denied. For filtering search results. */
export function isReadDenied(
	absolutePath: string,
	isDirectory?: boolean,
): boolean {
	return getReadDenyMatch(absolutePath, isDirectory) !== null;
}

/**
 * The model-facing error for a denied read of `absolutePath`, shown with
 * `displayPath`, or null when the read is allowed.
 */
export function readDenyError(
	absolutePath: string,
	displayPath: string,
	isDirectory?: boolean,
): string | null {
	const match = getReadDenyMatch(absolutePath, isDirectory);
	return match ? formatDenyReadError(displayPath, match) : null;
}

/** Throws the denyRead error when reading `absolutePath` is denied. */
export function assertReadAllowed(
	absolutePath: string,
	displayPath: string,
	isDirectory?: boolean,
): void {
	const error = readDenyError(absolutePath, displayPath, isDirectory);
	if (error) throw new Error(error);
}
