/**
 * CLI surface for `nanocoder verify --pr <n> [--post-review]`.
 *
 * Headless PR review (issue #861, Phase 2 of the Agentic CI/CD Gate
 * roadmap): runs the read-only `verify-pr-review` subagent plus a semgrep
 * pass, formats the result into a single Markdown review body, and either
 * prints it (dry run, the default) or posts it via `gh pr review --comment`
 * (`--post-review`).
 *
 * Posting is done here, by the harness, never by the subagent's own tool
 * calls — the executor denies any `git_pr comment/review/create` call the
 * subagent attempts (see `defaultRunSubagent`). See the plan doc /
 * EXPLANATION.md for the full rationale.
 */

import {existsSync} from 'node:fs';
import {join} from 'node:path';
import type {SubagentTask} from '@/subagents/types';
import {
	getCurrentCommitSha,
	getPrChangedFiles,
	getPrRefs,
	isGhAvailable,
	type PrRefs,
	postPrComment,
} from '@/tools/git/utils';
import {formatError} from '@/utils/error-formatter';
import {formatReviewBody} from './format-review';
import {
	runSecurityScan as defaultRunSecurityScan,
	formatFindingsForPrompt,
	type SecurityScanResult,
} from './security-scan';
import {
	getAllowedToolNames,
	getHeadlessAutoApproveToolNames,
	type TrustLevel,
} from './trust-level';

/** `verify` is a comment-only surface by design: the harness does the posting. */
const VERIFY_TRUST_LEVEL: TrustLevel = 'comment-only';

export interface VerifyCliOptions {
	projectRoot: string;
}

export interface VerifyCliDeps {
	/** Resolves to the refusal message when `directory` is untrusted, else null. */
	checkTrust: (directory: string, bypass: boolean) => Promise<string | null>;
	initializePlain: typeof import('@/plain/initialize').initializePlain;
	isGhAvailable: typeof isGhAvailable;
	getCurrentCommitSha: typeof getCurrentCommitSha;
	getPrRefs: typeof getPrRefs;
	getPrChangedFiles: typeof getPrChangedFiles;
	/** Whether a changed-file path exists in the local checkout. Defaults to
	 * `existsSync`; injectable so tests don't depend on real repo contents. */
	fileExists: (absolutePath: string) => boolean;
	runSecurityScan: typeof defaultRunSecurityScan;
	runSubagent: (
		init: import('@/plain/initialize').PlainInitResult,
		projectRoot: string,
		task: SubagentTask,
		signal: AbortSignal,
	) => Promise<import('@/subagents/types').SubagentResult>;
	postReview: (pr: number, body: string) => Promise<void>;
}

async function defaultRunSubagent(
	init: import('@/plain/initialize').PlainInitResult,
	projectRoot: string,
	task: SubagentTask,
	signal: AbortSignal,
): Promise<import('@/subagents/types').SubagentResult> {
	const {SubagentExecutor} = await import('@/subagents/subagent-executor');
	const executor = new SubagentExecutor(
		init.toolManager,
		init.client,
		projectRoot,
		'headless',
	);
	// Narrow the tools to the level's list so the subagent's frontmatter can't
	// silently drift from trust.ts. `trustLevel` makes the executor deny any
	// git_pr action the level doesn't allow, and `alwaysAllow` replaces the
	// user/project config's list: this run reviews a PR checkout whose own
	// agents.config.json must not pre-approve tools. Posting happens only in
	// the harness, via --post-review.
	return executor.execute(task, signal, 0, undefined, undefined, {
		tools: getAllowedToolNames(VERIFY_TRUST_LEVEL),
		alwaysAllow: getHeadlessAutoApproveToolNames(VERIFY_TRUST_LEVEL),
		trustLevel: VERIFY_TRUST_LEVEL,
	});
}

async function defaultPostReview(pr: number, body: string): Promise<void> {
	await postPrComment(pr, body);
}

