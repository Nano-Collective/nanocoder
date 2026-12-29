/**
 * Per-project daemon entry. Owns the event loop for triggered skill runs.
 *
 * Lifecycle (in order):

 *   1. Boot the unified skill pipeline (legacy loaders + bundle loader +
 *      registrar).
 *   2. Build registries (ToolManager, CustomCommandLoader, SubagentLoader)
 *      and register the loaded skills.
 *   3. Wire the EventRouter through the BackpressureDispatcher into the
 *      SkillDispatcher.
 *   4. Start the file watcher and cron sources, the IPC server, and write
 *      the lockfile.
 *   5. Start CI watch (if enabled) last, once the daemon is otherwise fully
 *      up — its first poll is scheduled rather than awaited, but starting
 *      it after the lockfile write keeps `daemon start`'s report of success
 *      tied to the parts of boot that are actually synchronous/fast.
 *   6. Trap SIGTERM/SIGINT for clean shutdown.
 *
 * The daemon does not draw a TUI - the IPC socket is its surface. The
 * `onActivity` callback writes a log line and fires the OS notification.
 *
 * See `agents/2026-05-20-skills-unification-plan.md` step 19.
 */

import {CustomCommandExecutor} from '@/custom-commands/executor';
import {CustomCommandLoader} from '@/custom-commands/loader';
import {BackpressureDispatcher} from '@/events/backpressure';
import {EventRouter} from '@/events/event-router';
import {
	type FileWatcherOptions,
	FileWatcherSource,
	refreshAiComment,
} from '@/events/sources/file-watcher';
import {
	CiEventSource,
	type CiEventSourceOptions,
} from '@/events/sources/github-checkrun';
import {ScheduleEventSource} from '@/events/sources/schedule';
import type {CiJobFailedPayload} from '@/events/types';
import {sendNotification} from '@/services/notifications';
import {bootSkillPipeline} from '@/skills/bootstrap';
import {
	type ActivityListener,
	buildCommandRunnerConfig,
	type Checkpointer,
	type ExecutorFactory,
	SkillDispatcher,
} from '@/skills/dispatcher';
import {getSubagentLoader} from '@/subagents/subagent-loader';
import {
	getPrNumberForBranch,
	isGhAvailable,
	postPrComment,
} from '@/tools/git/utils';
import {ToolManager} from '@/tools/tool-manager';
import type {CiWatchConfig} from '@/types/config';
import {formatError} from '@/utils/error-formatter';
import {formatCiReport} from '@/verify/format-ci-report';
import {isTrustLevel} from '@/verify/trust-level';
import {readCiWatchState, writeCiWatchState} from './ci-watch-state';
import {DaemonIpcServer} from './ipc';
import {
	claimLockfile,
	claimLockfileIfLive,
	getSocketPath,
	readLiveLockfile,
	removeLockfile,
	writeLockfile,
} from './lockfile';

export interface DaemonOptions {
	projectRoot: string;
	/** Optional built-in bundle directory shipped with Nanocoder. */
	builtInBundleRoot?: string;
	/**
	 * Factory the dispatcher uses to build a per-run subagent executor.
	 * Production wiring supplies the real one (wraps `SubagentExecutor`);
	 * the daemon spec injects a stub so it can verify wiring without
	 * standing up an LLM client.
	 */
	buildExecutor: ExecutorFactory;
	/**
	 * The tool registry triggered runs execute against. Production passes the
	 * same instance its executor factory closes over: the skill pipeline
	 * registers bundle and custom tools into this registry, so a separate one
	 * left a triggered agent unable to call its own bundle's tools. Specs omit
	 * it and get a fresh registry.
	 */
	toolManager?: ToolManager;
	checkpointer?: Checkpointer;
	/**
	 * Override the activity listener. If omitted, the daemon's default
	 * fires the `triggeredRunComplete` OS notification and broadcasts via
	 * IPC.
	 */
	onActivity?: ActivityListener;
	/**
	 * Background CI-watch config. Disabled unless `ciWatch.enabled` is
	 * true — this is a new always-on-network, GitHub-API-polling feature,
	 * so it's opt-in rather than on by default like file-watching/cron.
	 */
	ciWatch?: CiWatchConfig;
	/**
	 * Called when a client asks for a shutdown over IPC. Without it the daemon
	 * is only stopped, which leaves the process to whatever else keeps it
	 * alive; the process entry point supplies one that also exits.
	 */
	onShutdownRequest?: () => Promise<void>;
	/**
	 * Test seam: override how the CI-watch event source is constructed.
	 * Defaults to the real `CiEventSource`. Lets specs verify the
	 * enable/gh-availability wiring without a real `CiEventSource.start()`
	 * making a network call.
	 */
	ciEventSourceFactory?: (
		router: EventRouter,
		options: CiEventSourceOptions,
	) => Pick<CiEventSource, 'start' | 'stop'>;
	/**
	 * Test seam: override how the file watcher is constructed. Defaults to
	 * the real `FileWatcherSource`. Lets specs avoid standing up a real,
	 * persistent chokidar watcher against the filesystem.
	 */
	fileWatcherFactory?: (
		router: EventRouter,
		options: FileWatcherOptions,
	) => Pick<FileWatcherSource, 'start' | 'stop'>;
	/**
	 * Test seam: override the gh-availability check gating CI watch.
	 * Defaults to the real `isGhAvailable`.
	 */
	isGhAvailableFn?: () => boolean;
	/**
	 * Test seam: override PR lookup for CI-investigation posting. Defaults
	 * to the real `getPrNumberForBranch`.
	 */
	getPrNumberForBranchFn?: typeof getPrNumberForBranch;
	/**
	 * Test seam: override PR comment posting for CI-investigation posting.
	 * Defaults to the real `postPrComment`.
	 */
	postPrCommentFn?: typeof postPrComment;
}

