import path from 'node:path';
import ignore, {type Ignore} from 'ignore';
import {isPathInside} from '@/utils/fs/path-validation';

/**
 * Read-deny rules (`nanocoder.permissions.denyRead`).
 *
 * A path that matches is never read by Nanocoder's file tools, so its contents
 * never reach the model provider. Patterns use `.gitignore` syntax. A pattern
 * starting with `~/` is anchored at the home directory. Every other pattern is
 * matched against the path relative to the project root, relative to the home
 * directory and relative to the filesystem root, so an unanchored pattern such
 * as `id_rsa*` catches `~/.ssh/id_rsa` and a key in an additional directory as
 * well as one in the project.
 *
 * Rules come from three layers, evaluated so a project cannot weaken the
 * user's protection:
 *
 * 1. Built-in defaults ({@link DEFAULT_DENY_READ_PATTERNS}). `*.example` is
 *    always excluded from these, so `.env.example` stays readable.
 * 2. The user-level `agents.config.json`. Its `!pattern` entries can re-allow
 *    a path the defaults deny.
 * 3. The project `agents.config.json`. It can only add: a `!pattern` there
 *    re-allows a path only against the project's own entries, never against
 *    the defaults or the user's.
 *
 * A path is denied when layers 1-2 (user rules overriding defaults) deny it,
 * or when layer 3 denies it.
 */

/** Built-in read-deny patterns, applied unless the user negates them. */
export const DEFAULT_DENY_READ_PATTERNS: readonly string[] = [
	'.env',
	'.env.*',
	'*.pem',
	'id_rsa*',
	'id_ed25519*',
	'id_ecdsa*',
	'id_dsa*',
	'.aws/credentials',
	'.npmrc',
	'.netrc',
	'~/.kube/config',
];

/** Paths the built-in defaults never deny (templates such as `.env.example`). */
const DEFAULT_DENY_READ_EXCLUSIONS: readonly string[] = ['*.example'];

export type DenyReadSource = 'default' | 'user' | 'project';

export interface DenyReadRules {
	/** Entries from the user-level config. Negations may re-allow defaults. */
	user: string[];
	/** Entries from the project config. Negations only affect project entries. */
	project: string[];
}

export interface DenyReadMatch {
	/** The pattern as written in the config (or the built-in default). */
	rule: string;
	source: DenyReadSource;
}

export interface DenyReadMatcher {
	/**
	 * The rule that denies reading `absolutePath`, or null when it may be read.
	 * Pass `isDirectory` for a directory, so a `dir/` pattern matches it.
	 */
	match(absolutePath: string, isDirectory?: boolean): DenyReadMatch | null;
}

export interface DenyReadMatcherOptions {
	projectRoot: string;
	homeDir: string;
	/** Test seam; production code leaves this as `process.platform`. */
	platform?: NodeJS.Platform;
}

type Verdict = {kind: 'deny'; rule: string} | {kind: 'allow'} | {kind: 'none'};

interface Layer {
	source: DenyReadSource;
	/** Patterns matched against project-, home- and filesystem-relative paths. */
	anywhere: Ignore;
	/** `~/` patterns, matched against the home-relative path only. */
	home: Ignore;
}

const HOME_PREFIX = /^~[/\\]/;

function buildLayer(source: DenyReadSource, patterns: string[]): Layer {
	const layer: Layer = {source, anywhere: ignore(), home: ignore()};
	for (const raw of patterns) {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const negated = trimmed.startsWith('!');
		const body = negated ? trimmed.slice(1) : trimmed;
		if (!body) continue;
		if (HOME_PREFIX.test(body)) {
			// A leading `/` anchors the pattern at the home directory.
			const anchored = `/${body.slice(2).replace(/\\/g, '/')}`;
			layer.home.add({
				pattern: `${negated ? '!' : ''}${anchored}`,
				mark: trimmed,
			});
		} else {
			layer.anywhere.add({pattern: trimmed, mark: trimmed});
		}
	}
	return layer;
}

/** `target` relative to `root` with `/` separators, or null when outside. */
function relativeInside(
	target: string,
	root: string,
	platform: NodeJS.Platform,
): string | null {
	if (!isPathInside(target, root, platform)) return null;
	const relative = path.relative(path.resolve(root), path.resolve(target));
	if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
		return null;
	}
	return relative.split(path.sep).join('/');
}

