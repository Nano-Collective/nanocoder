import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import React from 'react';
import {commandRegistry} from '@/commands';
import {runCheckpointSubcommand} from '@/commands/checkpoint';
import {lazyCommands} from '@/commands/lazy-registry';
import {setToolManagerGetter} from '@/message-handler';
import {DELAY_COMMAND_COMPLETE_MS} from '@/constants';
import {getSessionContextLimit, resetSessionContextLimit} from '@/models/index';
import {resetAutoCompactSession} from '@/conversation/compaction/auto-compact';
import type {
	CommandContext,
	Message,
	MessageSubmissionOptions,
	StatefulCommand,
} from '@/types/index';
import {dispatchSlashCommand} from './command-dispatcher.js';

commandRegistry.registerLazy(lazyCommands);

let lastContext: CommandContext | undefined;
const probeCommand: StatefulCommand = {
	name: 'dispatcher-probe',
	description: 'Records the context it was given',
	run: async context => {
		lastContext = context;
		return 'done';
	},
};
commandRegistry.registerLazy({
	name: probeCommand.name,
	description: probeCommand.description,
	load: async () => probeCommand,
});

commandRegistry.registerLazy({
	name: 'dispatcher-slow-failure',
	description: 'Shows a spinner, then throws',
	progressLabel: 'Working',
	load: async () => ({
		name: 'dispatcher-slow-failure',
		description: 'Shows a spinner, then throws',
		progressLabel: 'Working',
		run: async () => {
			throw new Error('boom');
		},
	}),
});

function createOptions(
	overrides: Partial<MessageSubmissionOptions> = {},
): MessageSubmissionOptions {
	return {
		customCommandCache: new Map(),
		customCommandLoader: null,
		customCommandExecutor: null,
		onClearMessages: async () => {},
		onRenameSession: () => {},
		onEnterModelSelectionMode: () => {},
		onEnterModelDatabaseMode: () => {},
		onEnterSettingsMode: () => {},
		onEnterExplorerMode: () => {},
		onEnterIdeSelectionMode: () => {},
		onEnterTune: () => {},
		onEnterCheckpointLoadMode: () => {},
		onShowStatus: () => {},
		onHandleChatMessage: async () => {},
		onAddToChatQueue: () => {},
		setLiveComponent: () => {},
		setLiveComponentCapturesInput: () => {},
		setIsToolExecuting: () => {},
		setMessages: () => {},
		messages: [],
		provider: 'test',
		providerConfig: null,
		client: null,
		model: 'test',
		theme: 'dark',
		updateInfo: null,
		getMessageTokens: () => 0,
		...overrides,
	};
}

function queuedText(node: React.ReactNode): string {
	if (!React.isValidElement(node)) return '';
	const {message} = node.props as {message?: unknown};
	return typeof message === 'string' ? message : '';
}