export interface DaemonHandle {
	stop(): Promise<void>;
}

/**
 * Boot the daemon. Returns a handle for graceful shutdown. The lockfile
 * is written on successful boot and removed on shutdown.
 *
 * Throws if a live daemon is already running for this project (stale
 * lockfiles are reaped automatically).
 */
export async function startDaemon(opts: DaemonOptions): Promise<DaemonHandle> {
	const existing = await readLiveLockfile(opts.projectRoot);
	if (existing) {
		throw new Error(
			`Daemon already running for ${opts.projectRoot} (pid ${existing.pid}, socket ${existing.socketPath}).`,
		);
	}

	// Take the lockfile before the slow work below. Reading "nothing running"
	// and writing the lockfile were separated by the watcher and IPC start, so
	// two starts in the same tick both saw an empty lockfile and the loser
	// surfaced as a raw `listen EADDRINUSE` instead of "already running"
	// The exclusive create is the arbitration; the loser reports the same
	// message as a daemon that was already up.
	const claimed = await claimLockfile({
		pid: process.pid,
		// Filled in once the IPC server is listening. Readers treat an empty
		// path as a start in progress, not as a dead daemon.
		socketPath: '',
		startedAt: Date.now(),
		projectRoot: opts.projectRoot,
		ciTrustLevel: isTrustLevel(process.env.NANOCODER_CI_TRUST_LEVEL)
			? process.env.NANOCODER_CI_TRUST_LEVEL
			: 'comment-only',
	});
	if (!claimed) {
		const holder = await claimLockfileIfLive(opts.projectRoot);
		throw new Error(
			holder
				? `Daemon already running for ${opts.projectRoot} (pid ${holder.pid}${holder.socketPath ? `, socket ${holder.socketPath}` : ', starting up'}).`
				: `Daemon already running for ${opts.projectRoot}.`,
		);
	}

	// Everything from here to the final lockfile write runs inside one guard:
	// the claim above is held by this pid, so any throw on the way — a tool
	// manager that fails to build, a watcher that cannot start, the final
	// write itself — has to hand the lock back. Otherwise a daemon that never
	// came up would keep every later start reporting "already running".
	const releaseClaim = () => removeLockfile(opts.projectRoot, process.pid);
	try {
		// Layer 1: registries
		const toolManager = opts.toolManager ?? new ToolManager();
		const commandLoader = new CustomCommandLoader(opts.projectRoot);
		// Use the global singleton: the SubagentExecutor resolves subagents via
		// getSubagentLoader(projectRoot), so a fresh instance here would diverge
		// from what the executor sees. Bundle agents land here via the registrar,
		// and the executor must read from the same instance.
		const subagentLoader = getSubagentLoader(opts.projectRoot);

		// Layer 2: event plumbing
		// `stopHandler` is filled in once `stop` is defined below. The IPC handler
		// captures the holder so a client `shutdown` request can call it without
		// us needing to declare `stop` before the IPC server (it depends on the
		// server itself). On Windows, where SIGTERM is force-kill, this is the
		// only way to get a graceful stop.
		const stopHandler: {fn: (() => Promise<void>) | null} = {fn: null};
		const ipcServer = new DaemonIpcServer(getSocketPath(opts.projectRoot), {
			listSubscriptions: () => router.all(),
			shutdown: async () => {
				if (opts.onShutdownRequest) await opts.onShutdownRequest();
				else if (stopHandler.fn) await stopHandler.fn();
			},
		});

		const getPrNumberForBranchImpl =
			opts.getPrNumberForBranchFn ?? getPrNumberForBranch;
		const postPrCommentImpl = opts.postPrCommentFn ?? postPrComment;

		// A finished CI investigation needs its own post-processing (format the
		// report, post it to the branch's open PR if one exists, fire a
		// CI-specific notification) rather than the generic "a subscription
		// fired" notification every other triggered run gets. Failures to post
		// aren't fatal — swallow-and-log, same fallback posture as
		// `verify --post-review`'s failed post — but the "investigation
		// complete" notification still fires either way, since it reports that
		// the daemon finished investigating and logged a report (true
		// regardless of whether posting to GitHub succeeded), not that the post
		// itself succeeded.
		const handleCiInvestigationComplete = async (
			payload: CiJobFailedPayload,
			subagentOutput: string,
			fixApplied: boolean,
		): Promise<void> => {
			const report = formatCiReport({
				runId: payload.runId,
				workflowName: payload.workflowName,
				branch: payload.branch,
				url: payload.url,
				subagentOutput,
				fixApplied,
			});
			console.log(report);
			try {
				const prNumber = await getPrNumberForBranchImpl(payload.branch);
				if (prNumber) await postPrCommentImpl(prNumber, report);
			} catch (err) {
				console.error(
					`Failed to post CI investigation to PR for branch "${payload.branch}": ${formatError(err)}`,
				);
			}
			sendNotification('ciInvestigationComplete');
		};

		const defaultOnActivity: ActivityListener = activity => {
			const target = `${activity.subscription.target.kind}:${activity.subscription.target.name}`;
			const status = activity.result.success ? 'ok' : 'error';
			const checkpoint = activity.checkpointId
				? ` checkpoint=${activity.checkpointId}`
				: '';
			const errSuffix =
				!activity.result.success && activity.result.error
					? ` error="${activity.result.error}"`
					: '';
			console.log(
				`Triggered run ${status}: target=${target} mode=${activity.mode} ` +
					`event=${activity.event.kind} subscription=${activity.subscription.id} ` +
					`duration=${activity.durationMs}ms${checkpoint}${errSuffix}`,
			);

			// Only the daemon's own hardcoded CI-investigator subscription gets
			// its output auto-posted to a PR. A user-authored skill that also
			// subscribes to `ci.job.failed` gets the same generic notification
			// as any other triggered run — its output was never vetted for
			// "safe to post publicly."
			if (
				activity.event.kind === 'ci.job.failed' &&
				activity.result.success &&
				activity.subscription.id === 'builtin:ci-investigator'
			) {
				void handleCiInvestigationComplete(
					activity.event.payload,
					activity.result.output,
					activity.result.fixApplied ?? false,
				);
				return;
			}

			sendNotification('triggeredRunComplete');
		};

		const commandExecutor = new CustomCommandExecutor();

		const skillDispatcher = new SkillDispatcher({
			buildExecutor: opts.buildExecutor,
			resolveCommandPrompt: (name, subscription) => {
				// Frontmatter targets carry the full name. Bundle manifests name the
				// bare member (`command:status`), which is registered namespaced
				// under the owning skill (`k8s:status`).
				const command =
					commandLoader.getCommand(name) ??
					commandLoader.getCommand(`${subscription.ownerSkill}:${name}`);
				return command ? commandExecutor.execute(command, []) : undefined;
			},
			checkpointer: opts.checkpointer,
			onActivity: opts.onActivity ?? defaultOnActivity,
			onUnsupportedTarget: (subscription, reason) => {
				console.log(
					`Skipped triggered run: target=${subscription.target.kind}:${subscription.target.name} ` +
						`subscription=${subscription.id} reason="${reason}"`,
				);
			},
		});

		const backpressure = new BackpressureDispatcher(skillDispatcher, {
			onDrop: (subscription, event) => {
				console.log(
					`Dropped event (in-flight run): subscription=${subscription.id} ` +
						`target=${subscription.target.kind}:${subscription.target.name} ` +
						`event=${event.kind}`,
				);
			},
			refreshAiComment: event => refreshAiComment(opts.projectRoot, event),
		});
		const router = new EventRouter(backpressure);

		// Layer 3: unified skill boot (legacy loaders + bundle loader + registrar)
		const bootResult = await bootSkillPipeline({
			projectRoot: opts.projectRoot,
			toolManager,
			commandLoader,
			subagentLoader,
			eventRouter: router,
			builtInBundleRoot: opts.builtInBundleRoot,
		});

		// Surface skill load errors and collisions in the daemon log. Without
		// this, malformed manifests, duplicate subscriptions, and bad targets
		// fail silently in headless mode (the TUI path surfaces them via the
		// chat queue, but the daemon has no chat queue).
		for (const err of bootResult.loadErrors) {
			const where = err.filePath ?? err.bundlePath;
			console.error(`Skill load error (${where}): ${err.message}`);
		}
		for (const c of bootResult.registration.collisions) {
			console.error(
				`Skill collision (${c.skill} ${c.kind}:${c.name}): ${c.message}`,
			);
		}
		for (const warning of bootResult.deprecations) {
			console.warn(`Deprecation: ${warning}`);
		}

		// Command targets run under a generic runner subagent. Register it after
		// the boot pipeline: `registerExternal` marks the loader initialized, so
		// registering first would stop file-based agents from ever loading. A
		// user agent that already took the name wins.
		subagentLoader.registerExternal(buildCommandRunnerConfig());

		const buildFileWatcher =
			opts.fileWatcherFactory ??
			((r: EventRouter, o: FileWatcherOptions) => new FileWatcherSource(r, o));
		const watcher = buildFileWatcher(router, {
			root: opts.projectRoot,
			// Reading changed files for markers only pays off when a skill listens
			// for them; the subscriptions are registered by the boot pipeline above.
			detectAiComments: router.listByKind('file.ai-comment').length > 0,
		});
		const cron = new ScheduleEventSource(router);

		for (const sub of router.listByKind('schedule.cron')) {
			if (sub.kind !== 'schedule.cron' || !sub.filter) continue;
			// One bad expression must not take the whole daemon down with it.
			try {
				cron.register(sub.filter.cron);
			} catch (err) {
				console.error(
					`Skipped cron subscription ${sub.id}: invalid expression "${sub.filter.cron}" (${err instanceof Error ? err.message : String(err)})`,
				);
			}
		}

		// CI watch is opt-in and requires `gh` — construct the source and its
		// built-in subscription only when both hold. The
		// subscription is hardcoded (not derived from any skill file) because
		// this is a built-in feature, not something users author YAML for; it
		// still flows through the exact same router/dispatcher pipeline a
		// skill-declared subscription would.
		const isGhAvailableImpl = opts.isGhAvailableFn ?? isGhAvailable;
		let ciSource: Pick<CiEventSource, 'start' | 'stop'> | undefined;
		if (opts.ciWatch?.enabled) {
			if (isGhAvailableImpl()) {
				router.subscribe({
					id: 'builtin:ci-investigator',
					kind: 'ci.job.failed',
					target: {kind: 'agent', name: 'verify-ci-investigator'},
					source: 'manifest',
					ownerSkill: 'builtin',
				});
				console.log(
					'CI watch active: failed GitHub Actions runs on the current branch will be ' +
						"investigated and the diagnosis posted to that branch's open PR.",
				);
				const ciWatchState = await readCiWatchState(opts.projectRoot);
				const buildCiEventSource =
					opts.ciEventSourceFactory ??
					((r: EventRouter, o: CiEventSourceOptions) =>
						new CiEventSource(r, o));
				// Serialize state writes through a promise chain: `pollOnce()` can
				// fire this callback again before the previous write lands (a short
				// custom pollIntervalMs, or a slow filesystem), and unserialized
				// writes could complete out of order, leaving a smaller id set
				// persisted than what was actually last seen.
				let writeQueue = Promise.resolve();
				ciSource = buildCiEventSource(router, {
					pollIntervalMs: opts.ciWatch.pollIntervalMs,
					maxPollIntervalMs: opts.ciWatch.maxPollIntervalMs,
					onDetected: () => sendNotification('ciFailureDetected'),
					initialSeenFailedRunIds: ciWatchState.seenFailedRunIds,
					onSeenFailedRunIdsChanged: ids => {
						writeQueue = writeQueue.then(() =>
							writeCiWatchState(opts.projectRoot, {
								seenFailedRunIds: ids,
							}).catch(err =>
								console.error(
									`Failed to persist CI-watch state: ${formatError(err)}`,
								),
							),
						);
					},
				});
			} else {
				console.log('CI watch is enabled but gh CLI was not found — skipping.');
			}
		}

		// A user-authored skill can subscribe to `ci.job.failed` even when CI
		// watch itself is off (disabled in config, or `gh` missing) — nothing
		// will ever emit that kind in that case, so the subscription is silently
		// dead. Warn at boot rather than leaving the user to debug "my skill
		// never runs" with no clue why.
		if (!ciSource) {
			const dormantCiSubs = router
				.listByKind('ci.job.failed')
				.filter(sub => sub.id !== 'builtin:ci-investigator');
			if (dormantCiSubs.length > 0) {
				console.warn(
					`Warning: ${dormantCiSubs.length} skill subscription(s) to 'ci.job.failed' will never fire ` +
						`because CI watch is not active (ciWatch.enabled is false, or gh CLI was not found): ` +
						dormantCiSubs.map(sub => sub.id).join(', '),
				);
			}
		}

		let stopPromise: Promise<void> | null = null;
		const stop = (): Promise<void> => {
			// Idempotent: subsequent callers get the in-flight Promise so they
			// can await the same shutdown rather than racing it.
			if (stopPromise) return stopPromise;
			stopPromise = (async () => {
				// Close admission synchronously, before awaiting watcher teardown.
				// Already queued router callbacks must not start another run.
				backpressure.dispose();
				cron.stop();
				ciSource?.stop();
				const draining = skillDispatcher.stop();
				await watcher.stop();
				await draining;
				try {
					// MCP stdio servers are child processes with open pipes; left
					// connected they keep the event loop alive and the daemon never
					// exits after an IPC `shutdown`. Keep the IPC server alive and the
					// lockfile in place until MCP disconnects, so concurrent `daemon start`
					// probes see the live daemon rather than treating a closed IPC
					// endpoint as stale and starting a duplicate daemon.
					await toolManager.disconnectMCP();
				} finally {
					try {
						// Removing the lockfile before closing the IPC server ensures
						// callers of readLiveLockfile never observe a closed IPC endpoint
						// while the lockfile is still present. A concurrent start landing
						// in the microtask gap between removeLockfile and ipcServer.stop()
						// will find no lockfile and proceed; DaemonIpcServer.start()
						// already unlinks any lingering socket from a prior run.
						await removeLockfile(opts.projectRoot, process.pid);
					} finally {
						await ipcServer.stop();
					}
				}
			})();
			return stopPromise;
		};
		stopHandler.fn = stop;

		await watcher.start();
		await ipcServer.start();

		try {
			// Rewrite the claim with the socket path now that the endpoint exists.
			// `writeLockfile` renames into place, so a reader sees either the
			// claim or this, never a half-written file.
			await writeLockfile({
				pid: process.pid,
				socketPath: getSocketPath(opts.projectRoot),
				startedAt: Date.now(),
				projectRoot: opts.projectRoot,
				// Same resolution as entry.ts, so `daemon status` reports the
				// level actually in effect.
				ciTrustLevel: isTrustLevel(process.env.NANOCODER_CI_TRUST_LEVEL)
					? process.env.NANOCODER_CI_TRUST_LEVEL
					: 'comment-only',
			});
		} catch (err) {
			await stop().catch(() => releaseClaim());
			throw err;
		}

		// Started last, and after the lockfile write: `CiEventSource.start()`
		// only schedules a 0ms timer (it doesn't await a live `gh` call), so
		// this doesn't block boot either way — but keeping it after the parts
		// `daemon start` actually waits on keeps that invariant obviously true
		// rather than relying on `CiEventSource`'s internals staying that way.
		// Wrapped the same way as the lockfile write above: a custom
		// `ciEventSourceFactory` (test seam) could hand back a `start()` that
		// throws, and without this the watcher/IPC server/lockfile would already
		// be live with nothing cleaning them up.
		try {
			await ciSource?.start();
		} catch (err) {
			await stop();
			throw err;
		}
		// Signal handling lives in the daemon's process entry point
		// (source/daemon/entry.ts). Registering handlers here too would race
		// the entry's handler and process.exit(0) before our cleanup finishes.

		return {stop};
	} catch (err) {
		// The claim is held by this pid from the moment it is taken, so it has
		// to be handed back on every path that does not reach a running daemon.
		await releaseClaim().catch(() => undefined);
		throw err;
	}
}
