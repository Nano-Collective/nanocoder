import test from 'ava';
import {mkdtempSync, rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import React from 'react';
import {render} from 'ink-testing-library';
import {
	resetPreferencesCache,
	updateProfessionalTone,
} from '@/config/preferences';
import {setToolRegistryGetter} from '@/message-handler';
import {getLastBuiltPrompt} from '@/conversation/prompt-builder';
import {appendTurnContext, stripTurnContext} from '@/utils/turn-context';
import {getBaseSystemPrompt, useChatHandler} from './useChatHandler';
import type {UseChatHandlerProps, ChatHandlerReturn} from './types';
import type {LLMClient, Message} from '../../types/core';
import {useUserMessageQueue} from '../useUserMessageQueue';
import {
        resetSessionCwd,
        setProjectRoot,
        setSessionCwd,
} from '@/services/session-cwd';

// Test component that uses the hook and exposes results
function TestHookComponent(props: UseChatHandlerProps & {onResult?: (result: ChatHandlerReturn) => void}) {
	const {onResult, ...hookProps} = props;
	const result = useChatHandler(hookProps);

	React.useEffect(() => {
		onResult?.(result);
	}, [result, onResult]);

	return <></>;
}

// Helper to create mock props
const createMockProps = (overrides?: Partial<UseChatHandlerProps>): UseChatHandlerProps => ({
	client: null,
	toolManager: null,
	messages: [],
	setMessages: () => {},
	currentProvider: 'test-provider',
	currentModel: 'test-model',
	setIsCancelling: () => {},
	addToChatQueue: () => {},
	abortController: null,
	setAbortController: () => {},
	...overrides,
});

const createMockClient = (): LLMClient => ({
	getCurrentModel: () => 'test-model',
	setModel: () => {},
	getContextSize: () => 0,
	getAvailableModels: async () => [],
	getProviderConfig: () => ({config: {}}),
	chat: async (_messages, _tools, callbacks) => {
		callbacks.onFinish?.();
		return {
			choices: [
				{
					message: {
						role: 'assistant',
						content: 'ok',
					},
				},
			],
		};
	},
	clearContext: async () => {},
	getTimeout: () => undefined,
});

const createMockToolManager = () => ({
	getAvailableToolNames: () => ['read_file'],
	getOfferedToolNames: () => ['read_file'],
	getToolNames: () => ['read_file'],
	getFilteredTools: () => ({}),
	getFilteredToolsForProvider: () => ({}),
}) as NonNullable<UseChatHandlerProps['toolManager']>;

const waitForCondition = async (
	condition: () => boolean,
	timeoutMs = 1000,
) => {
	const startedAt = Date.now();

	while (Date.now() - startedAt < timeoutMs) {
		if (condition()) {
			return;
		}

		await new Promise(resolve => setTimeout(resolve, 25));
	}

	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
};

test('useChatHandler - returns correct interface', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const props = createMockProps();

	render(
		<TestHookComponent
			{...props}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	// Verify the hook returned the expected interface
	t.truthy(hookResult);
	t.true('handleChatMessage' in hookResult!);
	t.true('processAssistantResponse' in hookResult!);
	t.true('isGenerating' in hookResult!);
	t.true('streamingContent' in hookResult!);
	t.true('streamingReasoning' in hookResult!);
	t.true('tokenCount' in hookResult!);
});

test('useChatHandler - returns correct function types', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const props = createMockProps();

	render(
		<TestHookComponent
			{...props}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	t.truthy(hookResult);
	t.is(typeof hookResult!.handleChatMessage, 'function');
	t.is(typeof hookResult!.processAssistantResponse, 'function');
	t.is(typeof hookResult!.isGenerating, 'boolean');
	t.is(typeof hookResult!.streamingContent, 'string');
	t.is(typeof hookResult!.streamingReasoning, 'string');
	t.is(typeof hookResult!.tokenCount, 'number');
});

test('useChatHandler - initial streaming state is correct', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const props = createMockProps();

	render(
		<TestHookComponent
			{...props}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	t.truthy(hookResult);
	t.is(hookResult!.isGenerating, false);
	t.is(hookResult!.streamingContent, '');
	t.is(hookResult!.streamingReasoning, '');
	t.is(hookResult!.tokenCount, 0);
});

test('useChatHandler - handles empty messages array', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const props = createMockProps({
		messages: [],
	});

	t.notThrows(() => {
		render(
			<TestHookComponent
				{...props}
				onResult={result => {
					hookResult = result;
				}}
			/>,
		);
	});

	t.truthy(hookResult);
});

test('useChatHandler - handles messages with content', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const messages: Message[] = [
		{role: 'user', content: 'test message'},
		{role: 'assistant', content: 'test response'},
	];

	const props = createMockProps({
		messages,
	});

	t.notThrows(() => {
		render(
			<TestHookComponent
				{...props}
				onResult={result => {
					hookResult = result;
				}}
			/>,
		);
	});

	t.truthy(hookResult);
});

