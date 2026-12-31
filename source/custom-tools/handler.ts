import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {constants} from 'node:os';
import {isAbsolute, resolve} from 'node:path';
import {TRUNCATION_OUTPUT_LIMIT} from '@/constants';
import {
	cmdQuote,
	findUnsafePlaceholder,
	renderBody,
	shellQuote,
} from '@/custom-tools/template';
import {truncateToolResult} from '@/tools/runtime/truncate-tool-result';
import type {CustomToolMetadata} from '@/types/custom-tools';
import type {ToolExecutionContext, ToolHandler} from '@/types/index';
import {isRealPathInside} from '@/utils/fs/path-validation';
import {signalProcessTree} from '@/utils/process-tree';
import {isWindowsCmd, shellArgs, shellEnv} from '@/utils/shell-args';
import {
	commandOutputTotalLabel,
	makeStreamCollector,
	stderrTruncationNotice,
	stdoutTruncationNotice,
} from '@/utils/stream-collector';

/**
 * Build a `ToolHandler` that renders the script body and runs it under the
 * configured shell. Captures stdout + stderr, applies the timeout, honours
 * the call's `abortSignal`, and returns the trimmed/truncated combined output.
 */
export function buildHandler(
	metadata: CustomToolMetadata,
	body: string,
	projectRoot: string,
): ToolHandler {
	return async (
		args: Record<string, unknown>,
		options?: ToolExecutionContext,
	): Promise<string> => {
		const shell = pickShell(metadata.shell);
		// The loader already rejects these bodies; check again here so a body
		// that reached the handler another way still never runs unquoted values.
		const declared = Object.keys(metadata.parameters);
		const unsafe = findUnsafePlaceholder(
			body,
			isWindowsCmd(shell) ? 'cmd' : 'posix',
			declared,
		);
		if (unsafe) throw new Error(`Custom tool body is unsafe: ${unsafe}`);
		// Only declared parameters are substituted. The validator doesn't strip
		// extra keys, and a model-supplied value for an undeclared name would
		// otherwise fill a placeholder nobody checked, such as one in a comment.
		const filled = applyParameterDefaults(metadata, args ?? {});
		const rendered = renderBody(
			body,
			Object.fromEntries(declared.map(name => [name, filled[name]])),
			isWindowsCmd(shell) ? cmdQuote : shellQuote,
		);
		const cwd = resolveCwd(metadata.cwd, projectRoot);
		const env = mergeEnv(metadata.env);
		return runScript(rendered, {
			cwd,
			env,
			shell,
			timeoutMs: metadata.timeoutMs,
			abortSignal: options?.abortSignal,
		});
	};
}

/**
 * Fill each omitted argument with its declared `default:`. The JSON schema
 * advertises defaults to the model, but models routinely leave optional
 * arguments out, so the template has to apply them itself.
 */
export function applyParameterDefaults(
	metadata: CustomToolMetadata,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const filled = {...args};
	for (const [name, def] of Object.entries(metadata.parameters)) {
		if (filled[name] === undefined && def.default !== undefined) {
			filled[name] = def.default;
		}
	}
	return filled;
}

export interface RunOptions {
	cwd: string;
	env: NodeJS.ProcessEnv;
	shell: string;
	timeoutMs: number;
	/** Cancels the run: the process tree is stopped and the call rejects. */
	abortSignal?: AbortSignal;
}

/**
 * Spawn the shell with the rendered script and wait for completion.
 *
 * Always returns the captured output (matching `execute_bash`'s behavior). A
 * non-zero exit gets an `EXIT_CODE: N` prefix and stderr/stdout sections so
 * the LLM can reason about it, but is NOT treated as a tool failure — many
 * CLIs (`pnpm audit`, `git diff --exit-code`, `grep`, test runners) exit
 * non-zero as part of normal operation. Throws are reserved for genuine tool
 * failures: spawn errors (command not found), timeouts, and cancellation
 * through `options.abortSignal`.
 */