function evaluate(
	ig: Ignore,
	candidates: string[],
	isDirectory: boolean,
): Verdict {
	let allowed = false;
	for (const candidate of candidates) {
		const result = ig.test(isDirectory ? `${candidate}/` : candidate);
		if (result.ignored) {
			return {
				kind: 'deny',
				rule: result.rule?.mark ?? result.rule?.pattern ?? candidate,
			};
		}
		if (result.unignored) allowed = true;
	}
	return allowed ? {kind: 'allow'} : {kind: 'none'};
}

/**
 * Build a matcher for one set of rules. The matcher is pure apart from the
 * `ignore` instances it holds: it never touches the filesystem, so callers
 * that care about symlinks check both the lexical and the real path.
 */
export function createDenyReadMatcher(
	rules: DenyReadRules,
	options: DenyReadMatcherOptions,
): DenyReadMatcher {
	const platform = options.platform ?? process.platform;
	const defaults = buildLayer('default', [
		...DEFAULT_DENY_READ_PATTERNS,
		...DEFAULT_DENY_READ_EXCLUSIONS.map(pattern => `!${pattern}`),
	]);
	const user = buildLayer('user', rules.user);
	const project = buildLayer('project', rules.project);

	const layerVerdict = (
		layer: Layer,
		anywhere: string[],
		home: string | null,
		isDirectory: boolean,
	): Verdict => {
		const fromHome = home
			? evaluate(layer.home, [home], isDirectory)
			: ({kind: 'none'} as const);
		if (fromHome.kind === 'deny') return fromHome;
		const fromAnywhere = evaluate(layer.anywhere, anywhere, isDirectory);
		if (fromAnywhere.kind === 'deny') return fromAnywhere;
		return fromHome.kind === 'allow' || fromAnywhere.kind === 'allow'
			? {kind: 'allow'}
			: {kind: 'none'};
	};

	return {
		match(absolutePath: string, isDirectory = false): DenyReadMatch | null {
			const absolute = path.resolve(absolutePath);
			const fsRoot = path.parse(absolute).root;
			const home = relativeInside(absolute, options.homeDir, platform);
			const anywhere = [
				relativeInside(absolute, options.projectRoot, platform),
				home,
				relativeInside(absolute, fsRoot, platform),
			].filter((candidate): candidate is string => candidate !== null);
			if (anywhere.length === 0) return null;

			// The user's entries come after the defaults, so a user negation
			// re-allows a default and a user entry can deny anything.
			const fromUser = layerVerdict(user, anywhere, home, isDirectory);
			const base =
				fromUser.kind === 'none'
					? layerVerdict(defaults, anywhere, home, isDirectory)
					: fromUser;
			if (base.kind === 'deny') {
				return {
					rule: base.rule,
					source: fromUser.kind === 'deny' ? 'user' : 'default',
				};
			}

			// Project entries only add. A project negation lands in this layer
			// alone, so it cannot undo a default or user deny above.
			const fromProject = layerVerdict(project, anywhere, home, isDirectory);
			if (fromProject.kind === 'deny') {
				return {rule: fromProject.rule, source: 'project'};
			}
			return null;
		},
	};
}

const SOURCE_LABEL: Record<DenyReadSource, string> = {
	default: 'built-in default',
	user: 'user config',
	project: 'project config',
};

/**
 * The error a denied read returns. It names the rule, so the model can ask the
 * user for what it needs instead of guessing or trying another route.
 */
export function formatDenyReadError(
	displayPath: string,
	match: DenyReadMatch,
): string {
	return `Read denied: "${displayPath}" matches the denyRead rule "${match.rule}" (${SOURCE_LABEL[match.source]}, nanocoder.permissions.denyRead). Its contents are not available to you. Ask the user for the specific values you need instead of trying to read the file another way.`;
}

/** Short, user-facing reason a path is denied (for warnings and listings). */
export function describeDenyReadMatch(match: DenyReadMatch): string {
	return `read denied by rule "${match.rule}" (${SOURCE_LABEL[match.source]})`;
}
