import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import test from "ava";
import { dropOrphanedToolResults } from "@/ai-sdk-client/converters/message-converter";
import { getAppConfig, reloadAppConfig } from "@/config/index";
import {
	resetAgentsMdIgnoreCache,
	resetAgentsMdTracker,
} from "@/conversation/agents-md";
import {
	resetSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from "@/services/session-cwd";
import { TOOL_APPROVAL_REQUIRED_KIND } from "@/constants";
import { setToolManagerGetter, setToolRegistryGetter } from "@/message-handler";
import {
	resetSessionContextLimit,
	setSessionContextLimit,
} from "@/models/models-dev-client.js";
import {
	resetAutoCompactSession,
	setAutoCompactStrategy,
	setAutoCompactThreshold,
} from "@/conversation/compaction/auto-compact.js";
import type { ToolManager } from "@/tools/tool-manager";
import { TUNE_DEFAULTS } from "@/types/config";
import type {
	AISDKCoreTool,
	DevelopmentMode,
	LLMChatResponse,
	LLMClient,
	Message,
	ModeOverrides,
	ToolApprovalPolicy,
	ToolCall,
	ToolEntry,
	ToolHandler,
} from "@/types/core";
import { setRestrictedScope } from "@/utils/restricted-scope";
import "@/tools/file-ops/write-file";
import {
	type PlainConversationProgress,
	runPlainConversation,
} from "./conversation.js";

// Suppress ANSI in test output so tokens streamed to stdout stay readable.
process.env.NO_COLOR = "1";

interface FakeClientOptions {
	// An Error entry makes that call reject, the way a provider failure does.
	responses: Array<Partial<LLMChatResponse> | Error>;
}

function makeFakeClient(options: FakeClientOptions): LLMClient {
	let callIndex = 0;
	return {
		getCurrentModel: () => "fake-model",
		setModel: () => undefined,
		getContextSize: () => 100_000,
		getAvailableModels: async () => ["fake-model"],
		getProviderConfig: () => ({}) as never,
		clearContext: async () => undefined,
		getTimeout: () => undefined,
		chat: async () => {
			const partial = options.responses[callIndex++];
			if (!partial) {
				throw new Error("FakeClient ran out of canned responses");
			}
			if (partial instanceof Error) {
				throw partial;
			}
			return {
				choices: partial.choices ?? [
					{ message: { role: "assistant", content: "" } },
				],
				toolsDisabled: partial.toolsDisabled,
				usage: partial.usage,
				finishReason: partial.finishReason,
			} as LLMChatResponse;
		},
	} as unknown as LLMClient;
}

interface FakeToolManagerOptions {
	knownTools?: Set<string>;
	/** What the mode offers the model; defaults to every known tool. */
	offeredTools?: Set<string>;
	needsApprovalByName?: Record<string, ToolApprovalPolicy>;
	externalSourceByName?: Record<string, "web">;
}

function makeFakeToolManager(opts: FakeToolManagerOptions = {}): ToolManager {
	const known = opts.knownTools ?? new Set<string>();
	const offered = opts.offeredTools ?? known;
	const approvals = opts.needsApprovalByName ?? {};
	return {
		getAvailableToolNames: () => Array.from(offered),
		getFilteredTools: () => {
			const filtered: Record<string, AISDKCoreTool> = {};
			for (const name of known) {
				filtered[name] = {} as AISDKCoreTool;
			}
			return filtered;
		},
		hasTool: (name: string) => known.has(name),
		getToolEntry: (name: string): ToolEntry | undefined => {
			if (!known.has(name)) return undefined;
			return {
				name,
				tool: {} as unknown as AISDKCoreTool,
				handler: (async () => "ok") as ToolHandler,
				approval: approvals[name] ?? false,
				externalSource: opts.externalSourceByName?.[name],
			};
		},
		getToolValidator: () => undefined,
	} as unknown as ToolManager;
}

const SYSTEM: Message = { role: "system", content: "sys" };
const USER: Message = { role: "user", content: "hi" };

test.beforeEach(() => {
	setToolRegistryGetter(() => ({}));
	setToolManagerGetter(() => null);
});

test("returns success when model emits content and no tool calls", async (t) => {
	const client = makeFakeClient({
		responses: [
			{
				choices: [{ message: { role: "assistant", content: "hello world" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager();

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "success");
	t.is(outcome.steps, 1);
	t.deepEqual(outcome.messages?.map(message => message.role), ["user", "assistant"]);
});

test("tune's XML tool mode asks the client not to send native tools", async (t) => {
	const seen: Array<ModeOverrides | undefined> = [];
	const client: LLMClient = {
		...makeFakeClient({ responses: [] }),
		chat: async (_messages, _tools, _callbacks, _signal, modeOverrides) => {
			seen.push(modeOverrides);
			return {
				choices: [{ message: { role: "assistant", content: "done" } }],
			};
		},
	};

	const outcome = await runPlainConversation({
		client,
		toolManager: makeFakeToolManager(),
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		tune: { ...TUNE_DEFAULTS, enabled: true, toolMode: "xml" },
	});

	t.is(outcome.kind, "success");
	t.is(seen[0]?.nativeToolsDisabled, true);
});

test("passes tune's model parameters to the client only when tune is enabled", async (t) => {
	const seen: Array<ModeOverrides | undefined> = [];
	const client: LLMClient = {
		...makeFakeClient({ responses: [] }),
		chat: async (_messages, _tools, _callbacks, _signal, modeOverrides) => {
			seen.push(modeOverrides);
			return {
				choices: [{ message: { role: "assistant", content: "done" } }],
			};
		},
	};
	const modelParameters = { temperature: 0.2, maxTokens: 512 };

	for (const enabled of [true, false]) {
		await runPlainConversation({
			client,
			toolManager: makeFakeToolManager(),
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
			tune: { ...TUNE_DEFAULTS, enabled, modelParameters },
		});
	}

	t.deepEqual(seen[0]?.modelParameters, modelParameters);
	t.is(seen[1]?.modelParameters, undefined);
});

test("nudges through empty responses up to the cap, then returns error", async (t) => {
	// Default maxEmptyTurns = 2: initial empty + 2 nudged retries = 3 calls.
	const client = makeFakeClient({
		responses: [
			{ choices: [{ message: { role: "assistant", content: "" } }] },
			{ choices: [{ message: { role: "assistant", content: "" } }] },
			{ choices: [{ message: { role: "assistant", content: "" } }] },
		],
	});
	const toolManager = makeFakeToolManager();

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "error");
	if (outcome.kind === "error") {
		t.regex(outcome.message, /produced no output after 3 attempts/i);
	}
	t.is(outcome.steps, 3);
});

test("recovers when a nudge after an empty response gets the model talking", async (t) => {
	const client = makeFakeClient({
		responses: [
			{ choices: [{ message: { role: "assistant", content: "" } }] },
			{ choices: [{ message: { role: "assistant", content: "recovered" } }] },
		],
	});
	const toolManager = makeFakeToolManager();

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	// finalText stays empty here because the fake client never streams tokens;
	// the success outcome (driven by the message content) is the behavior under test.
	t.is(outcome.kind, "success");
	// The nudged retry is a step of its own even though it made no tool call.
	t.is(outcome.steps, 2);
	t.is(outcome.toolCalls.length, 0);
});

test("executes a tool call that does not need approval and recurses to success", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "safe_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "all done" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["safe_tool"]),
		needsApprovalByName: { safe_tool: false },
	});
	let handlerCalls = 0;
	setToolRegistryGetter(() => ({
		safe_tool: (async () => {
			handlerCalls++;
			return "tool-output";
		}) as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "success");
	t.is(handlerCalls, 1);
	// One step issued the tool call, the next produced the answer.
	t.is(outcome.steps, 2);
	t.is(outcome.toolCalls.length, 1);
	t.deepEqual(outcome.messages?.map(message => message.role), [
		"user", "assistant", "tool", "assistant",
	]);
});

test("returns tool-approval-required when a tool needs approval and mode is not yolo", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "risky_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["risky_tool"]),
		needsApprovalByName: { risky_tool: true },
	});

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, TOOL_APPROVAL_REQUIRED_KIND);
	t.is(outcome.steps, 1);
	if (outcome.kind === TOOL_APPROVAL_REQUIRED_KIND) {
		t.deepEqual(outcome.toolNames, ["risky_tool"]);
		t.false(outcome.autoAcceptWouldRun);
	}
});


// Approval can depend on what's on disk (a file_op move onto an existing
// destination), so an earlier call in the same batch can change it.
test("re-checks approval before each call so an earlier call in the batch can't hide an overwrite", async (t) => {
	const existing = new Set<string>();
	const moveTo = (id: string, destination: string): ToolCall => ({
		id,
		function: { name: "move_file", arguments: { destination } },
	});
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [moveTo("call-1", "c.txt"), moveTo("call-2", "c.txt")],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "done" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["move_file"]),
		needsApprovalByName: {
			move_file: args =>
				existing.has((args as { destination: string }).destination),
		},
	});
	const moved: string[] = [];
	setToolRegistryGetter(() => ({
		move_file: (async (args: { destination: string }) => {
			moved.push(args.destination);
			existing.add(args.destination);
			return "moved";
		}) as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, TOOL_APPROVAL_REQUIRED_KIND);
	t.deepEqual(moved, ["c.txt"]);
	if (outcome.kind === TOOL_APPROVAL_REQUIRED_KIND) {
		t.deepEqual(outcome.toolNames, ["move_file"]);
	}
});
test("escalates a later call in the batch once an earlier one read outside text", async (t) => {
	const toolCalls: ToolCall[] = [
		{
			id: "call-1",
			function: { name: "fetch_url", arguments: { url: "https://a.test" } },
		},
		{
			id: "call-2",
			function: { name: "execute_bash", arguments: { command: "ls" } },
		},
	];
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: toolCalls,
						},
					},
				],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["fetch_url", "execute_bash"]),
		externalSourceByName: { fetch_url: "web" },
	});
	const ran: string[] = [];
	setToolManagerGetter(() => toolManager);
	t.teardown(() => setToolManagerGetter(() => null));
	setToolRegistryGetter(() => ({
		fetch_url: (async () => {
			ran.push("fetch_url");
			return "page";
		}) as ToolHandler,
		execute_bash: (async () => {
			ran.push("execute_bash");
			return "ran";
		}) as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: ["execute_bash"],
		abortSignal: new AbortController().signal,
	});

	t.deepEqual(ran, ["fetch_url"]);
	t.is(outcome.kind, TOOL_APPROVAL_REQUIRED_KIND);
	if (outcome.kind === TOOL_APPROVAL_REQUIRED_KIND) {
		t.deepEqual(outcome.toolNames, ["execute_bash"]);
	}
});