const USAGE =
	'Usage: nanocoder verify --pr <number> [--post-review] [--trust-directory] [--provider <name>] [--model <name>]';

// The same names the main CLI accepts: "GitHub Copilot", "llama.cpp server".
const PROVIDER_PATTERN = /^(?=.*\S)[a-zA-Z0-9 _./():+@-]+$/;
const MODEL_PATTERN = /^[a-zA-Z0-9_/.:@+-]+$/;

interface ParsedArgs {
	pr: number;
	postReview: boolean;
	trustDirectory: boolean;
	provider?: string;
	model?: string;
}

function parseArgs(rawArgs: string[]): ParsedArgs | {error: string} {
	// `--provider=x` is the same as `--provider x`.
	const args = rawArgs.flatMap(arg => {
		const fused = arg.match(/^(--(?:pr|provider|model))=(.*)$/s);
		return fused ? [fused[1] as string, fused[2] as string] : [arg];
	});
	let prRaw: string | undefined;
	let postReview = false;
	let trustDirectory = false;
	let provider: string | undefined;
	let model: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--pr') {
			prRaw = args[i + 1];
			i++;
		} else if (arg === '--post-review') {
			postReview = true;
		} else if (arg === '--trust-directory') {
			trustDirectory = true;
		} else if (arg === '--provider') {
			const value = args[i + 1];
			i++;
			if (!value || !PROVIDER_PATTERN.test(value)) {
				return {error: `Invalid --provider value: "${value ?? ''}".`};
			}
			provider = value.trim();
		} else if (arg === '--model') {
			const value = args[i + 1];
			i++;
			if (!value || !MODEL_PATTERN.test(value)) {
				return {error: `Invalid --model value: "${value ?? ''}".`};
			}
			model = value;
		} else {
			return {error: `Unknown flag: "${arg}".`};
		}
	}

	if (!prRaw) {
		return {error: 'Missing required flag: --pr <number>'};
	}
	const pr = Number(prRaw);
	if (!Number.isInteger(pr) || pr <= 0) {
		return {
			error: `Invalid --pr value: "${prRaw}". Must be a positive integer.`,
		};
	}

	return {pr, postReview, trustDirectory, provider, model};
}

const defaultDeps: VerifyCliDeps = {
	// Lazy import: config/preferences pulls in most of the config stack, which
	// the argument-error fast paths above shouldn't pay for.
	checkTrust: async (directory, bypass) => {
		const {directoryTrustRefusal} = await import(
			'@/config/trust/directory-trust'
		);
		return directoryTrustRefusal(directory, bypass);
	},
	initializePlain: async opts => {
		const {initializePlain} = await import('@/plain/initialize');
		return initializePlain(opts);
	},
	isGhAvailable,
	getCurrentCommitSha,
	getPrRefs,
	getPrChangedFiles,
	fileExists: existsSync,
	runSecurityScan: defaultRunSecurityScan,
	runSubagent: defaultRunSubagent,
	postReview: defaultPostReview,
};

export interface VerifyCliResult {
	exitCode: 0 | 1 | 2;
	output: string;
}