function wait(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

test.serial('/retry forwards the replacement boundary and attachments to chat', async t => {
	const images = [{data: 'aW1hZ2U=', mediaType: 'image/png'}];
	const messages: Message[] = [
		{role: 'user', content: 'Previous prompt'},
		{role: 'assistant', content: 'Previous response'},
		{role: 'user', content: 'Describe this image', images},
		{role: 'assistant', content: 'Old attempt'},
	];
	const calls: Parameters<MessageSubmissionOptions['onHandleChatMessage']>[] = [];

	await dispatchSlashCommand(
		'/retry',
		createOptions({
			messages,
			onHandleChatMessage: async (...args) => {
				calls.push(args);
			},
		}),
	);

	t.deepEqual(calls, [
		['Describe this image', 'Describe this image', images, undefined, 2],
	]);
});

test.serial('a stateful command gets its args and the app state in a context', async t => {
	const messages: Message[] = [{role: 'user', content: 'hi'}];
	let completed = 0;
	await dispatchSlashCommand(
		'/dispatcher-probe one two',
		createOptions({messages, onCommandComplete: () => completed++}),
	);

	t.deepEqual(lastContext?.args, ['one', 'two']);
	t.is(lastContext?.messages, messages);
	t.is(completed, 1, "'done' hands the prompt back at once");
});

test.serial('a stateful command reads the submission commandArgs when set', async t => {
	// useAppHandlers strips VS Code context from these; the split message
	// would still carry it.
	await dispatchSlashCommand(
		'/dispatcher-probe kept [@file]<!--vscode-context-->',
		createOptions({commandArgs: ['kept']}),
	);
	t.deepEqual(lastContext?.args, ['kept']);
});

test.serial("'done-after-render' completes after the render delay", async t => {
	let completed = false;
	let renamed: string | undefined;
	await dispatchSlashCommand(
		'/rename My session',
		createOptions({
			onRenameSession: name => {
				renamed = name;
			},
			onCommandComplete: () => {
				completed = true;
			},
		}),
	);

	t.is(renamed, 'My session');
	t.false(completed);
	await wait(DELAY_COMMAND_COMPLETE_MS + 25);
	t.true(completed);
});

test.serial('/clear runs through the context: messages, then the clear counter', async t => {
	const calls: string[] = [];
	await dispatchSlashCommand(
		'/clear',
		createOptions({
			onClearMessages: async () => {
				calls.push('clear-messages');
			},
			onClearCounterIncrement: () => calls.push('clear-counter'),
		}),
	);
	t.deepEqual(calls, ['clear-messages', 'clear-counter']);
});

test.serial('/status shows the status through the context', async t => {
	let shown = 0;
	await dispatchSlashCommand(
		'/status',
		createOptions({onShowStatus: () => shown++}),
	);
	t.is(shown, 1);
});

test.serial('a blocked custom command prompt never reaches the model', async t => {
	const sent: string[] = [];
	let completed = false;
	const customCommandCache = new Map([
		['foo', {name: 'foo', fullName: 'foo', metadata: {}, content: 'expanded'}],
	]) as unknown as MessageSubmissionOptions['customCommandCache'];
	await dispatchSlashCommand(
		'/foo',
		createOptions({
			customCommandCache,
			customCommandExecutor: {
				execute: () => 'expanded foo prompt',
			} as unknown as MessageSubmissionOptions['customCommandExecutor'],
			gateExpandedPrompt: async () => null,
			onHandleChatMessage: async message => {
				sent.push(message);
			},
			onCommandComplete: () => {
				completed = true;
			},
		}),
	);
	t.deepEqual(sent, []);
	t.true(completed, 'a blocked command still completes');
});

test.serial('a custom command prompt is sent as the gate returns it', async t => {
	const sent: string[] = [];
	const customCommandCache = new Map([
		['foo', {name: 'foo', fullName: 'foo', metadata: {}, content: 'expanded'}],
	]) as unknown as MessageSubmissionOptions['customCommandCache'];
	await dispatchSlashCommand(
		'/foo',
		createOptions({
			customCommandCache,
			customCommandExecutor: {
				execute: () => 'expanded foo prompt',
			} as unknown as MessageSubmissionOptions['customCommandExecutor'],
			gateExpandedPrompt: async prompt => `ctx\n${prompt}`,
			onHandleChatMessage: async message => {
				sent.push(message);
			},
		}),
	);
	t.deepEqual(sent, ['ctx\nexpanded foo prompt']);
});

test.serial('hook context added by the gate is not shown as the displayed message', async t => {
	let displayed: string | undefined = 'unset';
	const customCommandCache = new Map([
		['foo', {name: 'foo', fullName: 'foo', metadata: {}, content: 'expanded'}],
	]) as unknown as MessageSubmissionOptions['customCommandCache'];
	await dispatchSlashCommand(
		'/foo',
		createOptions({
			customCommandCache,
			customCommandExecutor: {
				execute: () => 'expanded foo prompt',
			} as unknown as MessageSubmissionOptions['customCommandExecutor'],
			gateExpandedPrompt: async prompt =>
				`<hook-context>\nctx\n</hook-context>\n\n${prompt}`,
			onHandleChatMessage: async (_message, displayValue) => {
				displayed = displayValue;
			},
		}),
	);
	t.is(displayed, 'expanded foo prompt');
});

test.serial('a blocked built-in submission never reaches the model', async t => {
	const sent: string[] = [];
	const gated: string[] = [];
	await dispatchSlashCommand(
		'/dispatcher-probe',
		createOptions({
			gateExpandedPrompt: async prompt => {
				gated.push(prompt);
				return null;
			},
			onHandleChatMessage: async message => {
				sent.push(message);
			},
		}),
	);
	await lastContext?.submitChatMessage('design sk-live-abc123', 'shown');
	t.deepEqual(gated, ['design sk-live-abc123']);
	t.deepEqual(sent, []);
});

test.serial('a built-in submission is sent as the gate returns it', async t => {
	let sent: {message: string; display?: string} | undefined;
	await dispatchSlashCommand(
		'/dispatcher-probe',
		createOptions({
			gateExpandedPrompt: async prompt =>
				`<hook-context>\nctx\n</hook-context>\n\n${prompt}`,
			onHandleChatMessage: async (message, display) => {
				sent = {message, display};
			},
		}),
	);
	await lastContext?.submitChatMessage('retry me');
	t.deepEqual(sent, {
		message: '<hook-context>\nctx\n</hook-context>\n\nretry me',
		display: 'retry me',
	});
	await lastContext?.submitChatMessage('retry me', 'shown');
	t.is(sent?.display, 'shown');
});

test.serial('a built-in submission without a gate is passed through unchanged', async t => {
	let sent: unknown[] = [];
	await dispatchSlashCommand(
		'/dispatcher-probe',
		createOptions({
			onHandleChatMessage: async (...args) => {
				sent = args;
			},
		}),
	);
	await lastContext?.submitChatMessage('plain', 'shown');
	t.deepEqual(sent, ['plain', 'shown']);
});

test.serial('a project command named like a stateful built-in still wins', async t => {
	let cleared = false;
	let completed = false;
	const customCommandCache = new Map([
		['clear', {name: 'clear', fullName: 'clear'}],
	]) as unknown as MessageSubmissionOptions['customCommandCache'];
	await dispatchSlashCommand(
		'/clear',
		createOptions({
			customCommandCache,
			onClearMessages: async () => {
				cleared = true;
			},
			onCommandComplete: () => {
				completed = true;
			},
		}),
	);
	t.false(cleared, 'the built-in /clear should not run');
	t.true(completed);
});

test.serial('a stateful command that throws still releases its spinner', async t => {
	const live: React.ReactNode[] = [];
	await t.throwsAsync(
		dispatchSlashCommand(
			'/dispatcher-slow-failure',
			createOptions({setLiveComponent: node => live.push(node)}),
		),
		{message: 'boom'},
	);
	t.is(live.length, 2);
	t.true(React.isValidElement(live[0]));
	t.is(live[1], null);
});

for (const [message, mode] of [
	['/model', 'model-selection'],
	['/model browse', 'model-database'],
	['/model-database', 'model-database'],
	['/explorer', 'explorer'],
	['/ide', 'ide'],
	['/tune', 'tune'],
	['/settings', 'settings:'],
	['/settings MCP', 'settings:mcp'],
] as const) {
	test.serial(`${message} opens ${mode} and completes at once`, async t => {
		const calls: string[] = [];
		await dispatchSlashCommand(
			message,
			createOptions({
				commandArgs: message.slice(1).split(/\s+/).slice(1),
				onEnterModelSelectionMode: () => calls.push('model-selection'),
				onEnterModelDatabaseMode: () => calls.push('model-database'),
				onEnterExplorerMode: () => calls.push('explorer'),
				onEnterIdeSelectionMode: () => calls.push('ide'),
				onEnterTune: () => calls.push('tune'),
				onEnterSettingsMode: tab => calls.push(`settings:${tab ?? ''}`),
				onCommandComplete: () => calls.push('complete'),
			}),
		);
		t.deepEqual(calls, [mode, 'complete']);
	});
}

test.serial('/settings with an unknown tab errors and completes after render', async t => {
	const queued: React.ReactNode[] = [];
	let opened = false;
	let completed = false;
	await dispatchSlashCommand(
		'/settings nope',
		createOptions({
			commandArgs: ['nope'],
			onAddToChatQueue: node => queued.push(node),
			onEnterSettingsMode: () => {
				opened = true;
			},
			onCommandComplete: () => {
				completed = true;
			},
		}),
	);
	t.false(opened);
	t.true(queuedText(queued[0]).includes('Unknown settings tab: "nope"'));
	t.false(completed);
	await wait(DELAY_COMMAND_COMPLETE_MS + 25);
	t.true(completed);
});

test.serial('a retired name says where it moved, then opens the tab and ignores its own args', async t => {
	const calls: string[] = [];
	const queued: React.ReactNode[] = [];
	await dispatchSlashCommand(
		'/setup-providers extra',
		createOptions({
			commandArgs: ['extra'],
			onAddToChatQueue: node => queued.push(node),
			onEnterSettingsMode: tab => calls.push(`settings:${tab ?? ''}`),
			onCommandComplete: () => calls.push('complete'),
		}),
	);
	t.deepEqual(calls, ['settings:providers', 'complete']);
	t.is(
		queuedText(queued[0]),
		'/setup-providers has moved to /settings — opening the providers tab. Use /settings providers next time.',
	);
});

test.serial('a project command named like a retired command still wins', async t => {
	let opened = false;
	const customCommandCache = new Map([
		['setup-mcp', {name: 'setup-mcp', fullName: 'setup-mcp'}],
	]) as unknown as MessageSubmissionOptions['customCommandCache'];
	await dispatchSlashCommand(
		'/setup-mcp',
		createOptions({
			customCommandCache,
			onEnterSettingsMode: () => {
				opened = true;
			},
		}),
	);
	t.false(opened);
});

test.serial('built-in names match in any case', async t => {
	const calls: string[] = [];
	const options = createOptions({
		onShowStatus: () => calls.push('status'),
		onEnterSettingsMode: tab => calls.push(`settings:${tab ?? ''}`),
		onEnterModelDatabaseMode: () => calls.push('model-database'),
	});
	await dispatchSlashCommand('/STATUS', options);
	await dispatchSlashCommand('/Setup-MCP', options);
	await dispatchSlashCommand('/Model-Database', {...options, commandArgs: []});
	t.deepEqual(calls, ['status', 'settings:mcp', 'model-database']);
});

test.serial('/sessions and /history open the session picker through the alias table', async t => {
	for (const message of ['/sessions', '/History --all']) {
		const showAll: Array<boolean | undefined> = [];
		await dispatchSlashCommand(
			message,
			createOptions({
				onEnterSessionSelectorMode: all => showAll.push(all),
				onResumeSession: () => {},
			}),
		);
		t.deepEqual(showAll, [message.includes('--all') ? true : undefined], message);
	}
});

test.serial('a project command keeps matching its exact name', async t => {
	let status = 0;
	let completed = false;
	const customCommandCache = new Map([
		['Status', {name: 'Status', fullName: 'Status'}],
	]) as unknown as MessageSubmissionOptions['customCommandCache'];
	const options = createOptions({
		customCommandCache,
		onShowStatus: () => status++,
		onCommandComplete: () => {
			completed = true;
		},
	});
	await dispatchSlashCommand('/Status', options);
	t.is(status, 0, 'the project command wins for its own spelling');
	t.true(completed);
	await dispatchSlashCommand('/STATUS', options);
	t.is(status, 1, 'any other spelling is the built-in');
});

test.serial('/retry hands off to the chat turn and does not complete itself', async t => {
	const submitted: string[] = [];
	let completed = 0;
	await dispatchSlashCommand(
		'/retry',
		createOptions({
			messages: [{role: 'user', content: 'retry me'}],
			onHandleChatMessage: async message => {
				submitted.push(message);
			},
			onCommandComplete: () => completed++,
		}),
	);
	await wait(DELAY_COMMAND_COMPLETE_MS + 25);
	t.deepEqual(submitted, ['retry me']);
	t.is(completed, 0, 'the retried turn signals completion, not the command');
});

test.serial('/retry strips earlier hook and turn context before the hook sees the prompt', async t => {
	const gateInputs: string[] = [];
	const sent: string[] = [];
	let messages = [
		{
			role: 'user' as const,
			content:
				'<hook-context>\nold ctx\n</hook-context>\n\n<hook-context>\nmore\n</hook-context>\n\nretry me\n\n<turn-context>\nskills\n</turn-context>',
		},
	];
	for (let i = 0; i < 2; i++) {
		await dispatchSlashCommand(
			'/retry',
			createOptions({
				messages,
				gateExpandedPrompt: async prompt => {
					gateInputs.push(prompt);
					return `<hook-context>\nnew ctx\n</hook-context>\n\n${prompt}`;
				},
				onHandleChatMessage: async message => {
					sent.push(message);
					messages = [{role: 'user', content: message}];
				},
			}),
		);
	}
	await wait(DELAY_COMMAND_COMPLETE_MS + 25);
	t.deepEqual(gateInputs, ['retry me', 'retry me']);
	t.deepEqual(sent, [
		'<hook-context>\nnew ctx\n</hook-context>\n\nretry me',
		'<hook-context>\nnew ctx\n</hook-context>\n\nretry me',
	]);
});

test.serial('/retry keeps a quoted --model value whole', async t => {
	const switches: string[] = [];
	await dispatchSlashCommand(
		'/retry --model "my model" --provider local',
		createOptions({
			messages: [{role: 'user', content: 'again'}],
			onSwitchModel: async (provider, model) => {
				switches.push(`${provider}/${model}`);
				return true;
			},
		}),
	);
	t.deepEqual(switches, ['local/my model']);
});

test.serial('/checkpoint load picks from a list, or says there is none', async t => {
	const originalCwd = process.cwd();
	const workspace = mkdtempSync(join(tmpdir(), 'dispatcher-checkpoint-'));
	process.chdir(workspace);
	try {
		const queued: React.ReactNode[] = [];
		let completed = 0;
		const picked: number[] = [];
		const messages: Message[] = [{role: 'user', content: 'hi'}];
		const options = createOptions({
			messages,
			onAddToChatQueue: node => queued.push(node),
			onCommandComplete: () => completed++,
			onEnterCheckpointLoadMode: (checkpoints, count) =>
				picked.push(checkpoints.length, count),
		});

		await dispatchSlashCommand('/checkpoint load', options);
		t.true(queuedText(queued[0]).includes('No checkpoints available'));
		t.is(completed, 1);

		await runCheckpointSubcommand(['create', 'first'], messages, {
			provider: 'test',
			model: 'test',
		});
		await dispatchSlashCommand('/checkpoint restore', options);
		t.deepEqual(picked, [1, 1]);
		await wait(DELAY_COMMAND_COMPLETE_MS + 25);
		t.is(completed, 1, 'the picker completes the command, not the dispatcher');
	} finally {
		process.chdir(originalCwd);
		rmSync(workspace, {recursive: true, force: true});
	}
});

test.serial('other /checkpoint subcommands show their output like a read-only command', async t => {
	const queued: React.ReactNode[] = [];
	let completed = false;
	await dispatchSlashCommand(
		'/checkpoint help',
		createOptions({
			onAddToChatQueue: node => queued.push(node),
			onCommandComplete: () => {
				completed = true;
			},
		}),
	);
	await wait(0);
	t.true(React.isValidElement(queued[0]));
	t.false(completed);
	await wait(DELAY_COMMAND_COMPLETE_MS + 25);
	t.true(completed);
});

test.serial('/stats completes only when its live card closes', async t => {
	let live: React.ReactNode = null;
	const capture: boolean[] = [];
	let completed = 0;
	await dispatchSlashCommand(
		'/stats 3m',
		createOptions({
			setLiveComponent: node => {
				live = node;
			},
			setLiveComponentCapturesInput: value => capture.push(value),
			onCommandComplete: () => completed++,
		}),
	);
	await wait(DELAY_COMMAND_COMPLETE_MS + 25);
	t.is(completed, 0, 'the card is still open');
	t.deepEqual(capture, [true]);

	(live as React.ReactElement<{onClose: () => void}>).props.onClose();
	await wait(0);
	t.is(live, null);
	t.deepEqual(capture, [true, false]);
	t.is(completed, 1);
});

test.serial('/login copilot completes when the device flow finishes', async t => {
	let live: React.ReactNode = null;
	const executing: boolean[] = [];
	const queued: React.ReactNode[] = [];
	let completed = 0;
	await dispatchSlashCommand(
		'/login COPILOT Work Copilot',
		createOptions({
			setLiveComponent: node => {
				live = node;
			},
			setIsToolExecuting: value => executing.push(value),
			onAddToChatQueue: node => queued.push(node),
			onCommandComplete: () => completed++,
		}),
	);
	const element = live as React.ReactElement<{
		providerName: string;
		onDone: (result: {success: boolean; error?: string}) => void;
	}>;
	t.is(element.props.providerName, 'Work Copilot');
	t.deepEqual(executing, [true]);
	t.is(completed, 0);

	element.props.onDone({success: false, error: 'denied'});
	await wait(0);
	t.is(live, null);
	t.deepEqual(executing, [true, false]);
	t.is(queuedText(queued[0]), 'denied');
	t.is(completed, 1);
});

test.serial('/login without a known target shows its usage like a read-only command', async t => {
	const queued: React.ReactNode[] = [];
	let live = false;
	let completed = false;
	await dispatchSlashCommand(
		'/login github',
		createOptions({
			setLiveComponent: () => {
				live = true;
			},
			onAddToChatQueue: node => queued.push(node),
			onCommandComplete: () => {
				completed = true;
			},
		}),
	);
	await wait(0);
	t.false(live);
	t.true(queuedText(queued[0]).startsWith('Usage: /login <codex|copilot>'));
	t.false(completed);
	await wait(DELAY_COMMAND_COMPLETE_MS + 25);
	t.true(completed);
});

test.serial('/context-max sets the session limit and completes after render', async t => {
	let completed = 0;
	try {
		await dispatchSlashCommand(
			'/context-max 64k',
			createOptions({onCommandComplete: () => completed++}),
		);
		t.is(getSessionContextLimit(), 64_000);
		t.is(completed, 0);
		await wait(DELAY_COMMAND_COMPLETE_MS + 25);
		t.is(completed, 1);
	} finally {
		resetSessionContextLimit();
	}
});

test.serial('/compact completes at once with nothing to compact, after render otherwise', async t => {
	const queued: React.ReactNode[] = [];
	let completed = 0;
	const options = createOptions({
		onAddToChatQueue: node => queued.push(node),
		onCommandComplete: () => completed++,
	});
	try {
		await dispatchSlashCommand('/compact', options);
		t.true(queuedText(queued[0]).includes('No messages to compact'));
		t.is(completed, 1);

		await dispatchSlashCommand('/compact --auto-off', options);
		t.true(queuedText(queued[1]).includes('Auto-compact disabled'));
		t.is(completed, 1);
		await wait(DELAY_COMMAND_COMPLETE_MS + 25);
		t.is(completed, 2);
	} finally {
		resetAutoCompactSession();
	}
});

test.serial('/custom-commands is the old name of /commands', async t => {
	const originalCwd = process.cwd();
	const workspace = mkdtempSync(join(tmpdir(), 'dispatcher-custom-commands-'));
	process.chdir(workspace);
	try {
		const listed: React.ReactNode[] = [];
		await dispatchSlashCommand(
			'/custom-commands',
			createOptions({onAddToChatQueue: node => listed.push(node)}),
		);
		await wait(0);
		const viaCommands: React.ReactNode[] = [];
		await dispatchSlashCommand(
			'/commands',
			createOptions({onAddToChatQueue: node => viaCommands.push(node)}),
		);
		await wait(0);
		t.is(
			(listed[0] as React.ReactElement).type,
			(viaCommands[0] as React.ReactElement).type,
		);

		const prompts: string[] = [];
		await dispatchSlashCommand(
			'/custom-commands create review-code',
			createOptions({
				onHandleChatMessage: async message => {
					prompts.push(message);
				},
			}),
		);
		t.true(existsSync(join(workspace, '.nanocoder', 'commands', 'review-code.md')));
		t.is(prompts.length, 1);
	} finally {
		process.chdir(originalCwd);
		rmSync(workspace, {recursive: true, force: true});
	}
});

test.serial('create subcommands scaffold a file and hand off to the design conversation', async t => {
	const originalCwd = process.cwd();
	const workspace = mkdtempSync(join(tmpdir(), 'dispatcher-create-'));
	process.chdir(workspace);
	try {
		const prompts: string[] = [];
		const queued: React.ReactNode[] = [];
		let completed = 0;
		const options = createOptions({
			onHandleChatMessage: async message => {
				prompts.push(message);
			},
			onAddToChatQueue: node => queued.push(node),
			onCommandComplete: () => completed++,
		});

		await dispatchSlashCommand('/agents create reviewer', options);
		t.true(existsSync(join(workspace, '.nanocoder', 'agents', 'reviewer.md')));
		t.is(prompts.length, 1);
		await wait(DELAY_COMMAND_COMPLETE_MS + 25);
		t.is(completed, 0, 'the design conversation completes the command');

		await dispatchSlashCommand('/skills create', options);
		t.true(queuedText(queued.at(-1)).includes('Usage: /skills create'));
		t.is(completed, 1, 'a usage error completes at once');
	} finally {
		process.chdir(originalCwd);
		rmSync(workspace, {recursive: true, force: true});
	}
});

test.serial('MCP prompts and custom commands complete through the dispatcher', async t => {
	const prompts = [
		{name: 'review', serverName: 'gh', arguments: [{name: 'repo', required: true}]},
		{name: 'greet', serverName: 'docs', arguments: []},
	];
	setToolManagerGetter(
		() =>
			({
				getMCPClient: () => ({
					getAllPrompts: () => prompts,
					getPrompt: async () => ({
						messages: [{role: 'user', content: {type: 'text', text: 'hi'}}],
					}),
				}),
			}) as never,
	);
	try {
		let completed = 0;
		const sent: string[] = [];
		const options = createOptions({
			onCommandComplete: () => completed++,
			onHandleChatMessage: async message => {
				sent.push(message);
			},
		});

		// A reported error completes after its message renders.
		await dispatchSlashCommand('/mcp:gh:review', options);
		t.is(completed, 0);
		await wait(DELAY_COMMAND_COMPLETE_MS + 25);
		t.is(completed, 1);

		// A prompt that becomes a chat turn leaves completion to that turn.
		await dispatchSlashCommand('/mcp:docs:greet', options);
		await wait(DELAY_COMMAND_COMPLETE_MS + 25);
		t.is(sent.length, 1);
		t.regex(String(sent[0]), /<external_content source="mcp:docs">/);
		t.regex(String(sent[0]), /\nhi\n/);
		t.is(completed, 1);

		// A custom command that renders nothing completes at once.
		const customCommandCache = new Map([
			['empty', {name: 'empty', fullName: 'empty'}],
		]) as unknown as MessageSubmissionOptions['customCommandCache'];
		await dispatchSlashCommand('/empty', {...options, customCommandCache});
		t.is(completed, 2);
	} finally {
		setToolManagerGetter(() => null);
	}
});

// What useVSCodePromptHandling appends when an editor selection is attached.
const VSCODE_CONTEXT =
	'\n\n[@app.ts (lines 1-2)]<!--vscode-context-->\n```\nconst a = 1;\n```<!--/vscode-context-->';

test.serial('an attached VS Code selection is not part of a command\'s raw args', async t => {
	await dispatchSlashCommand(
		`/dispatcher-probe one "two three"${VSCODE_CONTEXT}`,
		createOptions(),
	);
	t.is(lastContext?.argText, 'one "two three"');
	t.deepEqual(lastContext?.rawArgs, ['one', '"two', 'three"']);
	t.deepEqual(lastContext?.args, ['one', '"two', 'three"']);
});

test.serial('/resume with an attached selection opens the picker instead of resuming it as an id', async t => {
	const opened: Array<boolean | undefined> = [];
	const queued: React.ReactNode[] = [];
	await dispatchSlashCommand(
		`/resume${VSCODE_CONTEXT}`,
		createOptions({
			onEnterSessionSelectorMode: all => opened.push(all),
			onResumeSession: () => {},
			onAddToChatQueue: node => queued.push(node),
		}),
	);
	t.deepEqual(opened, [undefined]);
	t.is(queued.length, 0, 'no "session not found" error');
});

test.serial('read-only commands still render through their handler', async t => {
	const queued: React.ReactNode[] = [];
	await dispatchSlashCommand(
		'/nope-not-a-command',
		createOptions({onAddToChatQueue: node => queued.push(node)}),
	);
	await wait(0);
	t.true(
		queued.some(node =>
			queuedText(node).includes('Unknown command: nope-not-a-command'),
		),
	);
});

test('the registry proxy refuses to run a stateful command without context', async t => {
	const proxy = commandRegistry.get(probeCommand.name);
	await t.throwsAsync(
		proxy!.handler([], [], {
			provider: 'test',
			model: 'test',
			tokens: 0,
			getMessageTokens: () => 0,
		}),
		{message: /needs app state/},
	);
});