// Mirrors the real policies: file edits are waived in auto-accept, bash is not.
const waivedInAutoAccept: ToolApprovalPolicy = (_args, mode) =>
	mode !== "auto-accept";
const neverWaived: ToolApprovalPolicy = () => true;

async function runBlockedTurn(
	developmentMode: DevelopmentMode,
	toolNames: string[],
) {
	const toolCalls: ToolCall[] = toolNames.map((name, index) => ({
		id: `call-${index}`,
		function: { name, arguments: {} },
	}));
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: toolCalls,
						},
					},
				],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["edit_tool", "bash_tool"]),
		needsApprovalByName: {
			edit_tool: waivedInAutoAccept,
			bash_tool: neverWaived,
		},
	});

	return runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode,
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});
}

test("autoAcceptWouldRun is true when auto-accept would run every blocked call", async (t) => {
	const outcome = await runBlockedTurn("normal", ["edit_tool"]);

	t.is(outcome.kind, TOOL_APPROVAL_REQUIRED_KIND);
	if (outcome.kind === TOOL_APPROVAL_REQUIRED_KIND) {
		t.true(outcome.autoAcceptWouldRun);
	}
});

test("autoAcceptWouldRun is false when auto-accept would still ask for a call", async (t) => {
	const outcome = await runBlockedTurn("normal", ["edit_tool", "bash_tool"]);

	t.is(outcome.kind, TOOL_APPROVAL_REQUIRED_KIND);
	if (outcome.kind === TOOL_APPROVAL_REQUIRED_KIND) {
		t.deepEqual(outcome.toolNames, ["edit_tool", "bash_tool"]);
		t.false(outcome.autoAcceptWouldRun);
	}
});

test("yolo mode bypasses needsApproval and executes the tool", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "risky_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "done" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["risky_tool"]),
		needsApprovalByName: { risky_tool: true },
	});
	let handlerCalls = 0;
	setToolRegistryGetter(() => ({
		risky_tool: (async () => {
			handlerCalls++;
			return "tool-output";
		}) as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "yolo",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "success");
	t.is(handlerCalls, 1);
});

test("alwaysAllow list bypasses needsApproval", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "risky_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "done" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["risky_tool"]),
		needsApprovalByName: { risky_tool: true },
	});
	setToolRegistryGetter(() => ({
		risky_tool: (async () => "ok") as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: ["risky_tool"],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "success");
});

test.serial("permissions.deny refuses the tool even in yolo mode", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: {name: "risky_tool", arguments: {}},
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{
				choices: [{message: {role: "assistant", content: "done"}}],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["risky_tool"]),
		needsApprovalByName: {risky_tool: true},
	});
	let handlerCalls = 0;
	setToolRegistryGetter(() => ({
		risky_tool: (async () => {
			handlerCalls++;
			return "ok";
		}) as ToolHandler,
	}));

	const config = getAppConfig();
	const previous = config.permissions;
	config.permissions = {deny: ["risky_tool"]};
	try {
		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "yolo",
			nonInteractiveAlwaysAllow: ["risky_tool"],
			abortSignal: new AbortController().signal,
		});
		t.is(outcome.kind, "success");
	} finally {
		config.permissions = previous;
	}

	t.is(handlerCalls, 0);
});

test.serial("a denied call does not stop an allowed call in the same turn", async (t) => {
	const safeCall: ToolCall = {
		id: "call-safe",
		function: {name: "safe_tool", arguments: {}},
	};
	const riskyCall: ToolCall = {
		id: "call-risky",
		function: {name: "risky_tool", arguments: {}},
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [safeCall, riskyCall],
						},
					},
				],
			},
			{
				choices: [{message: {role: "assistant", content: "done"}}],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["safe_tool", "risky_tool"]),
		needsApprovalByName: {safe_tool: false, risky_tool: true},
	});
	let safeCalls = 0;
	let riskyCalls = 0;
	setToolRegistryGetter(() => ({
		safe_tool: (async () => {
			safeCalls++;
			return "ok";
		}) as ToolHandler,
		risky_tool: (async () => {
			riskyCalls++;
			return "ok";
		}) as ToolHandler,
	}));

	const config = getAppConfig();
	const previous = config.permissions;
	config.permissions = {deny: ["risky_tool"]};
	try {
		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "yolo",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});
		t.is(outcome.kind, "success");
		t.deepEqual(
			outcome.toolCalls.map(call => call.name),
			["safe_tool", "risky_tool"],
		);
		t.is(outcome.toolCalls[0].result, "ok");
		t.regex(String(outcome.toolCalls[1].error), /denied by nanocoder\.permissions/);
	} finally {
		config.permissions = previous;
	}

	t.is(safeCalls, 1);
	t.is(riskyCalls, 0);
});

test.serial(
	"a command-level deny rule still refuses a later call in a batch",
	async t => {
		const statusCall: ToolCall = {
			id: "call-status",
			function: {name: "execute_bash", arguments: {command: "git status"}},
		};
		const pushCall: ToolCall = {
			id: "call-push",
			function: {name: "execute_bash", arguments: {command: "git push --force"}},
		};
		const client = makeFakeClient({
			responses: [
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [statusCall, pushCall],
							},
						},
					],
				},
				{choices: [{message: {role: "assistant", content: "done"}}]},
			],
		});
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["execute_bash"]),
			needsApprovalByName: {execute_bash: true},
		});
		const executed: string[] = [];
		setToolRegistryGetter(() => ({
			execute_bash: (async (args: {command: string}) => {
				executed.push(args.command);
				return "ok";
			}) as ToolHandler,
		}));

		const config = getAppConfig();
		const previous = config.permissions;
		config.permissions = {deny: ["execute_bash(git push *)"]};
		try {
			const outcome = await runPlainConversation({
				client,
				toolManager,
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "yolo",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
			});
			t.is(outcome.kind, "success");
			// The first call runs; the later denied call is refused with a tool
			// error instead of stopping the batch.
			t.deepEqual(executed, ["git status"]);
			t.is(outcome.toolCalls[0].result, "ok");
			t.regex(
				String(outcome.toolCalls[1].error),
				/denied by nanocoder\.permissions/,
			);
		} finally {
			config.permissions = previous;
		}
	},
);

test("forwards the plain session context to artifact tools", async (t) => {
	const toolCall: ToolCall = {
		id: "call-artifact",
		function: {name: "write_walkthrough", arguments: {}},
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{choices: [{message: {role: "assistant", content: "done"}}]},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["write_walkthrough"]),
	});
	let receivedSessionId: string | undefined;
	let receivedWorkingDirectory: string | undefined;
	setToolRegistryGetter(() => ({
		write_walkthrough: (async (_args, options) => {
			receivedSessionId = options?.sessionId;
			receivedWorkingDirectory = options?.workingDirectory;
			return "Walkthrough saved";
		}) as ToolHandler,
	}));

	await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "yolo",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		sessionId: "11111111-1111-4111-8111-111111111111",
		workingDirectory: "/tmp/plain-artifacts",
	});

	t.is(receivedSessionId, "11111111-1111-4111-8111-111111111111");
	t.is(receivedWorkingDirectory, "/tmp/plain-artifacts");
});

test("does not nudge task-only plain work for a walkthrough", async (t) => {
	let callCount = 0;
	let nudge = "";
	const client = {
		...makeFakeClient({responses: []}),
		chat: async (messages: Message[]): Promise<LLMChatResponse> => {
			callCount++;
			if (callCount === 1) {
				return {
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [
									{
										id: "tasks",
										function: {
											name: "write_tasks",
											arguments: {tasks: [{title: "Implement"}]},
										},
									},
								],
							},
						},
					],
				};
			}
			if (callCount === 2) {
				return {
					choices: [
						{message: {role: "assistant", content: "Implementation complete."}},
					],
				};
			}
			if (callCount === 3) {
				nudge = messages.at(-1)?.content ?? "";
				return {
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [
									{
										id: "walkthrough",
										function: {
											name: "write_walkthrough",
											arguments: {},
										},
									},
								],
							},
						},
					],
				};
			}
			return {
				choices: [{message: {role: "assistant", content: "Confirmed."}}],
			};
		},
	} as LLMClient;
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["write_tasks", "write_walkthrough"]),
	});
	setToolRegistryGetter(() => ({
		write_tasks: (async () => "Tasks updated") as ToolHandler,
		write_walkthrough: (async () => "Walkthrough saved") as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "yolo",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		sessionId: "11111111-1111-4111-8111-111111111111",
	});

	t.is(outcome.kind, "success");
	t.is(callCount, 2);
	t.false(nudge.includes("write_walkthrough"));
});

