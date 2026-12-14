/**
 * Project instruction file resolution.
 *
 * AGENTS.md always wins, but repositories that standardised on another tool
 * often keep their guidance in a different file. When AGENTS.md is missing we
 * fall back to a configurable ordered list of well-known filenames, so the
 * prompt builder, /status and /doctor all agree on what was loaded.
 *
 * Whether any of this is sent to the model stays controlled by
 * `tune.includeAgentsMd` (and the nano profile), as before.
 *
 * The instruction file comes from the repository, so it is untrusted input.
 * Every candidate must be a regular file inside the project root after
 * symlinks and must not live under `.git`. Ignore rules apply to symlink
 * targets — a link into a gitignored `.env` must not enter the prompt — while a
 * regular file at the candidate path is accepted even when the project
 * gitignores it: ignoring a personal AGENTS.md is a normal setup. Contents are
 * expanded (`@path` imports), then capped at {@link MAX_INSTRUCTION_FILE_CHARS}
 * by keeping the head with an instruction-specific marker. A rejected
 * candidate, a capped file, or a broken import produces a warning naming the
 * file and why, so a change in behaviour is never silent.
 */
import {lstatSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {isAbsolute, relative, resolve, sep} from 'node:path';
import {getAppConfig} from '@/config/index';
import {isNanoProfile} from '@/tools/tool-profiles';
import {
	DEFAULT_INSTRUCTION_FILES,
	TUNE_DEFAULTS,
	type TuneConfig,
} from '@/types/config';
import {loadGitignore} from '@/utils/fs/gitignore-loader';
import {isPathInside} from '@/utils/fs/path-validation';
import {notifyWarning} from '@/utils/message-queue-core';
import {expandAgentsMdImports} from './agents-md-imports.js';

export {DEFAULT_INSTRUCTION_FILES};

/** Head-only cap for project instruction files, aligned with #2024. */
export const MAX_INSTRUCTION_FILE_CHARS = 32_000;

export interface ProjectInstructionFile {
	/** Filename from the configured list, e.g. `CLAUDE.md`. */
	name: string;
	/** Absolute path to the file. */
	path: string;
}

export interface ProjectInstructionFileContent extends ProjectInstructionFile {
	content: string;
}

function truncateInstructionFile(content: string, maxChars: number): string {
	if (content.length <= maxChars) return content;
	const marker = `\n\n[Instruction file truncated: ${content.length.toLocaleString()} characters total; content after this point was omitted to fit the ${maxChars.toLocaleString()} character limit.]\n`;
	const budget = maxChars - marker.length;
	if (budget <= 0) return marker.slice(0, maxChars);
	return content.slice(0, budget) + marker;
}

/**
 * Candidate filenames in precedence order. AGENTS.md is always first; an
 * explicit empty `instructionFiles` config disables the fallbacks entirely.
 * The list comes from the user-level config only — a cloned project must not
 * be able to redirect which of its files are read into the system prompt.
 */
export function getInstructionFileNames(): string[] {
	const configured = getAppConfig().instructionFiles;
	const fallbacks = configured ?? DEFAULT_INSTRUCTION_FILES;

	const names = ['AGENTS.md'];
	const seen = new Set(['agents.md']);
	for (const name of fallbacks) {
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		names.push(name);
	}
	return names;
}

/**
 * Whether project instructions reach the model. Shared with /status so the
 * panel does not claim a file is loaded when the nano profile or an explicit
 * `tune.includeAgentsMd: false` suppressed it.
 */
export function shouldIncludeProjectInstructions(
	tuneConfig: Partial<TuneConfig> | undefined,
	model?: string,
): boolean {
	const enabled = tuneConfig?.enabled ?? TUNE_DEFAULTS.enabled;
	const profile = tuneConfig?.toolProfile ?? TUNE_DEFAULTS.toolProfile;
	const nano = enabled && isNanoProfile(profile, model);
	return tuneConfig?.includeAgentsMd ?? !nano;
}

/**
 * Resolve and read the first eligible project instruction file. This is the
 * single check behind both this function and {@link findProjectInstructionFile},
 * so /status and /doctor can never name a file the prompt builder skipped.
 */
export function loadProjectInstructionFile(
	projectRoot: string,
): ProjectInstructionFileContent | null {
	const root = resolve(projectRoot);
	const realRoot = safeRealPath(root);
	let ignore: ReturnType<typeof loadGitignore> | undefined;

	for (const name of getInstructionFileNames()) {
		const candidate = inspectCandidate(name, root, realRoot);
		if (candidate.status === 'missing') continue;
		if (candidate.status === 'rejected') {
			reportWarning(root, `${name} was not loaded (${candidate.reason})`);
			continue;
		}

		// A regular file at the candidate path is trusted as project guidance
		// even if git ignores it. Only a symlink can redirect us to an ignored
		// secret, so that is where the project's ignore rules must be checked.
		if (candidate.viaSymlink) {
			if (realRoot === null) continue;
			const relativePath = relative(realRoot, candidate.realPath);
			if (
				!relativePath ||
				relativePath.startsWith('..') ||
				isAbsolute(relativePath)
			) {
				reportWarning(
					root,
					`${name} was not loaded (symlink target is outside the project root)`,
				);
				continue;
			}
			ignore ??= loadGitignore(root);
			let ignored = false;
			try {
				ignored = ignore.ignores(toPosix(relativePath));
			} catch {
				// Fail closed: an unparsable symlink target must not bypass the
				// ignore rules.
				reportWarning(
					root,
					`${name} was not loaded (symlink target could not be checked against the project ignore rules)`,
				);
				continue;
			}
			if (ignored) {
				reportWarning(
					root,
					`${name} was not loaded (symlink target is excluded by the project ignore rules)`,
				);
				continue;
			}
		}

		try {
			const raw = readFileSync(candidate.path, 'utf-8');
			const {content: expanded, warnings} = expandAgentsMdImports(raw, {
				filePath: candidate.path,
				projectRoot: root,
			});
			reportImportWarnings(root, warnings);
			const content = truncateInstructionFile(
				expanded,
				MAX_INSTRUCTION_FILE_CHARS,
			);
			if (content !== expanded) {
				reportWarning(
					root,
					`${name} was truncated at ${MAX_INSTRUCTION_FILE_CHARS.toLocaleString()} characters (content after this point was omitted)`,
				);
			}
			return {name, path: candidate.path, content};
		} catch {
			// Try the next fallback instead of failing the whole system prompt.
			reportWarning(root, `${name} was not loaded (could not be read)`);
		}
	}

	return null;
}

/**
 * Resolve the project instruction file without exposing its contents. Used by
 * the status panel and /doctor, which only need to name the file.
 */
export function findProjectInstructionFile(
	projectRoot: string,
): ProjectInstructionFile | null {
	const file = loadProjectInstructionFile(projectRoot);
	return file === null ? null : {name: file.name, path: file.path};
}

type CandidateResult =
	| {status: 'file'; path: string; realPath: string; viaSymlink: boolean}
	| {status: 'missing'}
	| {status: 'rejected'; reason: string};

/**
 * A candidate is a relative, in-root path to a regular file. The realpath
 * check rejects symlinks that escape the project (a committed `CLAUDE.md` can
 * point at `~/.ssh/id_rsa`); the `.git` check keeps tokens out of the system
 * prompt. Ignore rules are checked by the caller, for symlink targets only.
 */
function inspectCandidate(
	name: string,
	root: string,
	realRoot: string | null,
): CandidateResult {
	if (!name || name.includes('\0')) {
		return {status: 'rejected', reason: 'invalid filename'};
	}
	if (isAbsolute(name) || /^[A-Za-z]:[/\\]/.test(name)) {
		return {status: 'rejected', reason: 'absolute paths are not allowed'};
	}

	const segments = name.split(/[\\/]/);
	if (segments.some(segment => segment === '..')) {
		return {status: 'rejected', reason: 'outside the project root'};
	}
	if (segments.some(segment => segment.toLowerCase() === '.git')) {
		return {status: 'rejected', reason: 'inside the git directory'};
	}

	const path = resolve(root, name);
	let stats;
	try {
		stats = lstatSync(path);
	} catch {
		return {status: 'missing'};
	}
	if (!stats.isFile() && !stats.isSymbolicLink()) {
		return {status: 'rejected', reason: 'not a regular file'};
	}

	const realPath = safeRealPath(path);
	if (realRoot === null || realPath === null) {
		return {status: 'rejected', reason: 'symlink target could not be resolved'};
	}
	if (!isPathInside(path, root) || !isPathInside(realPath, realRoot)) {
		return {
			status: 'rejected',
			reason: 'symlink target is outside the project root',
		};
	}
	try {
		if (!statSync(path).isFile()) {
			return {status: 'rejected', reason: 'not a regular file'};
		}
	} catch {
		return {status: 'rejected', reason: 'symlink target could not be read'};
	}
	if (hasGitSegment(path) || hasGitSegment(realPath)) {
		return {status: 'rejected', reason: 'inside the git directory'};
	}

	return {
		status: 'file',
		path,
		realPath,
		viaSymlink: stats.isSymbolicLink() || hasSymlinkComponent(path, root),
	};
}

/** Whether any component between the root and the candidate is a symlink. */
function hasSymlinkComponent(path: string, root: string): boolean {
	let current = resolve(root);
	for (const segment of relative(root, path).split(/[\\/]/).filter(Boolean)) {
		current = resolve(current, segment);
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch {
			return false;
		}
	}
	return false;
}

/** `.git` at any depth, in either case, on the lexical or the real path. */
function hasGitSegment(path: string): boolean {
	return resolve(path)
		.split(/[\\/]/)
		.some(segment => segment.toLowerCase() === '.git');
}

function safeRealPath(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

function toPosix(path: string): string {
	return sep === '/' ? path : path.split(sep).join('/');
}

// Rebuilding the system prompt and re-rendering /status both resolve the same
// file; warn once per root and message so the user sees a problem without the
// terminal filling up with duplicates.
const reportedInstructionWarnings = new Set<string>();
const reportedImportWarnings = new Set<string>();

function reportWarning(root: string, message: string): void {
	const key = `${root}\0${message}`;
	if (reportedInstructionWarnings.has(key)) return;
	reportedInstructionWarnings.add(key);
	notifyWarning(message, true, {source: 'project-instruction-files'});
}

function reportImportWarnings(root: string, warnings: string[]): void {
	for (const warning of warnings) {
		const key = `${root}\0${warning}`;
		if (reportedImportWarnings.has(key)) continue;
		reportedImportWarnings.add(key);
		notifyWarning(warning, true, {source: 'agents-md-imports'});
	}
}