test('useChatHandler - handles different development modes', t => {
	const modes: Array<'normal' | 'auto-accept' | 'yolo' | 'plan' | 'architect'> = ['normal', 'auto-accept', 'yolo', 'plan', 'architect'];

	for (const mode of modes) {
		let hookResult: ChatHandlerReturn | null = null;

		const props = createMockProps({
			developmentMode: mode,
		});

		t.notThrows(() => {
			render(
				<TestHookComponent
					{...props}
					onResult={result => {
						hookResult = result;
					}}
				/>,
			);
		}, `Should handle ${mode} mode`);

		t.truthy(hookResult);
	}
});

test('useChatHandler - handles non-interactive mode', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const props = createMockProps({
		nonInteractiveMode: true,
	});

	t.notThrows(() => {
		render(
			<TestHookComponent
				{...props}
				onResult={result => {
					hookResult = result;
				}}
			/>,
		);
	});

	t.truthy(hookResult);
});

test('useChatHandler - accepts abort controller', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const controller = new AbortController();
	const props = createMockProps({
		abortController: controller,
	});

	t.notThrows(() => {
		render(
			<TestHookComponent
				{...props}
				onResult={result => {
					hookResult = result;
				}}
			/>,
		);
	});

	t.truthy(hookResult);
});

test('useChatHandler - handles null client gracefully', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const props = createMockProps({
		client: null,
		toolManager: null,
	});

	t.notThrows(() => {
		render(
			<TestHookComponent
				{...props}
				onResult={result => {
					hookResult = result;
				}}
			/>,
		);
	});

	t.truthy(hookResult);
});