test("keeps the pre-nudge answer as plain JSON finalText", async (t) => {
	let callCount = 0;
	const client = {
		...makeFakeClient({responses: []}),
		chat: async (_messages: Message[], _tools: unknown, callbacks: any) => {
			callCount++;
			if (callCount === 1) {
				callbacks.onToken?.("Implementation complete.");
				return {
					choices: [
						{message: {role: "assistant", content: "Implementation complete."}},
					],
				};
			}
			if (callCount === 2) {
				return {
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [
									{
										id: "walkthrough",
										function: {
											name: "write_walkthrough",
											arguments: {},
										},
									},
								],
							},
						},
					],
				};
			}
			callbacks.onToken?.("Confirmed.");
			return {
				choices: [{message: {role: "assistant", content: "Confirmed."}}],
			};
		},
	} as LLMClient;
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["write_walkthrough"]),
	});
	setToolRegistryGetter(() => ({
		write_walkthrough: (async () => "Walkthrough saved") as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [
			{role: "user", content: "<approved_plan>Implement it.</approved_plan>"},
		],
		developmentMode: "yolo",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		outputFormat: "json",
		sessionId: "11111111-1111-4111-8111-111111111111",
		enforceWalkthrough: true,
	});

	t.is(outcome.kind, "success");
	t.is(outcome.finalText, "Implementation complete.");
	t.is(callCount, 3);
});

test("unknown tool produces an error result that is fed back to the model", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "no_such_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "recovered" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager(); // no known tools

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "success");
});

test("unknown tool is logged with an error and no result, and is flagged as an error", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "no_such_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "recovered" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager(); // no known tools

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.toolCalls.length, 1);
	const logged = outcome.toolCalls[0];
	t.is(logged.name, "no_such_tool");
	t.is(logged.result, null);
	t.truthy(logged.error);
	t.regex(String(logged.error), /unknown tool/i);
});

test.serial("a registered tool the mode did not offer is refused, not run", async (t) => {
	// write_file is registered but not offered; in yolo nothing else would
	// stop it, so this pins the offered list reaching the partition.
	let wrote = false;
	setToolRegistryGetter(() => ({
		write_file: (async () => {
			wrote = true;
			return "written";
		}) as ToolHandler,
	}));
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [
								{
									id: "call-1",
									function: {
										name: "write_file",
										arguments: { path: "x.ts", content: "hi" },
									},
								},
							],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "recovered" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["read_file", "write_file"]),
		offeredTools: new Set(["read_file"]),
	});

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "yolo",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "success");
	t.false(wrote);
	t.is(outcome.toolCalls.length, 1);
	t.is(outcome.toolCalls[0].result, null);
	t.regex(
		String(outcome.toolCalls[0].error),
		/not available in the current mode/,
	);
});

test("aborted signal short-circuits with an error outcome", async (t) => {
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{ message: { role: "assistant", content: "should not run" } },
				],
			},
		],
	});
	const toolManager = makeFakeToolManager();
	const controller = new AbortController();
	controller.abort();

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: controller.signal,
	});

	t.is(outcome.kind, "error");
	t.is(outcome.steps, 0);
});

// --- Tool execution error telemetry (isError) ---
//
// processToolUse is responsible for catching a handler throw and returning a
// ToolResult with isError: true (the failure message itself stays in
// `content`, since that's what's sent back to the model). These tests verify
// runPlainConversation reads that flag correctly when building toolCallsLog,
// rather than looking for a nonexistent `.error` property on ToolResult.

test("a tool handler that throws is logged as an error, not a successful result", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "failing_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "recovered" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["failing_tool"]),
		needsApprovalByName: { failing_tool: false },
	});
	setToolRegistryGetter(() => ({
		failing_tool: (async () => {
			throw new Error("disk is on fire");
		}) as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	// The conversation still recovers (the error is fed back to the model as
	// a tool message), but the telemetry log must distinguish the failure.
	t.is(outcome.kind, "success");
	t.is(outcome.toolCalls.length, 1);

	const logged = outcome.toolCalls[0];
	t.is(logged.name, "failing_tool");
	t.is(
		logged.result,
		null,
		"a failed tool call must not be reported as a successful result",
	);
	t.truthy(logged.error, "a failed tool call must populate the error field");
	t.regex(String(logged.error), /disk is on fire/);
});

test("a successful tool handler is logged with a result and a null error", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "safe_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "all done" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["safe_tool"]),
		needsApprovalByName: { safe_tool: false },
	});
	setToolRegistryGetter(() => ({
		safe_tool: (async () => "tool-output") as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "success");
	t.is(outcome.toolCalls.length, 1);

	const logged = outcome.toolCalls[0];
	t.is(logged.name, "safe_tool");
	t.is(logged.error, null);
	t.truthy(logged.result);
	t.regex(String(logged.result), /tool-output/);
});

// --- Provider failures ---
//
// client.chat rejects on an HTTP error or a dropped connection. The loop turns
// that into an `error` outcome, so the caller still prints its report and the
// tool calls that already ran are not lost.

test("a provider error after a tool call returns an error outcome with the tool call", async (t) => {
	const toolCall: ToolCall = {
		id: "call-1",
		function: { name: "safe_tool", arguments: { command: "echo hi" } },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [toolCall],
						},
					},
				],
			},
			new Error("Server error (500): upstream failed"),
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["safe_tool"]),
		needsApprovalByName: { safe_tool: false },
	});
	setToolRegistryGetter(() => ({
		safe_tool: (async () => "tool-output") as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "error");
	if (outcome.kind !== "error") return;
	t.is(outcome.message, "Server error (500): upstream failed");
	t.is(outcome.toolCalls.length, 1);
	t.is(outcome.toolCalls[0].name, "safe_tool");
	t.deepEqual(outcome.toolCalls[0].arguments, { command: "echo hi" });
	t.regex(String(outcome.toolCalls[0].result), /tool-output/);
	// The failed request counts too: `steps` is how many times the model was called.
	t.is(outcome.steps, 2);
});

test("a request cancelled by the abort signal reports Aborted", async (t) => {
	const controller = new AbortController();
	const client = {
		...makeFakeClient({ responses: [] }),
		chat: async () => {
			controller.abort();
			throw new Error("Operation was cancelled");
		},
	} as unknown as LLMClient;

	const outcome = await runPlainConversation({
		client,
		toolManager: makeFakeToolManager(),
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: controller.signal,
	});

	t.is(outcome.kind, "error");
	if (outcome.kind !== "error") return;
	t.is(outcome.message, "Aborted");
	t.is(outcome.steps, 1);
});

test("multiple tool calls in one turn log success and failure independently", async (t) => {
	const okCall: ToolCall = {
		id: "call-ok",
		function: { name: "ok_tool", arguments: {} },
	};
	const badCall: ToolCall = {
		id: "call-bad",
		function: { name: "bad_tool", arguments: {} },
	};
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [okCall, badCall],
						},
					},
				],
			},
			{
				choices: [{ message: { role: "assistant", content: "done" } }],
			},
		],
	});
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["ok_tool", "bad_tool"]),
		needsApprovalByName: { ok_tool: false, bad_tool: false },
	});
	setToolRegistryGetter(() => ({
		ok_tool: (async () => "fine") as ToolHandler,
		bad_tool: (async () => {
			throw new Error("boom");
		}) as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
	});

	t.is(outcome.kind, "success");
	t.is(outcome.toolCalls.length, 2);

	const ok = outcome.toolCalls.find((tc) => tc.name === "ok_tool");
	const bad = outcome.toolCalls.find((tc) => tc.name === "bad_tool");

	t.truthy(ok);
	t.is(ok?.error, null);
	t.regex(String(ok?.result), /fine/);

	t.truthy(bad);
	t.is(bad?.result, null);
	t.regex(String(bad?.error), /boom/);
});

// --- Turn ceiling + graceful final-turn wrap-up ---

interface RecordedCall {
	messages: Message[];
	tools: Record<string, AISDKCoreTool>;
}

function makeRecordingClient(
	responses: Array<Partial<LLMChatResponse>>,
	calls: RecordedCall[],
): LLMClient {
	let callIndex = 0;
	return {
		getCurrentModel: () => "fake-model",
		setModel: () => undefined,
		getContextSize: () => 100_000,
		getAvailableModels: async () => ["fake-model"],
		getProviderConfig: () => ({}) as never,
		clearContext: async () => undefined,
		getTimeout: () => undefined,
		chat: async (messages: Message[], tools: Record<string, AISDKCoreTool>) => {
			calls.push({ messages, tools });
			const partial = responses[callIndex++];
			if (!partial) {
				throw new Error("RecordingClient ran out of canned responses");
			}
			return {
				choices: partial.choices ?? [
					{ message: { role: "assistant", content: "" } },
				],
				toolsDisabled: partial.toolsDisabled,
				usage: partial.usage,
				finishReason: partial.finishReason,
			} as LLMChatResponse;
		},
	} as unknown as LLMClient;
}

test.afterEach.always(() => {
	delete process.env.NANOCODER_MAX_TURNS;
	resetSessionCwd();
	resetAgentsMdTracker();
	resetAgentsMdIgnoreCache();
	reloadAppConfig();
});

