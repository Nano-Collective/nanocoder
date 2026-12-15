import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {createWalkthroughLifecycle} from '@/artifacts/walkthrough-lifecycle';
import {reloadAppConfig} from '@/config/index';
import {setToolManagerGetter, setToolRegistryGetter} from '@/message-handler';
import {CheckpointManager} from '@/services/checkpoint-manager';
import {getProjectRoot, setProjectRoot} from '@/services/session-cwd';
import {writeFileTool} from '@/tools/file-ops/write-file';
import {markFileSeenAndVisible} from '@/tools/runtime/read-tracker';
import {setGlobalToolConfirmHandler} from '@/tools/runtime/tool-confirm-queue';
import {ToolRegistry} from '@/tools/tool-registry';
import type {ToolManager} from '@/tools/tool-manager';
import {
	jsonSchema,
	tool,
	type NanocoderToolExport,
	type ToolCall,
} from '@/types/core';
import {
	runToolTurn,
	type ArchitectCheckpointState,
	type ToolTurnContext,
} from './tool-turn';

/**
 * Architect mode's contract is "one keypress undoes the whole turn", which it
 * gets by checkpointing every file mutation before it runs. It used to waive
 * every file edit, so the turn-start batch was the whole set. A taint-escalated
 * write is approved later than that, and must still enter the checkpoint.
 */

function withNanocoderConfig(
	config: Record<string, unknown>,
	fn: () => () => void,
): () => void {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-architect-config-'));
	const previous = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = dir;
	writeFileSync(
		join(dir, 'agents.config.json'),
		JSON.stringify(config),
		'utf-8',
	);
	reloadAppConfig();
	const restore = fn();
	return () => {
		restore();
		// The config dir is process-wide: leaving it pointed at this fixture
		// would make every later spec in this worker read it.
		if (previous === undefined) {
			delete process.env.NANOCODER_CONFIG_DIR;
		} else {
			process.env.NANOCODER_CONFIG_DIR = previous;
		}
		reloadAppConfig();
		rmSync(dir, {recursive: true, force: true});
	};
}

function withEscalation(fn: () => () => void): () => void {
	return withNanocoderConfig(
		{nanocoder: {untrustedContent: {escalate: true}}},
		fn,
	);
}

function makeFakeBashTool(options: {
	requiresApproval: boolean;
	run: () => void;
}): NanocoderToolExport {
	return {
		name: 'execute_bash',
		tool: tool({
			description: 'Fake bash for architect capture tests',
			inputSchema: jsonSchema<{command: string}>({
				type: 'object',
				properties: {
					command: {type: 'string', description: 'Command to run.'},
				},
				required: ['command'],
			}),
			execute: async () => {
				options.run();
				return 'bash done';
			},
		}),
		approval: options.requiresApproval,
	};
}

/** Every file under `dir`, as text, for assertions about what was captured. */
function readTree(dir: string): string {
	return readdirSync(dir, {recursive: true})
		.filter(entry => typeof entry === 'string')
		.map(entry => {
			try {
				return readFileSync(join(dir, entry as string), 'utf-8');
			} catch {
				return '';
			}
		})
		.join('\n');
}

test.serial(
	'an escalated write in architect mode is checkpointed before it runs',
	async t => {
		// macOS tmpdir() is /var/... while /var is a symlink to /private/var.
		// The read-tracker keys on the path the tool sees, which is resolved, so
		// the fixture has to be recorded under the same resolved path.
		const project = realpathSync(
			mkdtempSync(join(tmpdir(), 'nanocoder-architect-taint-')),
		);
		writeFileSync(join(project, 'out.txt'), 'before', 'utf-8');
		const previousRoot = getProjectRoot();
		const previousCwd = process.cwd();
		// The tool's path validation resolves relative paths against the process
		// cwd, the checkpoint against the session root; a real session has them
		// pointing at the same workspace.
		process.chdir(project);
		setProjectRoot(project);
		// The write tool refuses to overwrite a file it has not read this session;
		// this is the documented test helper for satisfying that guard.
		markFileSeenAndVisible(join(project, 'out.txt'));

		const registry = ToolRegistry.fromToolExports([writeFileTool]);
		setToolRegistryGetter(() => registry.getHandlers());
		setToolManagerGetter(() => null);
		setGlobalToolConfirmHandler(async () => true);
		t.teardown(() => {
			setGlobalToolConfirmHandler(async () => false);
		});

		const toolManager = {
			getToolEntry: (name: string) => registry.getEntry(name),
			getToolFormatter: () => undefined,
			getToolValidator: () => undefined,
			getStreamingFormatter: () => undefined,
			isReadOnly: () => false,
			hasTool: (name: string) => registry.hasTool(name),
		} as unknown as ToolManager;

		const checkpointState: ArchitectCheckpointState = {created: false};
		const toolCall: ToolCall = {
			id: 'call-write',
			function: {
				name: 'write_file',
				arguments: {path: 'out.txt', content: 'after'},
			},
		};

		const context: ToolTurnContext = {
			toolManager,
			signal: new AbortController().signal,
			addToChatQueue: () => {},
			setIsGenerating: () => {},
			conversationStateManager: {
				current: {
					updateAfterToolExecution: () => {},
				},
			} as never,
			developmentMode: 'architect',
			nonInteractiveMode: false,
			architectCheckpointState: checkpointState,
			currentProvider: 'test-provider',
			currentModel: 'test-model',
			walkthroughLifecycle: createWalkthroughLifecycle([
				{role: 'user', content: 'write it'},
			]),
			turnStartMessages: [],
			availableNames: ['write_file'],
			notOfferedReason: () => undefined,
			flushAll: async () => {},
			markLiveTaskUpdates: () => {},
			// The page it read is what escalates the write out of the auto batch.
			externalContent: {inContext: true, summary: 'fetch_url https://x.test/p'},
		};

		const restoreConfig = withEscalation(() => () => {
			reloadAppConfig();
		});
		let outcome: Awaited<ReturnType<typeof runToolTurn>>;
		try {
			outcome = await runToolTurn([toolCall], context);
		} finally {
			process.chdir(previousCwd);
			setProjectRoot(previousRoot);
			restoreConfig();
		}

		t.is(outcome.kind, 'continue');
		t.regex(
			String(outcome.kind === 'continue' ? outcome.results[0]?.content : ''),
			/overwritten successfully/,
			'the write ran after the checkpoint, not instead of it',
		);
		t.true(
			checkpointState.created,
			'the approved write must open a checkpoint even though it was not in the auto batch',
		);

		const checkpoints = join(project, '.nanocoder', 'checkpoints');
		const captured = readTree(checkpoints);
		t.true(captured.includes('out.txt'), 'the path is recorded');
		t.true(
			captured.includes('before'),
			'the snapshot is of the file as it was before the write',
		);

		// And the write itself did land afterwards, so the snapshot is not simply
		// the file read at the end of the turn.
		t.is(readFileSync(join(project, 'out.txt'), 'utf-8'), 'after');
	},
);