export function runScript(
	script: string,
	options: RunOptions,
): Promise<string> {
	return new Promise((resolvePromise, rejectPromise) => {
		const {abortSignal} = options;
		// A call cancelled before it starts never spawns anything.
		if (abortSignal?.aborted) {
			rejectPromise(new Error('Custom tool was cancelled'));
			return;
		}

		// On Unix the child leads its own process group (detached) so the whole
		// subtree can be signalled together; a tool that backgrounds a long-lived
		// child must not be able to outlive the shell's timeout.
		const child = spawn(options.shell, shellArgs(options.shell, script), {
			cwd: options.cwd,
			env: {...options.env, ...shellEnv(options.shell, script)},
			stdio: ['ignore', 'pipe', 'pipe'],
			detached: process.platform !== 'win32',
			// Own console, so the UTF-8 code page set for the script does not
			// carry over to the user's terminal.
			windowsHide: true,
			// cmd.exe parses a command string itself. Let it receive the wrapper and
			// the doubled quotes from shellArgs verbatim; libuv quoting them again
			// changes the argv seen by the child command.
			windowsVerbatimArguments: isWindowsCmd(options.shell),
		});

		let stdout = '';
		let stderr = '';
		let settled = false;

		// Shared by the timeout and the abort path: stop the whole tree and
		// settle right away with the given error.
		const terminate = (reason: Error) => {
			// Drop our end of the pipes first so a detached grandchild that
			// inherited them cannot keep them readable, then signal the whole
			// process group.
			child.stdout?.destroy();
			child.stderr?.destroy();
			signalProcessTree(child);

			// Force-kill the group if it refuses to die within a grace window.
			// No `!child.killed` guard: Node sets that flag the moment a signal
			// is delivered, so it is already true here and the escalation would
			// never run (see #1141). Nothing cancels this timer either -- unlike
			// the single-process case, the shell exiting does not mean its group
			// is empty, and reaping a descendant that ignored SIGTERM is the
			// whole point. Firing against an already-dead group is harmless:
			// signalProcessTree swallows the ESRCH, and it is unref'd so it never
			// holds the process open. Windows already used taskkill /F.
			if (process.platform !== 'win32') {
				setTimeout(() => {
					signalProcessTree(child, 'SIGKILL');
				}, 1_000).unref();
			}

			// Settle now rather than waiting for `exit`/`close`: neither is
			// guaranteed to be prompt while a descendant holds an inherited
			// pipe, and the captured output is discarded on this path anyway.
			settle(() => rejectPromise(reason));
		};

		const timer = setTimeout(() => {
			terminate(
				new Error(`Custom tool timed out after ${options.timeoutMs}ms`),
			);
		}, options.timeoutMs);

		const onAbort = () => {
			terminate(new Error('Custom tool was cancelled'));
		};
		abortSignal?.addEventListener('abort', onAbort, {once: true});

		// Guard every completion path: an `error`/`close` arriving after the
		// timeout or the abort already settled must not settle the promise a
		// second time. The abort listener goes with the call, so a long-lived
		// signal does not keep a reference to every finished run.
		const settle = (finish: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			abortSignal?.removeEventListener('abort', onAbort);
			finish();
		};

		// Per-stream byte budgets, shared with the built-in bash executor.
		const stdoutCollector = makeStreamCollector(text => {
			stdout += text;
		}, stdoutTruncationNotice);
		const stderrCollector = makeStreamCollector(text => {
			stderr += text;
		}, stderrTruncationNotice);
		child.stdout?.on('data', stdoutCollector.collect);
		child.stderr?.on('data', stderrCollector.collect);

		child.on('error', err => {
			settle(() =>
				rejectPromise(new Error(`Custom tool failed to start: ${err.message}`)),
			);
		});

		child.on('close', (code, signal) => {
			settle(() => {
				// Release any multi-byte character the decoders were holding
				// across a chunk boundary before the output is formatted.
				stdoutCollector.flush();
				stderrCollector.flush();
				const totalBytes =
					stdoutCollector.totalBytes + stderrCollector.totalBytes;
				const omittedBytes =
					stdoutCollector.omittedBytes + stderrCollector.omittedBytes;
				resolvePromise(
					truncateToolResult(
						formatScriptOutput(shellExitCode(code, signal), stdout, stderr),
						TRUNCATION_OUTPUT_LIMIT,
						{
							totalLabel: commandOutputTotalLabel(totalBytes, omittedBytes),
						},
					),
				);
			});
		});
	});
}