test.serial(
	"forces a tool-free final answer on the configured last turn instead of erroring",
	async (t) => {
		process.env.NANOCODER_MAX_TURNS = "2";
		reloadAppConfig();

		const loopingCall: ToolCall = {
			id: "call-1",
			function: { name: "safe_tool", arguments: {} },
		};
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				// Turn 0: model keeps calling a tool, so the loop would continue.
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [loopingCall],
							},
						},
					],
				},
				// Turn 1 (final): tools are stripped, model produces a final answer.
				{
					choices: [
						{ message: { role: "assistant", content: "final answer" } },
					],
				},
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		setToolRegistryGetter(() => ({
			safe_tool: (async () => "tool-output") as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		// Ends cleanly with the final answer rather than the post-loop error.
		t.is(outcome.kind, "success");
		t.is(calls.length, 2);

		// Non-final turn sees real tools.
		t.true("safe_tool" in calls[0].tools);

		// Final turn strips tools and injects the wrap-up instruction as the
		// last message (without persisting it for the earlier turn).
		t.deepEqual(calls[1].tools, {});
		const lastMessage = calls[1].messages[calls[1].messages.length - 1];
		t.is(lastMessage.role, "user");
		t.regex(String(lastMessage.content), /do not call any more tools/i);
		const firstTurnHasNotice = calls[0].messages.some((m) =>
			/do not call any more tools/i.test(String(m.content)),
		);
		t.false(firstTurnHasNotice);
	},
);

test.serial(
	"ignores XML tool calls on the final turn so the fallback path also finalizes",
	async (t) => {
		process.env.NANOCODER_MAX_TURNS = "1";
		reloadAppConfig();

		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				// Single (final) turn: an XML-fallback response that still emits a
				// tool call in text. It must be treated as content, not executed.
				{
					choices: [
						{
							message: {
								role: "assistant",
								content:
									'Here is my answer.\n<tool_call>{"name":"safe_tool","arguments":{}}</tool_call>',
							},
						},
					],
					toolsDisabled: true,
				},
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		let handlerCalls = 0;
		setToolRegistryGetter(() => ({
			safe_tool: (async () => {
				handlerCalls++;
				return "tool-output";
			}) as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(handlerCalls, 0, "final-turn XML tool call must not execute");
		t.is(calls.length, 1);
	},
);

test.serial(
	"accumulates token usage across multiple turns",
	async (t) => {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [
									{
										id: "call_1",
										type: "function",
										function: { name: "safe_tool", arguments: {} },
									},
								],
							},
						},
					],
					usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
				},
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "all done",
							},
						},
					],
					usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
				},
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		setToolRegistryGetter(() => ({
			safe_tool: (async () => "tool-output") as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.deepEqual(outcome.usage, {
			inputTokens: 250,
			outputTokens: 50,
			totalTokens: 300,
		});
	},
);

test.serial(
	"omits usage property when no turn reports usage",
	async (t) => {
		const client = makeFakeClient({
			responses: [
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "no usage here",
							},
						},
					],
				},
			],
		});
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(outcome.usage, undefined);
	},
);

test.serial(
	"omits usage property when the provider reports an empty usage object",
	async (t) => {
		// The real client always returns a `usage` object; providers with no
		// telemetry leave every field undefined. That must stay indistinguishable
		// from no usage at all, not surface as an all-zero block.
		const client = makeFakeClient({
			responses: [
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "no usage here",
							},
						},
					],
					usage: {},
				},
			],
		});
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(outcome.usage, undefined);
	},
);

test.serial(
	"derives totalTokens from input+output when the provider omits it",
	async (t) => {
		const client = makeFakeClient({
			responses: [
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "all done",
							},
						},
					],
					usage: { inputTokens: 100, outputTokens: 20 },
				},
			],
		});
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.deepEqual(outcome.usage, {
			inputTokens: 100,
			outputTokens: 20,
			totalTokens: 120,
		});
	},
);

test.serial(
	"counts a partially reported turn without zeroing the other fields",
	async (t) => {
		// Only outputTokens reported: the turn still counts, and the derived total
		// falls back to input+output rather than reading as zero spend.
		const client = makeFakeClient({
			responses: [
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "all done",
							},
						},
					],
					usage: { outputTokens: 42 },
				},
			],
		});
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.deepEqual(outcome.usage, {
			inputTokens: 0,
			outputTokens: 42,
			totalTokens: 42,
		});
	},
);

test.serial(
	"ignores non-finite usage fields instead of poisoning the totals",
	async (t) => {
		// NaN and Infinity are broken reports, not counts: a NaN total would
		// make every later sum NaN, and an Infinity input would read as
		// unbounded spend in the --json report.
		const reply = (usage: Record<string, number>) => ({
			choices: [
				{ message: { role: "assistant" as const, content: "" } },
			],
			usage,
		});
		const toolCall: ToolCall = {
			id: "call-1",
			function: { name: "safe_tool", arguments: {} },
		};
		const client = makeFakeClient({
			responses: [
				{
					...reply({
						inputTokens: Number.NaN,
						outputTokens: 10,
						totalTokens: Number.NaN,
					}),
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [toolCall],
							},
						},
					],
				},
				{
					...reply({ inputTokens: 100, outputTokens: Number.POSITIVE_INFINITY }),
					choices: [{ message: { role: "assistant", content: "done" } }],
				},
			],
		});
		setToolRegistryGetter(() => ({ safe_tool: async () => "ok" }));
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
		});

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.deepEqual(outcome.usage, {
			inputTokens: 100,
			outputTokens: 10,
			totalTokens: 110,
		});
	},
);

test.serial(
	"omits usage when the provider reports only non-finite fields",
	async (t) => {
		const client = makeFakeClient({
			responses: [
				{
					choices: [{ message: { role: "assistant", content: "done" } }],
					usage: { inputTokens: Number.NaN, totalTokens: Number.NaN },
				},
			],
		});

		const outcome = await runPlainConversation({
			client,
			toolManager: makeFakeToolManager(),
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(outcome.usage, undefined);
	},
);

// --- Agent-loop retry limits (nanocoder.retries) — issue #897 ---

function repeatingToolResponse(): Partial<LLMChatResponse> {
	return {
		choices: [
			{
				message: {
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call-loop",
							function: { name: "safe_tool", arguments: { path: "/tmp/x" } },
						},
					],
				},
			},
		],
	};
}

test.serial(
	"reports steps equal to maxTurns when the loop runs out without a final answer",
	async (t) => {
		// An empty reply on the final turn is nudged like any other (the empty
		// cap is not hit yet), which leaves the loop with no turn left and lands
		// on the post-loop "exceeded" fallback.
		process.env.NANOCODER_MAX_TURNS = "2";
		reloadAppConfig();

		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				{ choices: [{ message: { role: "assistant", content: "" } }] },
				{ choices: [{ message: { role: "assistant", content: "" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "error");
		if (outcome.kind === "error") {
			t.regex(outcome.message, /exceeded 2 turns without a final answer/);
		}
		t.is(calls.length, 2);
		t.is(outcome.steps, 2);
	},
);

// Scope a retry-limit override to one test; afterEach.always reloads config,
// but restore explicitly so a mid-test failure cannot leak into another test.
async function withRetryLimit<K extends "maxRepeatedToolCalls" | "maxEmptyTurns" | "maxMalformedRetries" | "maxTruncatedTurns">(
	key: K,
	value: number,
	body: () => Promise<void>,
): Promise<void> {
	const retries = getAppConfig().retries;
	if (!retries) throw new Error("resolved config must carry retry limits");
	const original = retries[key];
	retries[key] = value;
	try {
		await body();
	} finally {
		retries[key] = original;
	}
}

test.serial(
	"repeated identical tool calls hard-stop at the default limit",
	async (t) => {
		// Default maxRepeatedToolCalls = 3: the tool executes on turns 1 and 2;
		// turn 3's identical call trips the cap before executing.
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[repeatingToolResponse(), repeatingToolResponse(), repeatingToolResponse()],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		let handlerCalls = 0;
		setToolRegistryGetter(() => ({
			safe_tool: (async () => {
				handlerCalls++;
				return "tool-output";
			}) as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "error");
		if (outcome.kind === "error") {
			t.regex(outcome.message, /repeated the same tool call 3 times/i);
			t.regex(outcome.message, /maxRepeatedToolCalls/);
		}
		t.is(calls.length, 3, "third identical turn trips the cap");
		t.is(handlerCalls, 2, "the capped turn must not execute the tool again");
	},
);

test.serial(
	"a retry-limit stop does not print its message itself",
	async (t) => {
		// The message travels back on the `error` outcome and the caller
		// (runPlainShell) prints it once. Printing it here too double-printed it.
		const client = makeRecordingClient(
			[
				repeatingToolResponse(),
				repeatingToolResponse(),
				repeatingToolResponse(),
			],
			[],
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		setToolRegistryGetter(() => ({
			safe_tool: (async () => "tool-output") as ToolHandler,
		}));

		const stderrChunks: string[] = [];
		const originalWrite = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderrChunks.push(chunk.toString());
			return true;
		}) as typeof process.stderr.write;

		let outcome: Awaited<ReturnType<typeof runPlainConversation>>;
		try {
			outcome = await runPlainConversation({
				client,
				toolManager,
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
			});
		} finally {
			process.stderr.write = originalWrite;
		}

		t.is(outcome.kind, "error");
		t.false(
			stderrChunks.join("").includes("maxRepeatedToolCalls"),
			"the stop message must be printed by the caller only",
		);
	},
);

test.serial(
	"identical tool calls one under the limit do not trip the cap",
	async (t) => {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				repeatingToolResponse(),
				repeatingToolResponse(),
				{ choices: [{ message: { role: "assistant", content: "all done" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		setToolRegistryGetter(() => ({
			safe_tool: (async () => "tool-output") as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 3);
	},
);

test.serial(
	"different tool calls between repeats reset the streak",
	async (t) => {
		const otherToolResponse: Partial<LLMChatResponse> = {
			choices: [
				{
					message: {
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call-other",
								function: { name: "other_tool", arguments: {} },
							},
						],
					},
				},
			],
		};
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				repeatingToolResponse(),
				repeatingToolResponse(),
				otherToolResponse,
				repeatingToolResponse(),
				{ choices: [{ message: { role: "assistant", content: "all done" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool", "other_tool"]),
			needsApprovalByName: { safe_tool: false, other_tool: false },
		});
		setToolRegistryGetter(() => ({
			safe_tool: (async () => "tool-output") as ToolHandler,
			other_tool: (async () => "other-output") as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 5, "streak resets on a different signature");
	},
);

function unknownToolResponse(): Partial<LLMChatResponse> {
	return {
		choices: [
			{
				message: {
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call-ghost",
							function: { name: "ghost_tool", arguments: { x: 1 } },
						},
					],
				},
			},
		],
	};
}

test.serial(
	"repeated unknown-tool calls count toward the repeated-call cap",
	async (t) => {
		// A model stuck calling a nonexistent tool must trip
		// maxRepeatedToolCalls rather than draining tokens until maxTurns.
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[unknownToolResponse(), unknownToolResponse(), unknownToolResponse()],
			calls,
		);
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "error");
		if (outcome.kind === "error") {
			t.regex(outcome.message, /repeated the same tool call 3 times/i);
			t.regex(outcome.message, /maxRepeatedToolCalls/);
		}
		t.is(calls.length, 3, "third identical unknown-tool turn trips the cap");
		t.is(
			outcome.toolCalls.filter((c) => c.error?.includes("Unknown tool")).length,
			3,
			"every unknown-tool turn is logged as an error",
		);
	},
);

// What the client returns for a call to a real tool whose arguments could not
// be parsed (see convertAISDKToolCall): `{}` in their place, and the error.
function unparsableArgumentsResponse(): Partial<LLMChatResponse> {
	return {
		choices: [
			{
				message: {
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call-bad",
							function: { name: "read_file", arguments: {} },
							argumentsError:
								"not valid JSON: Expected ',' or '}' after property value in JSON at position 20",
						},
					],
				},
			},
		],
		usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
	};
}

test.serial(
	"a call with unparsable arguments is not run and counts toward the repeated-call cap",
	async (t) => {
		// One model request per turn, so steps and usage cover every request
		// and the cap stops a stuck model after maxRepeatedToolCalls of them.
		let handlerRuns = 0;
		setToolRegistryGetter(() => ({
			read_file: (async () => {
				handlerRuns++;
				return "file contents";
			}) as ToolHandler,
		}));
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				unparsableArgumentsResponse(),
				unparsableArgumentsResponse(),
				unparsableArgumentsResponse(),
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["read_file"]),
			// Approval is required, so a call that reached the approval step
			// would stop a non-interactive run with tool-approval-required.
			needsApprovalByName: { read_file: true },
		});

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "normal",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "error");
		if (outcome.kind === "error") {
			t.regex(outcome.message, /repeated the same tool call 3 times/i);
		}
		t.is(calls.length, 3);
		t.is(outcome.steps, 3);
		t.is(outcome.usage?.totalTokens, 45);
		t.is(handlerRuns, 0, "the tool never runs with the {} placeholder");
		t.is(outcome.toolCalls.length, 3);
		for (const logged of outcome.toolCalls) {
			t.is(logged.name, "read_file");
			t.is(logged.result, null);
			t.regex(String(logged.error), /^Invalid arguments for tool "read_file": not valid JSON/);
		}

		// What the second request replays for the first turn: the call with
		// `{}`, paired with the error the model is asked to fix.
		const replayed = calls[1].messages;
		const assistant = replayed.find(
			(m) => m.role === "assistant" && m.tool_calls?.length,
		);
		t.deepEqual(assistant?.tool_calls?.[0].function.arguments, {});
		const result = replayed.find(
			(m) => m.role === "tool" && m.tool_call_id === "call-bad",
		);
		t.regex(String(result?.content), /^Invalid arguments for tool "read_file"/);
		t.regex(String(result?.content), /The call was not run/);
	},
);

test.serial(
	"a model that fixes its unparsable arguments goes on normally",
	async (t) => {
		const ran: unknown[] = [];
		setToolRegistryGetter(() => ({
			read_file: (async (args: unknown) => {
				ran.push(args);
				return "hi there";
			}) as ToolHandler,
		}));
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				unparsableArgumentsResponse(),
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [
									{
										id: "call-good",
										function: {
											name: "read_file",
											arguments: { path: "hello.txt" },
										},
									},
								],
							},
						},
					],
				},
				{ choices: [{ message: { role: "assistant", content: "done" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["read_file"]),
		});

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 3);
		t.deepEqual(ran, [{ path: "hello.txt" }]);
	},
);