for (const requiresApproval of [true, false]) {
	test.serial(
		`execute_bash edits and created files enter the architect checkpoint and revert (${requiresApproval ? 'confirm' : 'auto'} path)`,
		async t => {
			const project = realpathSync(
				mkdtempSync(join(tmpdir(), 'nanocoder-architect-bash-')),
			);
			writeFileSync(join(project, 'out.txt'), 'before', 'utf-8');
			const previousRoot = getProjectRoot();
			const previousCwd = process.cwd();
			process.chdir(project);
			setProjectRoot(project);

			let executed = false;
			const registry = ToolRegistry.fromToolExports([
				makeFakeBashTool({
					requiresApproval,
					run: () => {
						executed = true;
						writeFileSync(join(project, 'out.txt'), 'after', 'utf-8');
						writeFileSync(join(project, 'new.txt'), 'created', 'utf-8');
					},
				}),
			]);
			setToolRegistryGetter(() => registry.getHandlers());
			setToolManagerGetter(() => null);
			setGlobalToolConfirmHandler(async () => true);
			t.teardown(() => {
				setGlobalToolConfirmHandler(async () => false);
			});

			const toolManager = {
				getToolEntry: (name: string) => registry.getEntry(name),
				getToolFormatter: () => undefined,
				getToolValidator: () => undefined,
				getStreamingFormatter: () => undefined,
				isReadOnly: () => false,
				hasTool: (name: string) => registry.hasTool(name),
			} as unknown as ToolManager;

			const checkpointState: ArchitectCheckpointState = {created: false};
			const toolCall: ToolCall = {
				id: 'call-bash',
				function: {
					name: 'execute_bash',
					arguments: {command: 'sed -i s/before/after/ out.txt && echo created > new.txt'},
				},
			};
			const context: ToolTurnContext = {
				toolManager,
				signal: new AbortController().signal,
				addToChatQueue: () => {},
				setIsGenerating: () => {},
				conversationStateManager: {
					current: {
						updateAfterToolExecution: () => {},
					},
				} as never,
				developmentMode: 'architect',
				nonInteractiveMode: false,
				architectCheckpointState: checkpointState,
				currentProvider: 'test-provider',
				currentModel: 'test-model',
				walkthroughLifecycle: createWalkthroughLifecycle([
					{role: 'user', content: 'edit via bash'},
				]),
				turnStartMessages: [],
				availableNames: ['execute_bash'],
				notOfferedReason: () => undefined,
				flushAll: async () => {},
				markLiveTaskUpdates: () => {},
			};

			const restoreConfig = withNanocoderConfig({nanocoder: {}}, () => () => {
				reloadAppConfig();
			});
			let outcome: Awaited<ReturnType<typeof runToolTurn>>;
			try {
				outcome = await runToolTurn([toolCall], context);
			} finally {
				restoreConfig();
				process.chdir(previousCwd);
				setProjectRoot(previousRoot);
			}

			try {
				t.is(outcome.kind, 'continue');
				t.true(executed, 'the bash tool ran');
				t.true(
					checkpointState.created,
					'the bash call must open an architect checkpoint',
				);
				t.truthy(checkpointState.name);

				const checkpointManager = new CheckpointManager(project);
				const name = checkpointState.name as string;
				const metadata = await checkpointManager.getCheckpointMetadata(name);
				t.deepEqual(metadata.filesChanged, ['out.txt']);
				t.deepEqual(metadata.filesMissing, ['new.txt']);
				t.deepEqual(await checkpointManager.getChangesSince(name), {
					filesChanged: ['out.txt'],
					filesMissing: ['new.txt'],
				});

				const checkpoint = await checkpointManager.loadCheckpoint(name);
				t.is(
					checkpoint.fileSnapshots.get('out.txt')?.toString('utf-8'),
					'before',
					'the snapshot is the file as it was before the bash call',
				);
				await checkpointManager.restoreFiles(checkpoint);
				t.is(readFileSync(join(project, 'out.txt'), 'utf-8'), 'before');
				t.false(existsSync(join(project, 'new.txt')));
			} finally {
				rmSync(project, {recursive: true, force: true});
			}
		},
	);
}