/**
 * The exit code to report for a finished shell. Node gives no code when a
 * signal killed it, which also happens when the shell execs its only command
 * and that command crashes or is OOM-killed. Use the shell's own convention of
 * 128 + signal number, so the run is not taken for a success.
 */
function shellExitCode(
	code: number | null,
	signal: NodeJS.Signals | null,
): number {
	return code ?? 128 + (signal ? constants.signals[signal] : 0);
}

/**
 * Format the captured output for the LLM. Mirrors `formatBashResultForLLM`
 * in `source/tools/execute-bash.tsx`: always include `EXIT_CODE: N` (so the
 * LLM can tell success from failure on every call, consistent with
 * `execute_bash`) and split stderr/stdout sections when stderr is present.
 */
function formatScriptOutput(
	exitCode: number,
	stdout: string,
	stderr: string,
): string {
	// The stream collector already keeps each stream's ending and marks what it
	// dropped (see makeStreamCollector), so this cut's tail lands on the real end
	// of the output rather than on the front of it.
	const out = stdout.trimEnd();
	const err = stderr.trimEnd();
	const prefix = `EXIT_CODE: ${exitCode}\n`;
	if (err) {
		return `${prefix}STDERR:\n${err}\nSTDOUT:\n${out}`;
	}
	return `${prefix}${out}`;
}

/**
 * Resolve the working directory with `${VAR}` substitution from process.env.
 * Relative paths resolve against the project root.
 *
 * Returns the project root if the configured directory doesn't exist, so we
 * don't hard-fail on a stale checkout.
 *
 * Throws if the directory exists but really sits outside the project once
 * symlinks are resolved (a symlinked `./scripts`, an absolute path, `${HOME}`).
 * Falling back to the project root would be worse than refusing: a tool whose
 * body is `rm -rf ./*` and whose cwd was meant to be a scratch directory would
 * then run that against the project itself. The escape is a misconfiguration
 * and the user needs to see it, not have it silently redirected.
 *
 * Note this is containment, not a sandbox — the rendered body is arbitrary
 * shell and can `cd` anywhere it likes.
 */
export function resolveCwd(
	configured: string | undefined,
	projectRoot: string,
): string {
	if (!configured) return projectRoot;
	const expanded = expandVars(configured);
	const absolute = isAbsolute(expanded)
		? expanded
		: resolve(projectRoot, expanded);
	if (!existsSync(absolute)) return projectRoot;
	if (!isRealPathInside(absolute, projectRoot)) {
		throw new Error(
			`Custom tool cwd escapes the project directory: ${configured} -> ${absolute}`,
		);
	}
	return absolute;
}

/**
 * Merge configured env vars into `process.env`, performing `${VAR}`
 * substitution on values. Keys with no value resolve to an empty string.
 */
export function mergeEnv(
	configured: Record<string, string> | undefined,
): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = {...process.env};
	if (!configured) return base;
	for (const [k, v] of Object.entries(configured)) {
		base[k] = expandVars(v);
	}
	return base;
}

const PROCESS_ENV_REF =
	/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Expand `$VAR`, `${VAR}`, and `${VAR:-default}` references using values
 * from `process.env`. Unknown vars without a default expand to "". As in the
 * shell, the default also applies when the var is set but empty.
 */
export function expandVars(value: string): string {
	return value.replace(PROCESS_ENV_REF, (_match, braced, def, bare) => {
		const name = braced ?? bare;
		const v = process.env[name];
		if (def !== undefined && !v) return def;
		return v ?? '';
	});
}

/** The shell a tool runs under: its `shell:` setting, else the platform default. */
export function pickShell(configured: string | undefined): string {
	if (configured === 'bash') return '/bin/bash';
	if (configured === 'sh') return '/bin/sh';
	if (process.platform === 'win32') return process.env.ComSpec || 'cmd.exe';
	if (existsSync('/bin/bash')) return '/bin/bash';
	return '/bin/sh';
}