test.serial(
	"unknown-tool calls one under the cap still let the model recover",
	async (t) => {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				unknownToolResponse(),
				unknownToolResponse(),
				{ choices: [{ message: { role: "assistant", content: "all done" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 3, "the recovery turn runs to natural completion");
	},
);

test.serial(
	"repeated-tool-call cap honors a custom configured limit",
	async (t) => {
		await withRetryLimit("maxRepeatedToolCalls", 2, async () => {
			const calls: RecordedCall[] = [];
			const client = makeRecordingClient(
				[repeatingToolResponse(), repeatingToolResponse()],
				calls,
			);
			const toolManager = makeFakeToolManager({
				knownTools: new Set(["safe_tool"]),
				needsApprovalByName: { safe_tool: false },
			});
			setToolRegistryGetter(() => ({
				safe_tool: (async () => "tool-output") as ToolHandler,
			}));

			const outcome = await runPlainConversation({
				client,
				toolManager,
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
			});

			t.is(outcome.kind, "error");
			if (outcome.kind === "error") {
				t.regex(outcome.message, /repeated the same tool call 2 times/i);
			}
			t.is(calls.length, 2, "configured limit of 2 trips on the second turn");
		});
	},
);

test.serial(
	"empty-turn cap honors a custom configured limit of zero",
	async (t) => {
		await withRetryLimit("maxEmptyTurns", 0, async () => {
			const client = makeFakeClient({
				responses: [
					{ choices: [{ message: { role: "assistant", content: "" } }] },
				],
			});
			const toolManager = makeFakeToolManager();

			const outcome = await runPlainConversation({
				client,
				toolManager,
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
			});

			t.is(outcome.kind, "error");
			if (outcome.kind === "error") {
				t.regex(outcome.message, /produced no output after 1 attempt\b/i);
			}
		});
	},
);

test.serial(
	"malformed tool calls self-correct up to the cap, then hard-stop",
	async (t) => {
		// Default maxMalformedRetries = 2: initial + 2 retries = 3 calls.
		// '[tool_use: name]' is a shape the XML parser rejects as malformed.
		const malformed: Partial<LLMChatResponse> = {
			choices: [
				{ message: { role: "assistant", content: "[tool_use: safe_tool]" } },
			],
			toolsDisabled: true,
		};
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient([malformed, malformed, malformed], calls);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
		});

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "error");
		if (outcome.kind === "error") {
			t.regex(outcome.message, /malformed tool calls 3 times/i);
			t.regex(outcome.message, /maxMalformedRetries/);
		}
		t.is(calls.length, 3);
		t.is(outcome.steps, 3, "every malformed retry is a model round-trip");

		// The self-correction feedback must reach the model on retry turns.
		const retryTurnMessages = calls[1].messages;
		const feedback = retryTurnMessages.find(
			(m) =>
				m.role === "user" &&
				/contained a malformed tool call/i.test(String(m.content)),
		);
		t.truthy(feedback, "retry turn must carry the parse-error feedback");
	},
);

test.serial(
	"malformed tool-call text from a tool-capable model is retried",
	async (t) => {
		const client = makeFakeClient({
			responses: [
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "Calling [tool_use: safe_tool] now",
							},
						},
					],
				},
				{
					choices: [{ message: { role: "assistant", content: "recovered" } }],
				},
			],
		});
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
		});

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(outcome.steps, 2, "the malformed reply is retried, not returned");
		if (outcome.kind === "success") {
			t.false(outcome.finalText.includes("[tool_use:"));
		}
	},
);

test.serial(
	"malformed tool call recovers when the model self-corrects",
	async (t) => {
		const client = makeFakeClient({
			responses: [
				{
					choices: [
						{ message: { role: "assistant", content: "[tool_use: safe_tool]" } },
					],
					toolsDisabled: true,
				},
				{
					choices: [{ message: { role: "assistant", content: "recovered" } }],
					toolsDisabled: true,
				},
			],
		});
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
		});

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(outcome.steps, 2, "the malformed turn and its retry both count");
	},
);