test('useChatHandler - signals completion when chat dependencies are unavailable', async t => {
	let hookResult: ChatHandlerReturn | null = null;
	let completionCalls = 0;

	const rendered = render(
		<TestHookComponent
			{...createMockProps({
				onConversationComplete: () => {
					completionCalls++;
				},
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('queued after unavailable setup');

	t.is(completionCalls, 1);
	rendered.unmount();
});

test('useChatHandler - setMessages callback works', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const messages: Message[] = [];
	const setMessages = (newMessages: Message[]) => {
		messages.length = 0;
		messages.push(...newMessages);
	};

	const props = createMockProps({
		messages,
		setMessages,
	});

	render(
		<TestHookComponent
			{...props}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	t.truthy(hookResult);

	// Test that setMessages works
	const newMessages: Message[] = [{role: 'user', content: 'test'}];
	props.setMessages(newMessages);

	t.is(messages.length, 1);
	t.is(messages[0].content, 'test');
});

test('useChatHandler - callbacks are provided', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const props = createMockProps({
		onConversationComplete: () => {},
	});

	render(
		<TestHookComponent
			{...props}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	t.truthy(hookResult);
	// The hook should successfully initialize with callbacks
	t.is(typeof props.onConversationComplete, 'function');
});

test('useChatHandler - drains queued message when setup fails before conversation loop', async t => {
	type QueueDrainHarnessResult = {
		chatHandler: ChatHandlerReturn;
		messageQueue: ReturnType<typeof useUserMessageQueue>;
		drainedMessages: string[];
	};

	let hookResult: QueueDrainHarnessResult | null = null;
	const throwingToolManager = {
		...createMockToolManager(),
		getToolNames: () => {
			throw new Error('command prompt failed');
		},
	} as NonNullable<UseChatHandlerProps['toolManager']>;
	const customCommandLoader = {
		findRelevantCommands: () => [],
	} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>;

	function QueueDrainHarness({
		onResult,
	}: {
		onResult: (result: QueueDrainHarnessResult) => void;
	}) {
		const messageQueue = useUserMessageQueue();
		const drainedMessagesRef = React.useRef<string[]>([]);
		const chatHandler = useChatHandler(
			createMockProps({
				client: createMockClient(),
				toolManager: throwingToolManager,
				customCommandLoader,
				onConversationComplete: () => {
					void messageQueue.drainNextMessage(message => {
						drainedMessagesRef.current.push(message.message);
						return true;
					});
				},
			}),
		);

		React.useEffect(() => {
			onResult({
				chatHandler,
				messageQueue,
				drainedMessages: drainedMessagesRef.current,
			});
		}, [chatHandler, messageQueue, onResult]);

		return <></>;
	}

	const rendered = render(
		<QueueDrainHarness
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);

	hookResult!.messageQueue.enqueueMessage({
		message: 'queued after failure',
		displayValue: 'Queued after failure',
	});

	await waitForCondition(() => hookResult!.messageQueue.queuedMessages.length === 1);

	await hookResult!.chatHandler.handleChatMessage('current turn');

	await waitForCondition(
		() => hookResult!.drainedMessages[0] === 'queued after failure',
	);
	await waitForCondition(() => hookResult!.messageQueue.queuedMessages.length === 0);

	t.deepEqual(hookResult!.drainedMessages, ['queued after failure']);
	t.is(hookResult!.messageQueue.queuedMessages.length, 0);
	rendered.unmount();
});

test('useChatHandler - does not offer review when plan mode wrote no artifact', async t => {
	let planComplete = 0;
	let hookResult: ChatHandlerReturn | null = null;
	const customCommandLoader = {
		findRelevantCommands: () => [],
	} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>;

	render(
		<TestHookComponent
			{...createMockProps({
				client: createMockClient(),
				toolManager: createMockToolManager(),
				customCommandLoader,
				developmentMode: 'plan',
				onPlanTurnComplete: () => {
					planComplete++;
				},
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('make a plan');
	t.is(planComplete, 0);
});

test('useChatHandler - offers review after write_plan succeeds', async t => {
	let planComplete = 0;
	let hookResult: ChatHandlerReturn | null = null;
	let callCount = 0;
	const client: LLMClient = {
		...createMockClient(),
		getProviderConfig: () => ({config: {}}),
		chat: async (_messages, _tools, callbacks) => {
			callbacks.onFinish?.();
			callCount++;
			return {
				choices: [
					{
						message:
							callCount === 1
								? {
									role: 'assistant' as const,
									content: '',
									tool_calls: [
										{
											id: 'write-plan',
											function: {
												name: 'write_plan',
												arguments: {content: '# Plan'},
											},
										},
									],
								}
								: {role: 'assistant' as const, content: 'Plan ready'},
					},
				],
			};
		},
	};
	const toolManager = {
		...createMockToolManager(),
		getAvailableToolNames: () => ['write_plan'],
		getOfferedToolNames: () => ['write_plan'],
		getToolNames: () => ['write_plan'],
		hasTool: (name: string) => name === 'write_plan',
		getToolEntry: () => ({
			name: 'write_plan',
			approval: false,
			readOnly: false,
		}),
		isReadOnly: () => false,
		getToolFormatter: () => undefined,
	} as unknown as NonNullable<UseChatHandlerProps['toolManager']>;
	const customCommandLoader = {
		findRelevantCommands: () => [],
	} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>;
	setToolRegistryGetter(() => ({write_plan: async () => 'Plan saved'}));

	try {
		render(
			<TestHookComponent
				{...createMockProps({
					client,
					toolManager,
					customCommandLoader,
					developmentMode: 'plan',
					ensureCurrentSessionId: () =>
						'11111111-1111-4111-8111-111111111111',
					onPlanTurnComplete: () => {
						planComplete++;
					},
				})}
				onResult={result => {
					hookResult = result;
				}}
			/>,
		);

		await waitForCondition(() => hookResult !== null);
		await hookResult!.handleChatMessage('make a plan');
		t.is(planComplete, 1);
	} finally {
		setToolRegistryGetter(() => ({}));
	}
});

test('useChatHandler - offers review after Architect mutation succeeds', async t => {
        let architectCheckpointName: string | undefined;
        let hookResult: ChatHandlerReturn | null = null;
        let callCount = 0;

        const tempProjectRoot = mkdtempSync(
                join(tmpdir(), 'nanocoder-architect-test-'),
        );

        setProjectRoot(tempProjectRoot);
        setSessionCwd(tempProjectRoot);

        const client: LLMClient = {
                ...createMockClient(),
                getProviderConfig: () => ({config: {}}),
                chat: async (_messages, _tools, callbacks) => {
                        callbacks.onFinish?.();
                        callCount++;

                        return {
                                choices: [
                                        {
                                                message:
                                                        callCount === 1
                                                                ? {
                                                                        role: 'assistant' as const,
                                                                        content: '',
                                                                        tool_calls: [
                                                                                {
                                                                                        id: 'write-file',
                                                                                        function: {
                                                                                                name: 'write_file',
                                                                                                arguments: {
                                                                                                        path: 'test.txt',
                                                                                                        content:
                                                                                                                'Architect change',
                                                                                                },
                                                                                        },
                                                                                },
                                                                        ],
                                                                }
                                                                : {
                                                                        role: 'assistant' as const,
                                                                        content:
                                                                                'Changes ready for review',
                                                                },
                                        },
                                ],
                        };
                },
        };

        const toolManager = {
                ...createMockToolManager(),
                getAvailableToolNames: () => ['write_file'],
                getOfferedToolNames: () => ['write_file'],
                getToolNames: () => ['write_file'],
                hasTool: (name: string) => name === 'write_file',
                getToolEntry: () => ({
                        name: 'write_file',
                        approval: false,
                        readOnly: false,
                }),
                isReadOnly: () => false,
                getToolFormatter: () => undefined,
        } as unknown as NonNullable<UseChatHandlerProps['toolManager']>;

        const customCommandLoader = {
                findRelevantCommands: () => [],
        } as unknown as NonNullable<
                UseChatHandlerProps['customCommandLoader']
        >;

        setToolRegistryGetter(() => ({
                write_file: async (args: {path: string; content: string}) => {
                        await import('node:fs/promises').then(({writeFile}) =>
                                writeFile(
                                        join(tempProjectRoot, args.path),
                                        args.content,
                                        'utf-8',
                                ),
                        );
                        return 'File written';
                },
        }));

        try {
                render(
                        <TestHookComponent
                                {...createMockProps({
                                        client,
                                        toolManager,
                                        customCommandLoader,
                                        developmentMode: 'architect',
                                        ensureCurrentSessionId: () =>
                                                '11111111-1111-4111-8111-111111111111',
                                        onArchitectTurnComplete: checkpointName => {
                                                architectCheckpointName =
                                                        checkpointName;
                                        },
                                })}
                                onResult={result => {
                                        hookResult = result;
                                }}
                        />,
                );

                await waitForCondition(() => hookResult !== null);
                await hookResult!.handleChatMessage(
                        'make the requested change',
                );

                t.truthy(architectCheckpointName);
                t.true(architectCheckpointName!.length > 0);
        } finally {
                setToolRegistryGetter(() => ({}));
                resetSessionCwd();
                rmSync(tempProjectRoot, {recursive: true, force: true});
        }
});

test('useChatHandler - persists a prose plan when write_plan was omitted', async t => {
	let planComplete = 0;
	let persistedContent = '';
	let persistedSessionId: string | undefined;
	let hookResult: ChatHandlerReturn | null = null;
	const client: LLMClient = {
		...createMockClient(),
		getProviderConfig: () => ({config: {}}),
		chat: async (_messages, _tools, callbacks) => {
			callbacks.onFinish?.();
			return {
				choices: [
					{
						message: {
							role: 'assistant' as const,
							content: '# Plan\n\n1. Build it.',
						},
					},
				],
			};
		},
	};
	const toolManager = {
		...createMockToolManager(),
		getAvailableToolNames: () => ['write_plan'],
		getOfferedToolNames: () => ['write_plan'],
		getToolNames: () => ['write_plan'],
		hasTool: (name: string) => name === 'write_plan',
		getToolEntry: () => ({
			name: 'write_plan',
			approval: false,
			readOnly: false,
		}),
		isReadOnly: () => false,
		getToolFormatter: () => undefined,
	} as unknown as NonNullable<UseChatHandlerProps['toolManager']>;
	const customCommandLoader = {
		findRelevantCommands: () => [],
	} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>;
	setToolRegistryGetter(() => ({
		write_plan: async (args, options) => {
			persistedContent = args.content;
			persistedSessionId = options?.sessionId;
			return 'Plan saved';
		},
	}));

	try {
		render(
			<TestHookComponent
				{...createMockProps({
					client,
					toolManager,
					customCommandLoader,
					developmentMode: 'plan',
					ensureCurrentSessionId: () =>
						'11111111-1111-4111-8111-111111111111',
					onPlanTurnComplete: () => {
						planComplete++;
					},
				})}
				onResult={result => {
					hookResult = result;
				}}
			/>,
		);

		await waitForCondition(() => hookResult !== null);
		await hookResult!.handleChatMessage('make a plan');
		t.is(persistedContent, '# Plan\n\n1. Build it.');
		t.is(persistedSessionId, '11111111-1111-4111-8111-111111111111');
		t.is(planComplete, 1);
	} finally {
		setToolRegistryGetter(() => ({}));
	}
});

test('useChatHandler - allocates a session before starting a turn', async t => {
	let ensureCalls = 0;
	let hookResult: ChatHandlerReturn | null = null;
	const customCommandLoader = {
		findRelevantCommands: () => [],
	} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>;

	render(
		<TestHookComponent
			{...createMockProps({
				client: createMockClient(),
				toolManager: createMockToolManager(),
				customCommandLoader,
				ensureCurrentSessionId: () => {
					ensureCalls++;
					return '11111111-1111-4111-8111-111111111111';
				},
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('start a session');
	t.is(ensureCalls, 1);
});

// Regression (reviewer feedback on #1172): a caller (the MCP prompt handler)
// can supply prior-turn messages to splice into history ahead of the new user
// message, preserving their roles instead of flattening a multi-message
// prompt into one user turn.
test('useChatHandler - handleChatMessage splices historyMessages ahead of the new user message', async t => {
	let hookResult: ChatHandlerReturn | null = null;
	// The conversation loop calls setMessages again once the (mocked) assistant
	// reply comes back, so only the FIRST call reflects what this fix actually
	// changed: how the new user message and its preceding history get merged
	// into the existing conversation before the round-trip starts.
	let firstMessages: Message[] | null = null;
	const customCommandLoader = {
		findRelevantCommands: () => [],
	} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>;

	render(
		<TestHookComponent
			{...createMockProps({
				client: createMockClient(),
				toolManager: createMockToolManager(),
				customCommandLoader,
				setMessages: msgs => {
					firstMessages ??= msgs;
				},
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage(
		'real question',
		undefined,
		undefined,
		[
			{role: 'user', content: 'example input'},
			{role: 'assistant', content: 'example output'},
		],
	);

	t.deepEqual(
		firstMessages?.map(m => ({
			role: m.role,
			content: stripTurnContext(m.content),
		})),
		[
			{role: 'user', content: 'example input'},
			{role: 'assistant', content: 'example output'},
			{role: 'user', content: 'real question'},
		],
	);
});

test('useChatHandler - replaces the old turn and sends the retry notice to the model', async t => {
	const earlier: Message[] = [
		{role: 'user', content: 'Earlier request'},
		{role: 'assistant', content: 'Earlier response'},
	];
	const messages: Message[] = [
		...earlier,
		{role: 'user', content: 'Check the build'},
		{
			role: 'assistant',
			content: '',
			tool_calls: [
				{id: 'old', function: {name: 'read_file', arguments: {path: 'build.log'}}},
			],
		},
		{role: 'tool', name: 'read_file', tool_call_id: 'old', content: 'Old result'},
		{role: 'assistant', content: 'Old response'},
	];
	const client = createMockClient();
	const chat = client.chat;
	let providerMessages: Message[] = [];
	client.chat = async (request, ...args) => {
		providerMessages = request.filter(message => message.role !== 'system');
		return chat(request, ...args);
	};
	let hookResult: ChatHandlerReturn | null = null;
	let savedMessages: Message[] = [];
	const app = render(
		<TestHookComponent
			{...createMockProps({
				client,
				toolManager: createMockToolManager(),
				messages,
				setMessages: updated => {
					savedMessages = updated;
				},
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);
	try {
		await waitForCondition(() => hookResult !== null);
		await hookResult!.handleChatMessage(
			'Check the build',
			undefined,
			undefined,
			undefined,
			2,
		);
		const expectedPrompt = appendTurnContext('Check the build', [
			'[Retry: Any file edits from the previous attempt are still on disk. Reread files before editing and check which changes have already been applied.]',
		]);
		const retried: Message[] = [
			...earlier,
			{role: 'user', content: stripTurnContext(expectedPrompt)},
		];
		t.true(
			String(providerMessages.at(-1)?.content).includes(
				'[Retry: Any file edits from the previous attempt',
			),
		);
		// User messages carry a rewind id; it is local metadata, not part of
		// what the retry replacement is asserting.
		t.deepEqual(
			providerMessages.map(({role, content}) => ({
				role,
				content: stripTurnContext(content),
			})),
			retried,
		);
		t.is(stripTurnContext(providerMessages.at(-1)?.content ?? ''), 'Check the build');
		t.deepEqual(
			savedMessages.map(({role, content}) => ({
				role,
				content: stripTurnContext(content),
			})),
			[...retried, {role: 'assistant', content: 'ok'}],
		);
	} finally {
		app.unmount();
	}
});

test('useChatHandler - a retry submitted right after a model switch uses the new client and model', async t => {
	const requests: string[] = [];
	const clientFor = (name: string): LLMClient => {
		const client = createMockClient();
		const chat = client.chat;
		client.chat = async (...args) => {
			requests.push(name);
			return chat(...args);
		};
		return client;
	};
	const queued: any[] = [];
	const messages: Message[] = [{role: 'user', content: 'Hi'}];
	let handle: ChatHandlerReturn['handleChatMessage'] | null = null;
	let switchModel = () => {};
	const newClient = clientFor('new');
	const oldClient = clientFor('old');
	const Harness = () => {
		const [switched, setSwitched] = React.useState(false);
		const result = useChatHandler(
			createMockProps({
				client: switched ? newClient : oldClient,
				currentModel: switched ? 'new-model' : 'old-model',
				toolManager: createMockToolManager(),
				messages,
				addToChatQueue: component => queued.push(component),
			}),
		);
		handle ??= result.handleChatMessage;
		switchModel = () => setSwitched(true);
		return <></>;
	};
	const app = render(<Harness />);
	try {
		await waitForCondition(() => handle !== null);
		// As /retry does: switch, then submit with the handler it already held.
		switchModel();
		await handle!('Hi', undefined, undefined, undefined, 0);
		t.deepEqual(requests, ['new']);
		t.true(queued.some(component => component.props?.model === 'new-model'));
		t.false(queued.some(component => component.props?.model === 'old-model'));
	} finally {
		app.unmount();
	}
});

// The signal must be scoped to plan mode — a normal-mode turn completing must
// NOT surface the plan review bar (this is the fix for the mode-inference race).
test('useChatHandler - does NOT fire onPlanTurnComplete for a normal-mode turn', async t => {
	let planComplete = 0;
	let hookResult: ChatHandlerReturn | null = null;
	const customCommandLoader = {
		findRelevantCommands: () => [],
	} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>;

	render(
		<TestHookComponent
			{...createMockProps({
				client: createMockClient(),
				toolManager: createMockToolManager(),
				customCommandLoader,
				developmentMode: 'normal',
				onPlanTurnComplete: () => {
					planComplete++;
				},
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('do a thing');
	t.is(planComplete, 0);
});

test('useChatHandler - streaming state types are correct', t => {
	let hookResult: ChatHandlerReturn | null = null;

	const props = createMockProps();

	render(
		<TestHookComponent
			{...props}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	t.truthy(hookResult);

	// Validate streaming state structure
	const streamingState = {
		isGenerating: hookResult!.isGenerating,
		streamingContent: hookResult!.streamingContent,
		streamingReasoning: hookResult!.streamingReasoning,
		tokenCount: hookResult!.tokenCount,
	};

	t.is(typeof streamingState.isGenerating, 'boolean');
	t.is(typeof streamingState.streamingContent, 'string');
	t.is(typeof streamingState.streamingReasoning, 'string');
	t.is(typeof streamingState.tokenCount, 'number');
});

test('getBaseSystemPrompt - headless mode ignores cached prompt', t => {
	// Headless is the daemon's mode for triggered runs - it must rebuild the
	// system prompt each call so `Current Date:` reflects the trigger time
	// rather than whatever the interactive TUI cached at boot.
	const toolManager = {
		getAvailableToolNames: (_tune: unknown, mode: string) => [`tool-for-${mode}`],
		getOfferedToolNames: () => ['tool-for-any-mode'],
	} as NonNullable<UseChatHandlerProps['toolManager']>;

	const result = getBaseSystemPrompt(
		'headless',
		'cached-prompt',
		toolManager,
		undefined,
		false,
	);

	t.not(result, 'cached-prompt');
	t.true(result.includes('Current Date:'));
});

test('getBaseSystemPrompt - an MCP-only session gets the external content guidance', t => {
	// Without the manager the prompt builder cannot see that any tool reaches
	// outside the machine, and an MCP-only session would get no guidance at all.
	const toolManager = {
		getAvailableToolNames: () => ['list_issues'],
		getOfferedToolNames: () => ['list_issues'],
		getMCPToolInfo: (name: string) => ({isMCPTool: name === 'list_issues'}),
	} as unknown as NonNullable<UseChatHandlerProps['toolManager']>;

	const result = getBaseSystemPrompt(
		'normal',
		null,
		toolManager,
		undefined,
		false,
	);

	t.true(result.includes('EXTERNAL CONTENT'));
});

test('getBaseSystemPrompt - normal mode reuses cached prompt', t => {
	const toolManager = {
		getAvailableToolNames: (_tune: unknown, mode: string) => [`tool-for-${mode}`],
		getOfferedToolNames: () => ['tool-for-any-mode'],
	} as NonNullable<UseChatHandlerProps['toolManager']>;

	const result = getBaseSystemPrompt(
		'normal',
		'cached-prompt',
		toolManager,
		undefined,
		false,
	);

	t.is(result, 'cached-prompt');
});

test.serial(
	'useChatHandler - toggling professional tone rebuilds the cached prompt',
	async t => {
		// The settings panel writes preferences straight to disk. Without the
		// subscription the memoized base prompt would keep the old TONE state
		// until the next mode or model switch.
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-tone-hook-'));
		const previousDir = process.env.NANOCODER_CONFIG_DIR;
		process.env.NANOCODER_CONFIG_DIR = dir;
		resetPreferencesCache();
		updateProfessionalTone(false);

		try {
			render(
				<TestHookComponent
					{...createMockProps({toolManager: createMockToolManager()})}
				/>,
			);

			t.false(getLastBuiltPrompt().includes('## TONE'));

			updateProfessionalTone(true);
			await waitForCondition(() => getLastBuiltPrompt().includes('## TONE'));

			t.true(getLastBuiltPrompt().includes('## TONE'));
		} finally {
			if (previousDir === undefined) {
				delete process.env.NANOCODER_CONFIG_DIR;
			} else {
				process.env.NANOCODER_CONFIG_DIR = previousDir;
			}
			resetPreferencesCache();
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test('useChatHandler - injects project context from memory finder', async t => {
	let hookResult: ChatHandlerReturn | null = null;
	let sentMessages: Message[] = [];
	const queuedComponents: React.ReactNode[] = [];
	const client: LLMClient = {
		...createMockClient(),
		getProviderConfig: () => ({config: {}}),
		chat: async (messages, _tools, callbacks) => {
			sentMessages = messages;
			callbacks.onFinish?.();
			return {
				choices: [
					{
						message: {
							role: 'assistant',
							content: 'ok',
						},
					},
				],
			};
		},
	};

	const props = createMockProps({
		client,
		toolManager: createMockToolManager(),
		addToChatQueue: component => {
			queuedComponents.push(component);
		},
		memoryFinder: {
			findRelevantMemories: async (query, limit) => {
				t.is(query, 'refactor auth');
				t.is(limit, 8);
				return [
					{
						id: 'memory-1',
						content: 'Auth uses Clerk and avoids middleware.',
						category: 'architecture',
						timestamp: '2026-07-17T00:00:00.000Z',
					},
				];
			},
		},
	});

	const rendered = render(
		<TestHookComponent
			{...props}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('refactor auth');

	// The recalled block rides in the user turn, not the system prompt (#1574).
	t.false(sentMessages[0].content.includes('## Project Context'));
	const userMessage = String(sentMessages.at(-1)?.content ?? '');
	t.true(userMessage.startsWith('refactor auth'));
	t.true(userMessage.includes('## Project Context'));
	t.true(userMessage.includes('- Auth uses Clerk and avoids middleware.'));
	t.true(
		queuedComponents.some(
			component =>
				React.isValidElement(component) &&
				component.props.message === 'Recalling 1 project memory...',
		),
	);
	rendered.unmount();
});

// The memo at useChatHandler.tsx:155 has always claimed to keep the system
// message "stable across turns" to preserve the KV cache, but the per-turn
// skills and memory appends defeated it: the system block differed on every
// user message, so a local backend re-prefilled the whole context each turn.
// This is the assertion that the claim now holds (#1574).
test('useChatHandler - sends a byte-identical system prompt across turns', async t => {
	let hookResult: ChatHandlerReturn | null = null;
	const sentSystemPrompts: string[] = [];
	const sentUserMessages: string[] = [];
	const client: LLMClient = {
		...createMockClient(),
		getProviderConfig: () => ({config: {}}),
		chat: async (messages, _tools, callbacks) => {
			sentSystemPrompts.push(String(messages[0]?.content ?? ''));
			sentUserMessages.push(String(messages.at(-1)?.content ?? ''));
			callbacks.onFinish?.();
			return {
				choices: [
					{
						message: {
							role: 'assistant',
							content: 'ok',
						},
					},
				],
			};
		},
	};

	const props = createMockProps({
		client,
		toolManager: createMockToolManager(),
		memoryFinder: {
			findRelevantMemories: async query => {
				if (query === 'refactor auth') {
					return [
						{
							id: 'memory-1',
							content: 'Auth uses Clerk and avoids middleware.',
							category: 'architecture',
							timestamp: '2026-07-17T00:00:00.000Z',
						},
					];
				}
				return [];
			},
		},
	});

	const rendered = render(
		<TestHookComponent
			{...props}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('refactor auth');
	await hookResult!.handleChatMessage('unrelated question about docs');

	// Two turns, one recalling a memory and one recalling nothing: the system
	// block must not differ by a single byte between them.
	t.is(sentSystemPrompts.length, 2);
	t.is(sentSystemPrompts[0], sentSystemPrompts[1]);
	t.false(sentSystemPrompts[0]?.includes('## Project Context'));

	// The context went to the turn that recalled it, and only that turn.
	t.true(sentUserMessages[0]?.includes('## Project Context'));
	t.false(sentUserMessages[1]?.includes('## Project Context'));
	rendered.unmount();
});

// Escape aborts whichever controller app state holds, i.e. the last one handed
// to setAbortController. The prop the hook receives stays null here, as it
// does in the real app until the submit's setAbortController re-renders.
const createCancellableProps = () => {
	const controllers: AbortController[] = [];
	const pressEscape = () => {
		controllers[controllers.length - 1]?.abort();
	};
	return {
		controllers,
		pressEscape,
		setAbortController: (controller: AbortController | null) => {
			if (controller) controllers.push(controller);
		},
	};
};

test('useChatHandler - Escape during a plan turn stops the plan review', async t => {
	let planComplete = 0;
	let hookResult: ChatHandlerReturn | null = null;
	const cancel = createCancellableProps();
	const client: LLMClient = {
		...createMockClient(),
		getProviderConfig: () => ({config: {}}),
		chat: async (_messages, _tools, callbacks) => {
			// The user presses Escape while the reply streams; the provider
			// still returns what it had.
			cancel.pressEscape();
			callbacks.onFinish?.();
			return {
				choices: [
					{message: {role: 'assistant' as const, content: '# Plan\n\n1. Build it.'}},
				],
			};
		},
	};
	let planWrites = 0;
	setToolRegistryGetter(() => ({
		write_plan: async () => {
			planWrites++;
			return 'Plan saved';
		},
	}));

	try {
		render(
			<TestHookComponent
				{...createMockProps({
					client,
					toolManager: {
						...createMockToolManager(),
						getAvailableToolNames: () => ['write_plan'],
						getOfferedToolNames: () => ['write_plan'],
					} as NonNullable<UseChatHandlerProps['toolManager']>,
					developmentMode: 'plan',
					setAbortController: cancel.setAbortController,
					onPlanTurnComplete: () => {
						planComplete++;
					},
				})}
				onResult={result => {
					hookResult = result;
				}}
			/>,
		);

		await waitForCondition(() => hookResult !== null);
		await hookResult!.handleChatMessage('make a plan');

		t.is(cancel.controllers.length, 1, 'one controller per turn');
		t.is(planWrites, 0, 'a cancelled turn must not persist a fallback plan');
		t.is(planComplete, 0, 'a cancelled turn must not offer plan review');
	} finally {
		setToolRegistryGetter(() => ({}));
	}
});

test('useChatHandler - Escape during memory recall stops the model call', async t => {
	let hookResult: ChatHandlerReturn | null = null;
	let chatSignal: AbortSignal | undefined;
	const cancel = createCancellableProps();
	const client: LLMClient = {
		...createMockClient(),
		getProviderConfig: () => ({config: {}}),
		chat: async (_messages, _tools, callbacks, signal) => {
			chatSignal = signal;
			callbacks.onFinish?.();
			return {
				choices: [{message: {role: 'assistant' as const, content: 'ok'}}],
			};
		},
	};

	const rendered = render(
		<TestHookComponent
			{...createMockProps({
				client,
				toolManager: createMockToolManager(),
				setAbortController: cancel.setAbortController,
				memoryFinder: {
					findRelevantMemories: async () => {
						cancel.pressEscape();
						return [];
					},
				},
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('refactor auth');

	t.is(cancel.controllers.length, 1, 'one controller per turn');
	t.true(chatSignal?.aborted, 'the model call must see the cancel');
	rendered.unmount();
});

// Skills are matched against the current request, so they travel in the turn's
// user message rather than the system prompt (#1574). The builder is covered in
// isolation by command-integration.spec.ts; what that cannot show is that the
// section survives into the array handed to the client. It matters here because
// the call site swallows failures by design (it falls back to '' so a broken
// skills loader cannot break the turn), so a regression would produce no crash
// and no red test — the model would just silently stop receiving skills.
test('useChatHandler - sends per-turn skills to the model in the user message', async t => {
	let hookResult: ChatHandlerReturn | null = null;
	let sentMessages: Message[] = [];
	const matchedAgainst: string[] = [];
	const client: LLMClient = {
		...createMockClient(),
		getProviderConfig: () => ({config: {}}),
		chat: async (messages, _tools, callbacks) => {
			sentMessages = messages;
			callbacks.onFinish?.();
			return {choices: [{message: {role: 'assistant', content: 'ok'}}]};
		},
	};

	const customCommandLoader = {
		findRelevantCommands: (request: string) => {
			matchedAgainst.push(request);
			return [
				{
					name: 'changelog',
					fullName: 'changelog',
					path: '/test/changelog.md',
					metadata: {description: 'Write a changelog entry'},
					content: 'Summarise the change in one self-contained bullet.',
				},
			];
		},
	} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>;

	const rendered = render(
		<TestHookComponent
			{...createMockProps({
				client,
				toolManager: createMockToolManager(),
				customCommandLoader,
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('update the changelog');

	// Skills are chosen for THIS request, so the user's text is the query.
	t.deepEqual(matchedAgainst, ['update the changelog']);

	const userMessage = String(sentMessages.at(-1)?.content ?? '');
	t.true(userMessage.startsWith('update the changelog'));
	t.true(userMessage.includes('## Available Skills'));
	t.true(
		userMessage.includes('Summarise the change in one self-contained bullet.'),
	);
	// The other half of the move: it must no longer be in the system block.
	t.false(
		String(sentMessages[0]?.content ?? '').includes('## Available Skills'),
	);
	rendered.unmount();
});

test('useChatHandler - a turn with no skills and no memories is sent verbatim', async t => {
	let hookResult: ChatHandlerReturn | null = null;
	let sentMessages: Message[] = [];
	const client: LLMClient = {
		...createMockClient(),
		getProviderConfig: () => ({config: {}}),
		chat: async (messages, _tools, callbacks) => {
			sentMessages = messages;
			callbacks.onFinish?.();
			return {choices: [{message: {role: 'assistant', content: 'ok'}}]};
		},
	};

	const rendered = render(
		<TestHookComponent
			{...createMockProps({
				client,
				toolManager: createMockToolManager(),
				customCommandLoader: {
					findRelevantCommands: () => [],
				} as unknown as NonNullable<UseChatHandlerProps['customCommandLoader']>,
				memoryFinder: {findRelevantMemories: async () => []},
			})}
			onResult={result => {
				hookResult = result;
			}}
		/>,
	);

	await waitForCondition(() => hookResult !== null);
	await hookResult!.handleChatMessage('just a question');

	// Byte-identical, not merely "contains": an empty wrapper would still be a
	// new prefix for every backend that caches on exact bytes.
	t.is(
		stripTurnContext(String(sentMessages.at(-1)?.content ?? '')),
		'just a question',
	);
	rendered.unmount();
});