export async function runVerifyCli(
	args: string[],
	opts: VerifyCliOptions,
	depsOverride?: Partial<VerifyCliDeps>,
): Promise<VerifyCliResult> {
	const deps: VerifyCliDeps = {...defaultDeps, ...depsOverride};

	if (args.includes('--help') || args.includes('-h')) {
		return {exitCode: 0, output: USAGE};
	}

	const parsed = parseArgs(args);
	if ('error' in parsed) {
		return {exitCode: 1, output: `${parsed.error}\n${USAGE}`};
	}
	const {pr, postReview, trustDirectory, provider, model} = parsed;

	// The checked-out PR is untrusted code, and initializePlain() loads its
	// project config (providers, hooks, MCP servers), so refuse an untrusted
	// folder the same way `nanocoder run` does before anything is loaded.
	const refusal = await deps.checkTrust(opts.projectRoot, trustDirectory);
	if (refusal) {
		return {exitCode: 1, output: refusal};
	}

	if (!deps.isGhAvailable()) {
		return {
			exitCode: 1,
			output:
				'Error: gh CLI not found. Install and authenticate gh, then retry.',
		};
	}

	// Independent of each other — fetch PR metadata and the local commit SHA
	// concurrently before touching anything else.
	let refs: PrRefs;
	let changedFiles: string[];
	let currentSha: string;
	try {
		[refs, changedFiles, currentSha] = await Promise.all([
			deps.getPrRefs(pr),
			deps.getPrChangedFiles(pr),
			deps.getCurrentCommitSha(),
		]);
	} catch (error) {
		return {
			exitCode: 1,
			output: `Error: failed to fetch PR #${pr} metadata (${formatError(error)}).`,
		};
	}

	// Compare commit SHAs rather than branch names: robust to detached-HEAD
	// checkouts (the norm for PR-triggered CI) and to a local branch named
	// differently than the PR's head branch (e.g. gh pr checkout disambiguating
	// a fork PR).
	if (currentSha !== refs.headRefOid) {
		return {
			exitCode: 1,
			output:
				`Error: the local working tree (${currentSha.slice(0, 7)}) doesn't match ` +
				`PR #${pr}'s head commit (${refs.headRefOid.slice(0, 7)}, branch ` +
				`"${refs.headRefName}"). semgrep and the reviewer's file reads would see ` +
				`the wrong code. Run \`gh pr checkout ${pr}\`, then retry.`,
		};
	}

	// gh pr diff --name-only includes deleted/renamed-away paths, which don't
	// exist in this checkout — passing a nonexistent path to semgrep as an
	// explicit scan target can error instead of degrading gracefully.
	const scannablePaths = changedFiles.filter(file =>
		deps.fileExists(join(opts.projectRoot, file)),
	);

	// Independent of each other (scan reads the working tree, init bootstraps
	// the LLM/tool stack) — run concurrently rather than paying both
	// durations back-to-back. Note: isSemgrepAvailable()'s execSync inside
	// runSecurityScan still runs synchronously before either operation's
	// first await, so the two don't start in true lockstep — but the scan
	// itself and initializePlain's bootstrap do overlap once both are underway.
	let scan: SecurityScanResult;
	let init: import('@/plain/initialize').PlainInitResult;
	try {
		[scan, init] = await Promise.all([
			deps.runSecurityScan({cwd: opts.projectRoot, paths: scannablePaths}),
			deps.initializePlain({cliProvider: provider, cliModel: model}),
		]);
	} catch (error) {
		return {exitCode: 1, output: `Error: ${formatError(error)}`};
	}

	const task: SubagentTask = {
		subagent_type: 'verify-pr-review',
		description: `Review PR #${pr}`,
		context: {
			prNumber: pr,
			targetBranch: refs.baseRefName,
			semgrepFindings: formatFindingsForPrompt(scan),
		},
	};

	const abortController = new AbortController();
	const sigint = () => abortController.abort();
	process.on('SIGINT', sigint);

	let result: import('@/subagents/types').SubagentResult;
	try {
		result = await deps.runSubagent(
			init,
			opts.projectRoot,
			task,
			abortController.signal,
		);
	} finally {
		process.off('SIGINT', sigint);
	}

	if (!result.success) {
		return {
			exitCode: 1,
			output: `Error: review generation failed: ${result.error ?? 'unknown error'}`,
		};
	}

	const body = formatReviewBody({
		prNumber: pr,
		subagentOutput: result.output,
		scan,
	});

	if (!postReview) {
		return {exitCode: 0, output: body};
	}

	try {
		await deps.postReview(pr, body);
	} catch (error) {
		return {
			exitCode: 2,
			output: `Error: failed to post review (${formatError(error)}). Printing generated review instead:\n\n${body}`,
		};
	}

	return {exitCode: 0, output: `Review posted to PR #${pr}.\n\n${body}`};
}