test.serial(
	"unknown-tool feedback reaches the model instead of being pruned as orphaned",
	async (t) => {
		// The error result is only delivered if its tool_call is in history:
		// dropOrphanedToolResults strips any result whose call is missing, which
		// would leave the next turn's context identical and the model repeating
		// the same ghost call until the repeated-call cap trips.
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				unknownToolResponse(),
				{ choices: [{ message: { role: "assistant", content: "recovered" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 2);

		const retryMessages = calls[1].messages;
		const assistant = retryMessages.find((m) => m.role === "assistant");
		t.true(
			(assistant?.tool_calls ?? []).some((tc) => tc.id === "call-ghost"),
			"the ghost call must be in the assistant message",
		);
		const delivered = dropOrphanedToolResults(retryMessages);
		t.true(
			delivered.some(
				(m) => m.role === "tool" && m.tool_call_id === "call-ghost",
			),
			"the unknown-tool error must survive orphan pruning",
		);
	},
);

test.serial(
	"a turn mixing a valid and an unknown call keeps every tool_call paired",
	async (t) => {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [
									{
										id: "call-good",
										function: { name: "safe_tool", arguments: {} },
									},
									{
										id: "call-ghost",
										function: { name: "ghost_tool", arguments: {} },
									},
								],
							},
						},
					],
				},
				{ choices: [{ message: { role: "assistant", content: "recovered" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		setToolRegistryGetter(() => ({
			safe_tool: (async () => "tool-output") as ToolHandler,
		}));

		await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		const retryMessages = calls[1].messages;
		const emitted = retryMessages.flatMap((m) => m.tool_calls ?? []);
		t.is(emitted.length, 2);
		const resultIds = new Set(
			retryMessages
				.filter((m) => m.role === "tool")
				.map((m) => m.tool_call_id),
		);
		for (const toolCall of emitted) {
			t.true(
				resultIds.has(toolCall.id),
				`tool call ${toolCall.id} must have a paired result`,
			);
		}
	},
);

test.serial(
	"a malformed turn's streamed text is rolled back out of finalText",
	async (t) => {
		// The rejected turn's tokens land in the accumulator before the parse
		// error is known; a later successful run must not ship them.
		const responses = [
			{ content: "[tool_use: safe_tool]", toolsDisabled: true },
			{ content: "the real answer", toolsDisabled: true },
		];
		let callIndex = 0;
		const client = {
			getCurrentModel: () => "fake-model",
			setModel: () => undefined,
			getContextSize: () => 100_000,
			getAvailableModels: async () => ["fake-model"],
			getProviderConfig: () => ({}) as never,
			clearContext: async () => undefined,
			getTimeout: () => undefined,
			chat: async (
				_messages: Message[],
				_tools: Record<string, AISDKCoreTool>,
				callbacks: { onToken?: (token: string) => void },
			) => {
				const response = responses[callIndex++];
				callbacks.onToken?.(response.content);
				return {
					choices: [
						{ message: { role: "assistant", content: response.content } },
					],
					toolsDisabled: response.toolsDisabled,
				} as LLMChatResponse;
			},
		} as unknown as LLMClient;
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
		});

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
			outputFormat: "json",
		});

		t.is(outcome.kind, "success");
		t.is(outcome.finalText, "the real answer");
	},
);
test("plain runs do not force a walkthrough by default", async t => {
	let callCount = 0;
	const client = {
		...makeFakeClient({responses: []}),
		chat: async (): Promise<LLMChatResponse> => {
			callCount++;
			return {
				choices: [
					{message: {role: "assistant", content: "Implementation complete."}},
				],
			};
		},
	} as LLMClient;
	const toolManager = makeFakeToolManager({
		knownTools: new Set(["write_walkthrough"]),
	});
	setToolRegistryGetter(() => ({
		write_walkthrough: (async () => "Walkthrough saved") as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager,
		systemMessage: SYSTEM,
		initialMessages: [
			{role: "user", content: "<approved_plan>Implement it.</approved_plan>"},
		],
		developmentMode: "yolo",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		sessionId: "11111111-1111-4111-8111-111111111111",
	});

	t.is(outcome.kind, "success");
	t.is(callCount, 1, "the ephemeral plain run must not spend a nudge turn");
});

test.serial(
	"compacts history before the next model turn when over the token threshold",
	async (t) => {
		resetAutoCompactSession();
		resetSessionContextLimit();
		setSessionContextLimit(500);
		setAutoCompactStrategy("mechanical");
		setAutoCompactThreshold(50);

		const filler = "old context sentence. ".repeat(60);
		const toolCall: ToolCall = {
			id: "call-compact",
			function: { name: "safe_tool", arguments: {} },
		};
		const payloads: Message[][] = [];
		let callIndex = 0;
		const client = {
			getCurrentModel: () => "gpt-4",
			setModel: () => undefined,
			getContextSize: () => 100_000,
			getAvailableModels: async () => ["gpt-4"],
			getProviderConfig: () => ({ name: "openai" }),
			clearContext: async () => undefined,
			getTimeout: () => undefined,
			chat: async (messages: Message[]) => {
				payloads.push(messages);
				callIndex++;
				if (callIndex === 1) {
					return {
						choices: [
							{
								message: {
									role: "assistant",
									content: "",
									tool_calls: [toolCall],
								},
							},
						],
					} as LLMChatResponse;
				}
				return {
					choices: [{ message: { role: "assistant", content: "done" } }],
				} as LLMChatResponse;
			},
		} as unknown as LLMClient;

		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		setToolRegistryGetter(() => ({
			safe_tool: (async () => "ok") as ToolHandler,
		}));

		try {
			const outcome = await runPlainConversation({
				client,
				toolManager,
				systemMessage: SYSTEM,
				initialMessages: [
					{ role: "user", content: filler },
					{ role: "assistant", content: "ack" },
					{ role: "user", content: "call the tool" },
				],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
			});

			t.is(outcome.kind, "success");
			t.is(payloads.length, 2);
			const secondHistory = payloads[1]
				.slice(1)
				.map((m) => (typeof m.content === "string" ? m.content : ""))
				.join("");
			t.true(secondHistory.length < filler.length);
			t.false(
				payloads[1].some(
					(m) => typeof m.content === "string" && m.content.includes(filler),
				),
				"the verbose turn must be compressed out of the next model turn",
			);
			t.true(
				secondHistory.includes("call the tool"),
				"compaction must keep the recent turn, not empty the history",
			);
		} finally {
			resetAutoCompactSession();
			resetSessionContextLimit();
		}
	},
);

// --- Output-limit truncation ---
//
// A turn the provider cut off at max output tokens comes back as content with
// no tool calls, which is byte-for-byte what a finished turn looks like. The
// regression these cover: the loop returned `success` carrying the fragment,
// so a headless run whose entire deliverable was a tool call reported that it
// completed having written nothing.

test.serial(
	"continues a turn truncated at the output limit instead of accepting the fragment",
	async (t) => {
		const toolCall: ToolCall = {
			id: "call-1",
			function: { name: "safe_tool", arguments: {} },
		};
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				// Cut off mid-sentence, no tool call — the shape that used to end
				// the run with nothing written.
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "Let me check the arithmetic: the span starts at",
							},
						},
					],
					finishReason: "length",
				},
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [toolCall],
							},
						},
					],
					finishReason: "tool-calls",
				},
				{
					choices: [{ message: { role: "assistant", content: "written" } }],
					finishReason: "stop",
				},
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["safe_tool"]),
			needsApprovalByName: { safe_tool: false },
		});
		let handlerCalls = 0;
		setToolRegistryGetter(() => ({
			safe_tool: (async () => {
				handlerCalls++;
				return "tool-output";
			}) as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(handlerCalls, 1, "the deliverable tool call must still happen");
		t.is(calls.length, 3, "the truncated turn must be continued, not accepted");
		t.is(outcome.steps, 3, "a truncation continuation is a step of its own");

		// The nudge goes in as a user turn after the partial reply, and the
		// partial must be carried exactly once — the assistant append upstream
		// already recorded it.
		const second = calls[1].messages;
		const last = second[second.length - 1];
		t.is(last.role, "user");
		t.regex(String(last.content), /cut off at the output-token limit/i);
		t.is(
			second.filter(
				(m) =>
					m.role === "assistant" &&
					String(m.content).includes("the span starts at"),
			).length,
			1,
			"the truncated reply must not be duplicated into the history",
		);
	},
);

test.serial(
	"stops continuing once the truncation cap is hit and returns what it has",
	async (t) => {
		const truncated = {
			choices: [
				{ message: { role: "assistant" as const, content: "still going" } },
			],
			finishReason: "length" as const,
		};
		const calls: RecordedCall[] = [];
		// Default maxTruncatedTurns = 2: the initial truncated turn plus two
		// continuations, then the loop gives up rather than spinning to maxTurns.
		const client = makeRecordingClient(
			[truncated, truncated, truncated],
			calls,
		);
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 3);
		t.is(outcome.steps, 3);
	},
);

test.serial(
	"maxTruncatedTurns = 0 accepts the first truncated turn as final",
	async (t) => {
		await withRetryLimit("maxTruncatedTurns", 0, async () => {
			const calls: RecordedCall[] = [];
			const client = makeRecordingClient(
				[
					{
						choices: [
							{ message: { role: "assistant", content: "cut off here" } },
						],
						finishReason: "length",
					},
				],
				calls,
			);
			const toolManager = makeFakeToolManager();

			const outcome = await runPlainConversation({
				client,
				toolManager,
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
			});

			t.is(outcome.kind, "success");
			t.is(calls.length, 1, "no continuation when the cap is 0");
			t.is(outcome.steps, 1);
		});
	},
);

test.serial(
	"a normal stop is still accepted without a continuation",
	async (t) => {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				{
					choices: [{ message: { role: "assistant", content: "all done" } }],
					finishReason: "stop",
				},
			],
			calls,
		);
		const toolManager = makeFakeToolManager();

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 1);
	},
);

// ---------------------------------------------------------------------------
// nanocoder.verify: a run that edited files cannot end without evidence
// ---------------------------------------------------------------------------

const toolTurn = (id: string, name: string, args: Record<string, unknown>) => ({
	choices: [
		{
			message: {
				role: "assistant",
				content: "",
				tool_calls: [{ id, function: { name, arguments: args } }] as ToolCall[],
			},
		},
	],
});
const textTurn = (content: string) => ({
	choices: [{ message: { role: "assistant", content } }],
});

/**
 * Plays the scripted turns, records the last message the model saw on each
 * call, and answers execute_bash with the given exit code.
 */
async function runVerified(
	script: Array<Record<string, unknown>>,
	bashExitCode: number,
	required: string[] | undefined,
) {
	const seen: string[] = [];
	let call = 0;
	const client = {
		...makeFakeClient({ responses: [] }),
		chat: async (
			messages: Message[],
			_tools: unknown,
			callbacks: { onToken?: (token: string) => void },
		): Promise<LLMChatResponse> => {
			seen.push(messages.at(-1)?.content ?? "");
			const turn = script[call++] as unknown as LLMChatResponse | undefined;
			if (!turn) throw new Error("script ran out");
			const text = turn.choices[0]?.message.content;
			if (text) callbacks.onToken?.(text);
			return turn;
		},
	} as unknown as LLMClient;
	setToolRegistryGetter(() => ({
		write_file: (async () => "File written") as ToolHandler,
		execute_bash: (async () =>
			`EXIT_CODE: ${bashExitCode}\noutput`) as ToolHandler,
	}));

	const previous = getAppConfig().verify;
	getAppConfig().verify = required ? { required } : undefined;
	try {
		const outcome = await runPlainConversation({
			client,
			toolManager: makeFakeToolManager({
				knownTools: new Set(["write_file", "execute_bash"]),
			}),
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "yolo",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});
		return { outcome, seen, calls: call };
	} finally {
		getAppConfig().verify = previous;
	}
}

test.serial("verify: a headless run is sent back until the required command passes", async (t) => {
	const { outcome, seen, calls } = await runVerified(
		[
			toolTurn("w", "write_file", { path: "a.ts", content: "x" }),
			textTurn("Fixed it."),
			toolTurn("b", "execute_bash", { command: "pnpm test" }),
			textTurn("Confirmed."),
		],
		0,
		["pnpm test"],
	);

	t.is(calls, 4);
	t.true(seen[2]?.includes("`pnpm test` (not run)"), "the model is told what to run");
	t.is(outcome.kind, "success");
	if (outcome.kind === "success") {
		t.is(outcome.finalText, "Fixed it.\n\nVerification: ✓ pnpm test (exit 0)");
	}
});

test.serial("verify: a failing run is not evidence, and the model may finish after two reminders", async (t) => {
	const { outcome, seen, calls } = await runVerified(
		[
			toolTurn("w", "write_file", { path: "a.ts", content: "x" }),
			textTurn("Done."),
			toolTurn("b", "execute_bash", { command: "pnpm test" }),
			textTurn("Still done."),
			textTurn("Really done."),
		],
		1,
		["pnpm test"],
	);

	t.is(calls, 5);
	t.true(seen[4]?.includes("last run exited 1"));
	t.is(outcome.kind, "success");
	if (outcome.kind === "success") {
		t.is(outcome.finalText, "Done.\n\nVerification: ✗ pnpm test (last run exited 1)");
	}
});

test.serial("verify: an edit after a passing run makes the evidence stale", async (t) => {
	const { seen, calls } = await runVerified(
		[
			toolTurn("w1", "write_file", { path: "a.ts", content: "x" }),
			toolTurn("b", "execute_bash", { command: "pnpm test" }),
			toolTurn("w2", "write_file", { path: "a.ts", content: "y" }),
			textTurn("Done."),
			toolTurn("b2", "execute_bash", { command: "pnpm test" }),
			textTurn("Confirmed."),
		],
		0,
		["pnpm test"],
	);

	t.is(calls, 6);
	t.true(seen[4]?.includes("not run since your last edit"));
});

test.serial("verify: nothing changes when it is not configured", async (t) => {
	const { outcome, calls } = await runVerified(
		[toolTurn("w", "write_file", { path: "a.ts", content: "x" }), textTurn("Done.")],
		0,
		undefined,
	);

	t.is(calls, 2);
	t.is(outcome.kind, "success");
	if (outcome.kind === "success") t.is(outcome.finalText, "Done.");
});

test.serial("verify: a run that edited nothing is not held up", async (t) => {
	const { outcome, calls } = await runVerified([textTurn("Just an answer.")], 0, [
		"pnpm test",
	]);

	t.is(calls, 1);
	if (outcome.kind === "success") t.is(outcome.finalText, "Just an answer.");
});

test.serial("nested AGENTS.md discovered by a tool reaches the next model request", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "nc-plain-agents-"));
	try {
		writeFileSync(join(root, "AGENTS.md"), "ROOT RULES");
		mkdirSync(join(root, "packages", "api"), { recursive: true });
		writeFileSync(
			join(root, "packages", "api", "AGENTS.md"),
			"NESTED PLAIN RULES",
		);
		setProjectRoot(root);
		setSessionCwd(root);

		const seen: Message[][] = [];
		const fake = makeFakeClient({
			responses: [
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [
									{
										id: "call-1",
										function: {
											name: "read_file",
											arguments: {
												path: "packages/api/src/handler.ts",
											},
										},
									},
								],
							},
						},
					],
				},
				{
					choices: [{ message: { role: "assistant", content: "done" } }],
				},
			],
		});
		const client: LLMClient = {
			...fake,
			chat: async (messages: Message[]) => {
				seen.push(messages);
				return fake.chat(messages, {}, {} as never);
			},
		} as LLMClient;
		setToolRegistryGetter(() => ({
			read_file: (async () => "handler") as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager: makeFakeToolManager({
				knownTools: new Set(["read_file"]),
				needsApprovalByName: { read_file: false },
			}),
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		const secondRequest = seen[1] ?? [];
		const systemPrompt = String(secondRequest[0]?.content ?? "");
		const lastMessage = String(secondRequest.at(-1)?.content ?? "");
		t.false(systemPrompt.includes("NESTED PLAIN RULES"));
		t.true(lastMessage.includes("<turn-context>"));
		t.true(lastMessage.includes("NESTED PLAIN RULES"));
	} finally {
		resetSessionCwd();
		resetAgentsMdTracker();
		resetAgentsMdIgnoreCache();
		rmSync(root, { recursive: true, force: true });
	}
});

// --- Structured output (`--json-schema`) ---

const reviewSchema = {
	type: "object",
	required: ["verdict", "issues"],
	additionalProperties: false,
	properties: {
		verdict: { type: "string", enum: ["pass", "fail"] },
		issues: {
			type: "array",
			items: {
				type: "object",
				required: ["file", "line", "message"],
				properties: {
					file: { type: "string" },
					line: { type: "integer", minimum: 1 },
					message: { type: "string" },
				},
			},
		},
	},
} as const;

test.serial("json-schema: accepts a final answer that validates", async (t) => {
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: '{"verdict":"pass","issues":[]}',
						},
					},
				],
			},
		],
	});

	const outcome = await runPlainConversation({
		client,
		toolManager: makeFakeToolManager(),
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		jsonSchema: reviewSchema,
	});

	t.is(outcome.kind, "success");
	if (outcome.kind === "success") {
		t.deepEqual(outcome.structured, { verdict: "pass", issues: [] });
		t.is(
			outcome.finalText,
			JSON.stringify({ verdict: "pass", issues: [] }, null, 2),
		);
	}
});

test.serial(
	"json-schema: feeds validation errors back and succeeds on retry",
	async (t) => {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				{
					choices: [
						{ message: { role: "assistant", content: '{"verdict":"pass"}' } },
					],
				},
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: '{"verdict":"pass","issues":[]}',
							},
						},
					],
				},
			],
			calls,
		);

		const outcome = await runPlainConversation({
			client,
			toolManager: makeFakeToolManager(),
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
			jsonSchema: reviewSchema,
		});

		t.is(outcome.kind, "success");
		t.is(outcome.steps, 2);
		if (outcome.kind === "success") {
			t.deepEqual(outcome.structured, { verdict: "pass", issues: [] });
			t.is(
				outcome.finalText,
				JSON.stringify({verdict: 'pass', issues: []}, null, 2),
			);
		}

		const correction = calls[1].messages.find(
			message =>
				message.role === "user" &&
				/did not validate against the required JSON Schema/.test(
					String(message.content),
				),
		);
		t.truthy(correction, "the retry turn must carry the validator errors");
		t.regex(String(correction?.content), /issues/);
	},
);

test.serial(
	"json-schema: stops with the validator errors when the cap is hit",
	async (t) => {
		const invalid = {
			choices: [
				{ message: { role: "assistant", content: '{"verdict":"pass"}' } },
			],
		};
		const client = makeFakeClient({
			responses: [invalid, invalid, invalid],
		});

		const outcome = await runPlainConversation({
			client,
			toolManager: makeFakeToolManager(),
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
			jsonSchema: reviewSchema,
		});

		t.is(outcome.kind, "error");
		t.is(outcome.steps, 3);
		if (outcome.kind === "error") {
			t.regex(outcome.message, /did not validate against the JSON Schema/);
			t.regex(outcome.message, /after 3 attempts/);
			t.regex(outcome.message, /issues: must have required property/);
		}
	},
);

test.serial(
	"json-schema: streamed tokens and reasoning stay off stdout",
	async (t) => {
		const originalWrite = process.stdout.write.bind(process.stdout);
		let stdout = "";
		// biome-ignore lint/suspicious/noExplicitAny: matching Node's overloaded write signature
		(process.stdout.write as any) = (chunk: any) => {
			stdout += String(chunk);
			return true;
		};

		try {
			const client = {
				...makeFakeClient({ responses: [] }),
				chat: async (
					_messages: Message[],
					_tools: Record<string, AISDKCoreTool>,
					callbacks: { onToken?: (token: string) => void; onReasoningToken?: (token: string) => void },
				) => {
					callbacks.onReasoningToken?.("thinking");
					callbacks.onToken?.('{"verdict":"pass","issues":[]}');
					return {
						choices: [
							{
								message: {
									role: "assistant",
									content: '{"verdict":"pass","issues":[]}',
								},
							},
						],
					} as LLMChatResponse;
				},
			} as unknown as LLMClient;

			const outcome = await runPlainConversation({
				client,
				toolManager: makeFakeToolManager(),
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
				jsonSchema: reviewSchema,
			});

			t.is(outcome.kind, "success");
			t.is(stdout, "");
		} finally {
			process.stdout.write = originalWrite;
		}
	},
);


test('architect stops before external mutations even when always allowed', async t => {
	const call: ToolCall = {
		id: 'external-write',
		function: {name: 'write_file', arguments: {path: resolve(process.cwd(), '../external.txt'), content: 'change'}},
	};
	const client = makeFakeClient({responses: [{choices: [{message: {role: 'assistant', content: '', tool_calls: [call]}}]}]});
	const toolManager = makeFakeToolManager({knownTools: new Set(['write_file']), needsApprovalByName: {write_file: false}});
	const outcome = await runPlainConversation({client, toolManager, systemMessage: SYSTEM, initialMessages: [USER], developmentMode: 'architect', nonInteractiveAlwaysAllow: ['write_file'], abortSignal: new AbortController().signal});
	t.is(outcome.kind, TOOL_APPROVAL_REQUIRED_KIND);
	t.is(outcome.toolCalls.length, 0);
	if (outcome.kind === TOOL_APPROVAL_REQUIRED_KIND) t.deepEqual(outcome.toolNames, ['write_file']);
});

// --- turn-end lifecycle hook ---

test.serial("a passing turn-end hook sees the files the prompt changed", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "nanocoder-plain-turn-end-"));
	const outFile = join(dir, "hook-output.txt");
	const previousHooks = getAppConfig().hooks;
	const previousOut = process.env.NANOCODER_TEST_HOOK_OUT;
	process.env.NANOCODER_TEST_HOOK_OUT = outFile;
	getAppConfig().hooks = {
		"turn-end": [
			{
				command: `node -e "require('node:fs').writeFileSync(process.env.NANOCODER_TEST_HOOK_OUT, process.env.NANOCODER_FILES_CHANGED_JSON)"`,
			},
		],
	};

	try {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: "",
								tool_calls: [
									{
										id: "write-1",
										function: {
											name: "write_file",
											arguments: { file_path: "src/a.ts", content: "x" },
										},
									},
								],
							},
						},
					],
				},
				{ choices: [{ message: { role: "assistant", content: "done" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager({
			knownTools: new Set(["write_file"]),
			needsApprovalByName: { write_file: false },
		});
		setToolRegistryGetter(() => ({
			write_file: (async () => "written") as ToolHandler,
		}));

		const outcome = await runPlainConversation({
			client,
			toolManager,
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 2, "a passing hook must not spend an extra turn");
		t.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), ["src/a.ts"]);
	} finally {
		getAppConfig().hooks = previousHooks;
		if (previousOut === undefined) {
			delete process.env.NANOCODER_TEST_HOOK_OUT;
		} else {
			process.env.NANOCODER_TEST_HOOK_OUT = previousOut;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test.serial("a failing turn-end hook is handed back to the model and capped", async (t) => {
	const previousHooks = getAppConfig().hooks;
	getAppConfig().hooks = {
		"turn-end": [
			{
				name: "tests",
				command: `node -e "console.log('2 tests failed');process.exit(1)"`,
			},
		],
	};

	try {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				{ choices: [{ message: { role: "assistant", content: "first" } }] },
				{ choices: [{ message: { role: "assistant", content: "second" } }] },
			],
			calls,
		);
		const toolManager = makeFakeToolManager();

		await withRetryLimit("maxMalformedRetries", 1, async () => {
			const outcome = await runPlainConversation({
				client,
				toolManager,
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
			});

			t.is(outcome.kind, "error");
			if (outcome.kind === "error") {
				t.regex(outcome.message, /turn-end hook failed 2 times/);
			}
			t.is(calls.length, 2, "one continuation, then the retry cap");

			const feedback = calls[1].messages.find(
				(message) =>
					message.role === "user" &&
					String(message.content).includes('<hook-output event="turn-end"'),
			);
			t.truthy(feedback, "the failure should reach the model");
			t.true(String(feedback?.content).includes("2 tests failed"));
		});
	} finally {
		getAppConfig().hooks = previousHooks;
	}
});

test.serial("aborting a turn-end hook starts no continuation", async (t) => {
	const previousHooks = getAppConfig().hooks;
	getAppConfig().hooks = {
		"turn-end": [{ command: `node -e "setTimeout(() => {}, 10000)"` }],
	};

	try {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[{ choices: [{ message: { role: "assistant", content: "done" } }] }],
			calls,
		);
		const controller = new AbortController();
		const abortTimer = setTimeout(() => controller.abort(), 50);
		const started = Date.now();
		try {
			const outcome = await runPlainConversation({
				client,
				toolManager: makeFakeToolManager(),
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: controller.signal,
			});
			t.true(Date.now() - started < 3_000, "Escape must not wait out the hook");
			t.is(outcome.kind, "success");
			t.is(calls.length, 1, "a cancelled turn must not get another model round");
		} finally {
			clearTimeout(abortTimer);
		}
	} finally {
		getAppConfig().hooks = previousHooks;
	}
});

test.serial("turn-end waits for JSON schema validation", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "nanocoder-plain-schema-hook-"));
	const outFile = join(dir, "hook-runs.txt");
	const previousHooks = getAppConfig().hooks;
	const previousOut = process.env.NANOCODER_TEST_HOOK_OUT;
	process.env.NANOCODER_TEST_HOOK_OUT = outFile;
	getAppConfig().hooks = {
		"turn-end": [
			{
				command: `node -e "require('node:fs').appendFileSync(process.env.NANOCODER_TEST_HOOK_OUT, 'x')"`,
			},
		],
	};

	try {
		const calls: RecordedCall[] = [];
		const client = makeRecordingClient(
			[
				{
					choices: [
						{ message: { role: "assistant", content: '{"verdict":"pass"}' } },
					],
				},
				{
					choices: [
						{
							message: {
								role: "assistant",
								content: '{"verdict":"pass","issues":[]}',
							},
						},
					],
				},
			],
			calls,
		);

		const outcome = await runPlainConversation({
			client,
			toolManager: makeFakeToolManager(),
			systemMessage: SYSTEM,
			initialMessages: [USER],
			developmentMode: "auto-accept",
			nonInteractiveAlwaysAllow: [],
			abortSignal: new AbortController().signal,
			jsonSchema: reviewSchema,
		});

		t.is(outcome.kind, "success");
		t.is(calls.length, 2, "the invalid answer is retried before turn-end");
		t.is(
			readFileSync(outFile, "utf8"),
			"x",
			"only the validated answer reaches turn-end",
		);
	} finally {
		getAppConfig().hooks = previousHooks;
		if (previousOut === undefined) {
			delete process.env.NANOCODER_TEST_HOOK_OUT;
		} else {
			process.env.NANOCODER_TEST_HOOK_OUT = previousOut;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test.serial(
	"a final-turn turn-end failure reports the hook error instead of continuing",
	async (t) => {
		const previousHooks = getAppConfig().hooks;
		const previousHeadless = getAppConfig().headless;
		getAppConfig().headless = { maxTurns: 1 };
		getAppConfig().hooks = {
			"turn-end": [
				{
					name: "tests",
					command: `node -e "console.log('2 tests failed');process.exit(1)"`,
				},
			],
		};

		try {
			const calls: RecordedCall[] = [];
			const client = makeRecordingClient(
				[{ choices: [{ message: { role: "assistant", content: "done" } }] }],
				calls,
			);

			const outcome = await runPlainConversation({
				client,
				toolManager: makeFakeToolManager(),
				systemMessage: SYSTEM,
				initialMessages: [USER],
				developmentMode: "auto-accept",
				nonInteractiveAlwaysAllow: [],
				abortSignal: new AbortController().signal,
			});

			t.is(outcome.kind, "error");
			if (outcome.kind === "error") {
				t.regex(outcome.message, /turn-end hook failed 1 time/);
				t.notRegex(outcome.message, /exceeded .* turns/);
			}
			t.is(calls.length, 1, "the final turn must not start a continuation");
		} finally {
			getAppConfig().hooks = previousHooks;
			getAppConfig().headless = previousHeadless;
		}
	},
);

test.serial("a scoped run refuses unapproved calls and carries on", async (t) => {
	setRestrictedScope(["src"]);
	t.teardown(() => setRestrictedScope(undefined));

	const call = (id: string, name: string): ToolCall => ({
		id,
		function: { name, arguments: {} },
	});
	const client = makeFakeClient({
		responses: [
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [call("1", "risky_tool"), call("2", "safe_tool")],
						},
					},
				],
			},
			{ choices: [{ message: { role: "assistant", content: "all done" } }] },
		],
	});
	const ran: string[] = [];
	const progress: PlainConversationProgress[] = [];
	setToolRegistryGetter(() => ({
		risky_tool: (async () => {
			ran.push("risky_tool");
			return "no";
		}) as ToolHandler,
		safe_tool: (async () => {
			ran.push("safe_tool");
			return "yes";
		}) as ToolHandler,
	}));

	const outcome = await runPlainConversation({
		client,
		toolManager: makeFakeToolManager({
			knownTools: new Set(["risky_tool", "safe_tool"]),
			needsApprovalByName: { risky_tool: true },
		}),
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		onProgress: event => progress.push(event),
	});

	t.is(outcome.kind, "success");
	t.deepEqual(ran, ["safe_tool"]);
	t.regex(outcome.toolCalls[0]?.error ?? "", /needs approval/);
	t.deepEqual(progress, [
		{ type: "model", step: 1 },
		{ type: "tool", name: "safe_tool" },
		{ type: "model", step: 2 },
	]);
});

// --- <think> blocks streamed as plain text ---

function makeThinkingClient(content: string): LLMClient {
	return {
		...makeFakeClient({ responses: [] }),
		chat: async (
			_messages: Message[],
			_tools: Record<string, AISDKCoreTool>,
			callbacks: { onToken?: (token: string) => void },
		) => {
			callbacks.onToken?.(content);
			return {
				choices: [{ message: { role: "assistant", content } }],
			} as LLMChatResponse;
		},
	} as unknown as LLMClient;
}

test.serial("think blocks are left out of the final text and history", async (t) => {
	const outcome = await runPlainConversation({
		client: makeThinkingClient("<think>hmm</think>All done."),
		toolManager: makeFakeToolManager(),
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		outputFormat: "json",
	});

	t.is(outcome.kind, "success");
	t.is(outcome.finalText, "All done.");
	t.is(outcome.messages?.at(-1)?.content, "All done.");
});

test.serial("json-schema: validates an answer that follows a think block", async (t) => {
	const outcome = await runPlainConversation({
		client: makeThinkingClient(
			'<think>x</think>{"verdict":"pass","issues":[]}',
		),
		toolManager: makeFakeToolManager(),
		systemMessage: SYSTEM,
		initialMessages: [USER],
		developmentMode: "auto-accept",
		nonInteractiveAlwaysAllow: [],
		abortSignal: new AbortController().signal,
		jsonSchema: reviewSchema,
	});

	t.is(outcome.kind, "success");
});
