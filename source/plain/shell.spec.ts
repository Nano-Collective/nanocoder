import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type ExecutionContext } from "ava";
import { clearAppConfig, reloadAppConfig } from "@/config/index";
import {
	describeProjectTrust,
	TRUST_FINGERPRINT_VERSION,
} from "@/config/trust/project-trust";
import {
	clearPendingHookContext,
	resetSessionStartHooks,
	SESSION_END_HOOK_HANDLER,
} from "@/services/lifecycle-hooks";
import { setToolRegistryGetter } from "@/message-handler";
import { setProjectRoot } from "@/services/session-cwd";
import type { HooksConfig } from "@/types/config";
import { TOOL_APPROVAL_REQUIRED_KIND } from "@/constants";
import { resetRunToolAccess, setRunToolAccess } from "@/tools/tool-access";
import type { ToolManager } from "@/tools/tool-manager";
import type { DevelopmentMode, LLMClient, Message } from "@/types/core";
import { notifyError, notifyWarning } from "@/components/message-queue";
import { ShutdownManager } from "@/utils/shutdown";
import { stripTurnContext } from "@/utils/turn-context";
import type { PlainConversationOutcome } from "./conversation.js";
import { type Session, SessionManager } from "@/session/session-manager";
import { runPlainShell } from "./shell.js";
import type { RunPlainShellDeps } from "./shell.js";

// Suppress ANSI so any incidental stderr writes stay readable if inspected.
process.env.NO_COLOR = "1";

const FAKE_CLIENT = {
	getProviderConfig: () => ({name: "test", type: "openai", models: [], config: {}}),
} as unknown as LLMClient;
const FAKE_TOOL_MANAGER = {
	getAvailableToolNames: () => [],
	getOfferedToolNames: () => [],
	getFilteredTools: () => ({}),
	hasTool: () => false,
	getToolEntry: () => undefined,
	getToolValidator: () => undefined,
	getKnownToolNames: () => [
		"read_file",
		"execute_bash",
		"search_file_contents",
	],
} as unknown as ToolManager;

interface CapturedShutdown {
	code: number | null;
}

function makeFakeShutdownManager(captured: CapturedShutdown) {
	return () => ({
		// runPlainShell registers its session-end lifecycle hook here; the fake
		// only has to accept the registration, never run it.
		register: () => undefined,
		unregister: () => undefined,
		gracefulShutdown: async (code: number) => {
			captured.code = code;
		},
	});
}

function makeFakeInitializePlain(
	overrides: Partial<{
		client: LLMClient;
		toolManager: ToolManager;
		provider: string;
		model: string;
	}> = {},
) {
	return async () => ({
		client: overrides.client ?? FAKE_CLIENT,
		toolManager: overrides.toolManager ?? FAKE_TOOL_MANAGER,
		provider: overrides.provider ?? "fake-provider",
		model: overrides.model ?? "fake-model",
	});
}

function makeFakeRunPlainConversation(outcome: PlainConversationOutcome) {
	return async () => outcome;
}

function capturingStdout(): { get: () => string; restore: () => void } {
	const original = process.stdout.write.bind(process.stdout);
	let buffer = "";
	// biome-ignore lint/suspicious/noExplicitAny: matching Node's overloaded write signature
	(process.stdout.write as any) = (chunk: any, ...rest: any[]) => {
		buffer += typeof chunk === "string" ? chunk : chunk.toString();
		return true;
	};
	return {
		get: () => buffer,
		restore: () => {
			process.stdout.write = original;
		},
	};
}

function capturingStderr(): { get: () => string; restore: () => void } {
	const original = process.stderr.write.bind(process.stderr);
	let buffer = "";
	// biome-ignore lint/suspicious/noExplicitAny: matching Node's overloaded write signature
	(process.stderr.write as any) = (chunk: any, ...rest: any[]) => {
		buffer += typeof chunk === "string" ? chunk : chunk.toString();
		return true;
	};
	return {
		get: () => buffer,
		restore: () => {
			process.stderr.write = original;
		},
	};
}

// Status/boot/error writes go through `@/plain/writer`, which wraps text in
// ANSI color codes whenever stdout looks like a TTY or FORCE_COLOR is set.
// Tests run under NO_COLOR=1 (set at the top of this file) specifically so
// `color()` is a no-op and these assertions can match plain substrings
// instead of fighting escape sequences.

function baseDeps(
	overrides: Partial<RunPlainShellDeps> = {},
): Partial<RunPlainShellDeps> {
	return {
		loadPreferences: () => ({ trustedDirectories: [] }) as never,
		savePreferences: () => undefined,
		artifacts: {
			cleanupStaleEphemeralSessions: async () => undefined,
			markEphemeralSession: async () => undefined,
			deleteSessionArtifacts: async () => undefined,
		},
		getShutdownManager: makeFakeShutdownManager({ code: null }),
		...overrides,
	};
}

test.serial("plain shell creates a session for artifact tools", async (t) => {
	const shutdown: CapturedShutdown = {code: null};
	const stdout = capturingStdout();
	let sessionId: string | undefined;
	let workingDirectory: string | undefined;
	try {
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "yolo",
			trustDirectory: true,
			outputFormat: "json",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: async options => {
					sessionId = options.sessionId;
					workingDirectory = options.workingDirectory;
					return {
						kind: "success",
						finalText: "done",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					};
				},
				getShutdownManager: makeFakeShutdownManager(shutdown),
			}),
		});
	} finally {
		stdout.restore();
	}

	t.regex(sessionId ?? "", /^[0-9a-f-]{36}$/);
	t.is(workingDirectory, process.cwd());
});

test.serial("plain shell asks initialization to start language servers", async (t) => {
	const shutdown: CapturedShutdown = {code: null};
	const stdout = capturingStdout();
	let startLanguageServers: boolean | undefined;
	const fakeInit = makeFakeInitializePlain();
	try {
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "yolo",
			trustDirectory: true,
			outputFormat: "json",
			deps: baseDeps({
				initializePlain: async options => {
					startLanguageServers = options?.startLanguageServers;
					return fakeInit();
				},
				runPlainConversation: makeFakeRunPlainConversation({
					kind: "success",
					finalText: "done",
					reasoning: null,
					steps: 1,
					toolCalls: [],
				}),
				getShutdownManager: makeFakeShutdownManager(shutdown),
			}),
		});
	} finally {
		stdout.restore();
	}

	t.true(startLanguageServers);
});

test.serial("a run aborted by a signal still reports and exits with its own code", async (t) => {
	// A real ShutdownManager, driven the way SIGTERM drives it: the signal
	// starts a clean shutdown (code 0) while the conversation is in flight, and
	// runPlainShell's handler aborts the run. The run's "error" report must
	// still be printed, and its exit code (1) must win over the signal's 0.
	const manager = new ShutdownManager({timeoutMs: 2000});
	const originalExit = process.exit;
	let exitCode: number | undefined;
	process.exit = ((code?: number) => {
		exitCode = code ?? 0;
	}) as typeof process.exit;
	const stdout = capturingStdout();
	let signalShutdown: Promise<void> = Promise.resolve();
	let deletes = 0;
	try {
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "yolo",
			trustDirectory: true,
			outputFormat: "json",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				// The run's own artifact cleanup is still on disk when the shutdown
				// handler's cleanup returns, as with real file I/O. The handler must
				// not let the process exit before the run has reported.
				artifacts: {
					cleanupStaleEphemeralSessions: async () => undefined,
					markEphemeralSession: async () => undefined,
					deleteSessionArtifacts: async () => {
						deletes++;
						if (deletes === 1) await new Promise(resolve => setTimeout(resolve, 50));
					},
				},
				runPlainConversation: async options => {
					// Let runPlainShell hold the conversation promise, as it does by
					// the time a real signal arrives.
					await new Promise<void>(resolve => setImmediate(resolve));
					signalShutdown = manager.gracefulShutdown(0);
					await new Promise<void>(resolve => {
						if (options.abortSignal.aborted) resolve();
						else options.abortSignal.addEventListener("abort", () => resolve(), {once: true});
					});
					return {
						kind: "error",
						message: "Aborted",
						finalText: "",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					};
				},
				getShutdownManager: () => manager,
			}),
		});
		await signalShutdown;
	} finally {
		stdout.restore();
		process.exit = originalExit;
		manager.reset();
	}

	const report = JSON.parse(stdout.get());
	t.is(report.kind, "error");
	t.is(report.message, "Aborted");
	t.is(report.exitCode, 1);
	t.is(exitCode, 1);
});

test.serial("plain shell marks and cleans its ephemeral artifact session", async (t) => {
	const shutdown: CapturedShutdown = {code: null};
	const stdout = capturingStdout();
	const calls: string[] = [];
	let conversationSessionId = "";
	try {
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "yolo",
			trustDirectory: true,
			outputFormat: "json",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: async options => {
					conversationSessionId = options.sessionId ?? "";
					return {
						kind: "success",
						finalText: "done",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					};
				},
				artifacts: {
					cleanupStaleEphemeralSessions: async () => {
						calls.push("sweep");
					},
					markEphemeralSession: async sessionId => {
						calls.push(`mark:${sessionId}`);
					},
					deleteSessionArtifacts: async sessionId => {
						calls.push(`delete:${sessionId}`);
					},
				},
				getShutdownManager: makeFakeShutdownManager(shutdown),
			}),
		});
	} finally {
		stdout.restore();
	}

	t.deepEqual(calls, [
		"sweep",
		`mark:${conversationSessionId}`,
		`delete:${conversationSessionId}`,
	]);
});

test.serial("saved plain run keeps its history and reports a reusable session id", async t => {
	const stdout = capturingStdout();
	let saved: Session | undefined;
	const calls: string[] = [];
	try {
		await runPlainShell({
			prompt: "first step",
			developmentMode: "yolo",
			trustDirectory: true,
			outputFormat: "json",
			saveSession: true,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: async options => ({
					kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: [],
					messages: [...options.initialMessages, {role: "assistant", content: "done"}],
				}),
				sessionManager: {
					initialize: async () => undefined,
					createSession: async data => {
						saved = {...data, id: data.id!, createdAt: new Date().toISOString(), lastAccessedAt: new Date().toISOString()};
						return saved;
					},
				} as SessionManager,
				artifacts: {
					cleanupStaleEphemeralSessions: async () => {calls.push("sweep");},
					markEphemeralSession: async () => {calls.push("mark");},
					deleteSessionArtifacts: async () => {calls.push("delete");},
				},
			}),
		});
		const report = JSON.parse(stdout.get());
		t.is(report.sessionId, saved?.id);
		t.deepEqual(saved?.messages.map(message => message.role), ["user", "assistant"]);
		t.deepEqual(calls, ["sweep"]);
	} finally {
		stdout.restore();
	}
});

test.serial("resumed plain run sends prior history and updates the same session", async t => {
	const stdout = capturingStdout();
	const original: Session = {
		id: "11111111-1111-4111-8111-111111111111", title: "Earlier work",
		createdAt: new Date().toISOString(), lastAccessedAt: new Date().toISOString(),
		messageCount: 2, provider: "old", model: "old", workingDirectory: process.cwd(),
		messages: [{role: "user", content: "first"}, {role: "assistant", content: "finding"}],
	};
	let saved: Session | undefined;
	let received: string[] = [];
	try {
		await runPlainShell({
			prompt: "next step", developmentMode: "yolo", trustDirectory: true,
			outputFormat: "json", resumeArg: original.id,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				resolveSession: async () => ({ok: true, session: original}),
				runPlainConversation: async options => {
					received = options.initialMessages.map(message => stripTurnContext(message.content));
					return {kind: "success", finalText: "done", reasoning: null, steps: 1,
						toolCalls: [], messages: [...options.initialMessages, {role: "assistant", content: "done"}]};
				},
				sessionManager: {
					initialize: async () => undefined,
					saveSession: async session => {saved = session;},
				} as SessionManager,
			}),
		});
		t.deepEqual(received.slice(0, 2), ["first", "finding"]);
		t.is(received[2], "next step");
		t.is(saved?.id, original.id);
		t.is(saved?.messageCount, 4);
		t.is(JSON.parse(stdout.get()).sessionId, original.id);
	} finally {
		stdout.restore();
	}
});

test.serial("--continue starts and saves a new session when none exists", async t => {
	const stdout = capturingStdout();
	let created = false;
	try {
		await runPlainShell({
			prompt: "first step", developmentMode: "yolo", trustDirectory: true,
			outputFormat: "json", continueRequested: true,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				resolveSession: async () => ({ok: false, reason: "empty", message: "No sessions found."}),
				runPlainConversation: makeFakeRunPlainConversation({
					kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: [],
				}),
				sessionManager: {
					initialize: async () => undefined,
					createSession: async data => {
						created = true;
						return {...data, id: data.id!, createdAt: "now", lastAccessedAt: "now"};
					},
				} as SessionManager,
			}),
		});
		t.true(created);
		t.is(JSON.parse(stdout.get()).kind, "success");
	} finally {
		stdout.restore();
	}
});

test.serial("--resume reports a missing session before running the conversation", async t => {
	const stdout = capturingStdout();
	let conversationCalled = false;
	try {
		await runPlainShell({
			prompt: "next step", developmentMode: "yolo", trustDirectory: true,
			outputFormat: "json", resumeArg: "last",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				resolveSession: async () => ({ok: false, reason: "empty", message: "No sessions found."}),
				runPlainConversation: async () => {
					conversationCalled = true;
					return {kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: []};
				},
				sessionManager: {initialize: async () => undefined} as SessionManager,
			}),
		});
		t.false(conversationCalled);
		t.is(JSON.parse(stdout.get()).exitCode, 1);
	} finally {
		stdout.restore();
	}
});

test.serial("saved run resumes through the real session store", async t => {
	const root = mkdtempSync(join(tmpdir(), "nanocoder-run-resume-"));
	const manager = new SessionManager(join(root, "sessions"));
	const seen: string[][] = [];
	const run = async (prompt: string, sessionOptions: {saveSession?: boolean; resumeArg?: string; continueRequested?: boolean}) => {
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt,
				developmentMode: "yolo", trustDirectory: true, outputFormat: "json",
				...sessionOptions,
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					sessionManager: manager,
					runPlainConversation: async options => {
						seen.push(options.initialMessages.map(message => stripTurnContext(message.content)));
						return {kind: "success", finalText: "done", reasoning: null, steps: 1,
							toolCalls: [], messages: [...options.initialMessages, {role: "assistant", content: "done"}]};
					},
				}),
			});
			return JSON.parse(stdout.get()) as {sessionId: string};
		} finally {
			stdout.restore();
		}
	};
	try {
		const first = await run("first step", {saveSession: true});
		const second = await run("second step", {resumeArg: first.sessionId});
		const third = await run("third step", {continueRequested: true});
		const stored = await manager.readSession(first.sessionId);
		t.is(second.sessionId, first.sessionId);
		t.is(third.sessionId, first.sessionId);
		t.deepEqual(seen[1], ["first step", "done", "second step"]);
		t.deepEqual(seen[2], ["first step", "done", "second step", "done", "third step"]);
		t.is(stored?.messageCount, 6);
		t.deepEqual(stored?.messages.map(message => message.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

/** Two `run --continue` overlap: the second starts and ends inside the first. */
async function overlappingRuns(
	duringSecond: (manager: SessionManager, id: string) => Promise<void>,
) {
	const root = mkdtempSync(join(tmpdir(), "nanocoder-run-overlap-"));
	const newManager = () => new SessionManager(join(root, "sessions"));
	const run = async (prompt: string, sessionOptions: {saveSession?: boolean; continueRequested?: boolean}, during?: (id: string) => Promise<void>) => {
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt, developmentMode: "yolo", trustDirectory: true, outputFormat: "json",
				...sessionOptions,
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					sessionManager: newManager(),
					runPlainConversation: async options => {
						await during?.(options.sessionId!);
						return {kind: "success", finalText: `answer to ${prompt}`, reasoning: null, steps: 1, toolCalls: [],
							messages: [...options.initialMessages, {role: "assistant", content: `answer to ${prompt}`}]};
					},
				}),
			});
			return JSON.parse(stdout.get()) as {sessionId: string; exitCode: number; finalText: string; warnings: string[]};
		} finally {
			stdout.restore();
		}
	};
	try {
		const first = await run("start", {saveSession: true});
		const report = await run("from B", {continueRequested: true}, async id => {
			const other = newManager();
			await other.initialize();
			await duringSecond(other, id);
		});
		const reader = newManager();
		await reader.initialize();
		const contents = async (id: string) => (await reader.readSession(id))?.messages.map(message => stripTurnContext(message.content));
		return {
			first, report,
			original: await contents(first.sessionId),
			own: await contents(report.sessionId),
		};
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
}

test.serial("a run that overlaps another one on the same session keeps both turns", async t => {
	const {first, report, original} = await overlappingRuns(async (manager, id) => {
		const session = (await manager.readSession(id))!;
		await manager.saveSession({...session, messages: [...session.messages, {role: "user", content: "from A"}, {role: "assistant", content: "answer to A"}]});
	});
	t.is(report.exitCode, 0);
	t.is(report.finalText, "answer to from B");
	t.is(report.sessionId, first.sessionId);
	t.true(report.warnings.some(warning => warning.includes("also continued by another process")));
	t.deepEqual(original, ["start", "answer to start", "from A", "answer to A", "from B", "answer to from B"]);
});

test.serial("a run whose session was rewritten meanwhile is saved as its own session", async t => {
	const {first, report, original, own} = await overlappingRuns(async (manager, id) => {
		await manager.saveSession({...(await manager.readSession(id))!, messages: [{role: "user", content: "a summary"}]});
	});
	t.is(report.exitCode, 0);
	t.not(report.sessionId, first.sessionId);
	t.true(report.warnings.some(warning => warning.includes(report.sessionId)));
	t.deepEqual(original, ["a summary"]);
	t.deepEqual(own, ["start", "answer to start", "from B", "answer to from B"]);
});

test.serial("--continue says so when the last session cannot be read", async t => {
	const stdout = capturingStdout();
	try {
		await runPlainShell({
			prompt: "next", developmentMode: "yolo", trustDirectory: true, outputFormat: "json",
			continueRequested: true,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				resolveSession: async () => ({ok: false, reason: "corrupt", message: "Session file is unreadable: /x.json"}),
				runPlainConversation: makeFakeRunPlainConversation({kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: []}),
				sessionManager: {initialize: async () => undefined, createSession: async (data: Session) => data} as unknown as SessionManager,
			}),
		});
		const report = JSON.parse(stdout.get());
		t.is(report.exitCode, 0);
		t.deepEqual(report.warnings, ["Session file is unreadable: /x.json. Starting a new session."]);
	} finally {
		stdout.restore();
	}
});

test.serial("--continue skips a newer TUI session and resumes the last run session", async t => {
	const root = mkdtempSync(join(tmpdir(), "nanocoder-run-source-"));
	const manager = new SessionManager(join(root, "sessions"));
	let received: Message[] = [];
	const run = async (prompt: string, sessionOptions: {saveSession?: boolean; continueRequested?: boolean}) => {
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt, developmentMode: "yolo", trustDirectory: true, outputFormat: "json",
				...sessionOptions,
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					sessionManager: manager,
					runPlainConversation: async options => {
						received = options.initialMessages;
						return {kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: [],
							messages: [...options.initialMessages, {role: "assistant", content: "done"}]};
					},
				}),
			});
			return JSON.parse(stdout.get()) as {sessionId: string};
		} finally {
			stdout.restore();
		}
	};
	try {
		const first = await run("first step", {saveSession: true});
		// A TUI chat in the same folder, used more recently than the run.
		const tui = await manager.createSession({
			title: "live chat", messageCount: 1, provider: "p", model: "m",
			workingDirectory: process.cwd(), messages: [{role: "user", content: "my chat"}],
		});
		await manager.saveSession({...(await manager.readSession(tui.id))!, lastAccessedAt: new Date(Date.now() + 60_000).toISOString()});

		const second = await run("second step", {continueRequested: true});
		t.is(second.sessionId, first.sessionId);
		t.false(received.some(message => message.content === "my chat"));
		t.is((await manager.readSession(tui.id))?.messages.length, 1);
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

test.serial("an ephemeral run leaves sessionId out of its JSON report", async t => {
	const stdout = capturingStdout();
	try {
		await runPlainShell({
			prompt: "one-off", developmentMode: "yolo", trustDirectory: true, outputFormat: "json",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: makeFakeRunPlainConversation({
					kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: [],
				}),
			}),
		});
		const report = JSON.parse(stdout.get());
		t.is(report.kind, "success");
		t.false("sessionId" in report);
	} finally {
		stdout.restore();
	}
});

test.serial("a run whose session fails to save leaves sessionId out of its JSON report", async t => {
	const stdout = capturingStdout();
	try {
		await runPlainShell({
			prompt: "first step", developmentMode: "yolo", trustDirectory: true,
			outputFormat: "json", saveSession: true,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: makeFakeRunPlainConversation({
					kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: [],
				}),
				sessionManager: {
					initialize: async () => undefined,
					createSession: async () => {throw new Error("disk full");},
				} as unknown as SessionManager,
			}),
		});
		const report = JSON.parse(stdout.get());
		t.is(report.kind, "error");
		t.regex(report.message, /Failed to save session: .*disk full/);
		t.false("sessionId" in report);
	} finally {
		stdout.restore();
	}
});

test.serial("resuming a session from another directory warns and moves it here", async t => {
	const stdout = capturingStdout();
	let saved: Session | undefined;
	const elsewhere: Session = {
		id: "33333333-3333-4333-8333-333333333333", title: "Other project",
		createdAt: new Date().toISOString(), lastAccessedAt: new Date().toISOString(),
		messageCount: 1, provider: "old", model: "old", workingDirectory: "/somewhere/else",
		messages: [{role: "user", content: "earlier"}], source: "run",
	};
	try {
		await runPlainShell({
			prompt: "next step", developmentMode: "yolo", trustDirectory: true,
			outputFormat: "json", resumeArg: elsewhere.id,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				resolveSession: async () => ({ok: true, session: elsewhere}),
				runPlainConversation: makeFakeRunPlainConversation({
					kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: [],
				}),
				sessionManager: {
					initialize: async () => undefined,
					saveSession: async session => {saved = session;},
				} as unknown as SessionManager,
			}),
		});
		const report = JSON.parse(stdout.get());
		t.true(report.warnings.some((w: string) => w.includes("/somewhere/else")));
		t.is(saved?.workingDirectory, process.cwd());
		t.is(report.sessionId, elsewhere.id);
	} finally {
		stdout.restore();
	}
});

test.serial("resuming a session from this directory does not warn", async t => {
	const stdout = capturingStdout();
	const here: Session = {
		id: "44444444-4444-4444-8444-444444444444", title: "Here",
		createdAt: new Date().toISOString(), lastAccessedAt: new Date().toISOString(),
		messageCount: 1, provider: "old", model: "old", workingDirectory: process.cwd(),
		messages: [{role: "user", content: "earlier"}], source: "run",
	};
	try {
		await runPlainShell({
			prompt: "next step", developmentMode: "yolo", trustDirectory: true,
			outputFormat: "json", resumeArg: here.id,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				resolveSession: async () => ({ok: true, session: here}),
				runPlainConversation: makeFakeRunPlainConversation({
					kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: [],
				}),
				sessionManager: {initialize: async () => undefined, saveSession: async () => undefined} as unknown as SessionManager,
			}),
		});
		t.deepEqual(JSON.parse(stdout.get()).warnings, []);
	} finally {
		stdout.restore();
	}
});

test.serial("a run stopped for approval resumes with its held tool call answered", async t => {
	const root = mkdtempSync(join(tmpdir(), "nanocoder-run-approval-"));
	const manager = new SessionManager(join(root, "sessions"));
	const seen: Message[][] = [];
	const heldCall = {id: "call-held", function: {name: "execute_bash", arguments: {command: "rm -rf build"}}};
	const run = async (prompt: string, sessionOptions: {saveSession?: boolean; continueRequested?: boolean}, stopForApproval: boolean) => {
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt,
				developmentMode: "normal", trustDirectory: true, outputFormat: "json",
				...sessionOptions,
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					sessionManager: manager,
					runPlainConversation: async options => {
						seen.push(options.initialMessages);
						// The engine appends the assistant's tool calls before the
						// approval gate stops the run, so the held call has no result.
						return stopForApproval
							? {kind: TOOL_APPROVAL_REQUIRED_KIND, toolNames: ["execute_bash"], autoAcceptWouldRun: false,
								finalText: "", reasoning: null, steps: 1, toolCalls: [],
								messages: [...options.initialMessages, {role: "assistant", content: "", tool_calls: [heldCall]}]}
							: {kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: [],
								messages: [...options.initialMessages, {role: "assistant", content: "done"}]};
					},
				}),
			});
			return JSON.parse(stdout.get()) as {sessionId: string; exitCode: number};
		} finally {
			stdout.restore();
		}
	};
	try {
		const first = await run("clean the build", {saveSession: true}, true);
		t.is(first.exitCode, 2);
		const stored = await manager.readSession(first.sessionId);
		t.deepEqual(stored?.messages.map(message => message.role), ["user", "assistant", "tool"]);
		t.is(stored?.messages[2].tool_call_id, "call-held");

		await run("ok, go ahead", {continueRequested: true}, false);
		const resumed = seen[1];
		t.deepEqual(resumed.map(message => message.role), ["user", "assistant", "tool", "user"]);
		t.is(resumed[2].tool_call_id, "call-held");
		t.regex(String(resumed[2].content), /^Error:/);
		t.is(stripTurnContext(resumed[3].content), "ok, go ahead");
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

test.serial("resuming a session that ends on unanswered tool calls answers them first", async t => {
	const stdout = capturingStdout();
	let received: Message[] = [];
	const interrupted: Session = {
		id: "22222222-2222-4222-8222-222222222222", title: "Interrupted",
		createdAt: new Date().toISOString(), lastAccessedAt: new Date().toISOString(),
		messageCount: 2, provider: "old", model: "old", workingDirectory: process.cwd(),
		messages: [
			{role: "user", content: "read it"},
			{role: "assistant", content: "", tool_calls: [{id: "call-open", function: {name: "read_file", arguments: {path: "a.ts"}}}]},
		],
	};
	try {
		await runPlainShell({
			prompt: "next step", developmentMode: "yolo", trustDirectory: true,
			outputFormat: "json", resumeArg: interrupted.id,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				resolveSession: async () => ({ok: true, session: interrupted}),
				runPlainConversation: async options => {
					received = options.initialMessages;
					return {kind: "success", finalText: "done", reasoning: null, steps: 1, toolCalls: []};
				},
				sessionManager: {initialize: async () => undefined, saveSession: async () => undefined} as unknown as SessionManager,
			}),
		});
		t.deepEqual(received.map(message => message.role), ["user", "assistant", "tool", "user"]);
		t.is(received[2].tool_call_id, "call-open");
	} finally {
		stdout.restore();
	}
});

test.serial("plain shell reports a conversation that throws and still cleans its ephemeral session", async (t) => {
	const shutdown: CapturedShutdown = {code: null};
	const stdout = capturingStdout();
	let markedSessionId = "";
	let deletedSessionId = "";
	try {
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "yolo",
			trustDirectory: true,
			outputFormat: "json",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: async () => {
					throw new Error("conversation failed");
				},
				artifacts: {
					cleanupStaleEphemeralSessions: async () => undefined,
					markEphemeralSession: async sessionId => {
						markedSessionId = sessionId;
					},
					deleteSessionArtifacts: async sessionId => {
						deletedSessionId = sessionId;
					},
				},
				getShutdownManager: makeFakeShutdownManager(shutdown),
			}),
		});
	} finally {
		stdout.restore();
	}

	// The throw is reported like any other error and exits through graceful
	// shutdown (which runs session-end), instead of escaping to the CLI.
	const report = JSON.parse(stdout.get());
	t.is(report.kind, "error");
	t.is(report.exitCode, 1);
	t.is(report.message, "conversation failed");
	t.is(shutdown.code, 1);
	t.regex(markedSessionId, /^[0-9a-f-]{36}$/);
	t.is(deletedSessionId, markedSessionId);
});

test.serial(
	"--json success outcome emits a well-formed report with exit code 0",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "success",
						finalText: "all done",
						reasoning: null,
						toolCalls: [],
						steps: 3,
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "success");
		t.is(report.exitCode, 0);
		t.is(report.finalText, "all done");
		t.deepEqual(report.toolCalls, []);
		t.is(report.steps, 3);
		t.deepEqual(report.filesChanged, []);
		t.is(report.usage, undefined);
		t.is(shutdown.code, 0);
	},
);

test.serial(
	"--allowed-tools with an unknown name fails the run before the conversation",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		let conversationRan = false;
		try {
			setRunToolAccess({allowed: ["reed_file"], disallowed: []});
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: async () => {
						conversationRan = true;
						return {
							kind: "success",
							finalText: "should not run",
							reasoning: null,
							toolCalls: [],
							steps: 0,
						};
					},
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			resetRunToolAccess();
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "error");
		t.is(report.exitCode, 1);
		t.true(report.message.includes("reed_file"));
		t.true(report.message.includes("read_file"), "lists the valid tools");
		t.false(conversationRan, "no model call with an unknown filter");
		t.is(shutdown.code, 1);
	},
);

test.serial("the plain boot line names the run tool filter", async (t) => {
	const shutdown: CapturedShutdown = { code: null };
	const stderr = capturingStderr();
	try {
		setRunToolAccess({
			allowed: ["read_file", "search_*"],
			disallowed: ["execute_bash"],
		});
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "auto-accept",
			trustDirectory: true,
			outputFormat: "text",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: makeFakeRunPlainConversation({
					kind: "success",
					finalText: "done",
					reasoning: null,
					toolCalls: [],
					steps: 1,
				}),
				getShutdownManager: makeFakeShutdownManager(shutdown),
			}),
		});
	} finally {
		stderr.restore();
		resetRunToolAccess();
	}

	t.true(
		stderr.get().includes("Tools: only read_file, search_* (blocked: execute_bash)"),
	);
	t.is(shutdown.code, 0);
});

test.serial("the JSON report carries the run tool filter", async (t) => {
	const shutdown: CapturedShutdown = { code: null };
	const stdout = capturingStdout();
	try {
		setRunToolAccess({allowed: ["read_file"], disallowed: []});
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "auto-accept",
			trustDirectory: true,
			outputFormat: "json",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: makeFakeRunPlainConversation({
					kind: "success",
					finalText: "done",
					reasoning: null,
					toolCalls: [],
					steps: 1,
				}),
				getShutdownManager: makeFakeShutdownManager(shutdown),
			}),
		});
	} finally {
		stdout.restore();
		resetRunToolAccess();
	}

	const report = JSON.parse(stdout.get());
	t.deepEqual(report.toolAccess, {allowed: ["read_file"], disallowed: []});
});

test.serial(
	"--json success outcome includes usage block when present in conversation outcome",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "success",
						finalText: "all done",
						reasoning: null,
						steps: 1,
						toolCalls: [],
						usage: {
							inputTokens: 500,
							outputTokens: 100,
							totalTokens: 600,
						},
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "success");
		t.is(report.exitCode, 0);
		t.deepEqual(report.usage, {
			inputTokens: 500,
			outputTokens: 100,
			totalTokens: 600,
		});
		t.is(shutdown.code, 0);
	},
);

test.serial(
	"--json error outcome emits exit code 1 and includes the message",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "error",
						message: "model exploded",
						finalText: "",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "error");
		t.is(report.exitCode, 1);
		t.is(report.message, "model exploded");
		t.is(shutdown.code, 1);
	},
);

test.serial(
	"--json tool-approval-required outcome emits exit code 2, toolNames and autoAcceptWouldRun",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: TOOL_APPROVAL_REQUIRED_KIND,
						toolNames: ["risky_tool"],
						autoAcceptWouldRun: false,
						finalText: "",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, TOOL_APPROVAL_REQUIRED_KIND);
		t.is(report.exitCode, 2);
		t.deepEqual(report.toolNames, ["risky_tool"]);
		t.is(report.autoAcceptWouldRun, false);
		t.is(shutdown.code, 2);
	},
);

test.serial(
	"filesChanged collects paths only from successful mutating tool calls, deduped",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt: "edit some files",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "success",
						finalText: "edited",
						reasoning: null,
						steps: 1,
						toolCalls: [
							{
								name: "write_file",
								arguments: { path: "/repo/a.ts" },
								result: "ok",
								error: null,
							},
							{
								// Same path written twice — should be deduped.
								name: "diff_edit",
								arguments: { path: "/repo/a.ts" },
								result: "ok",
								error: null,
							},
							{
								// write_file accepts file_path as a legacy alias.
								name: "write_file",
								arguments: { file_path: "/repo/b.ts" },
								result: "ok",
								error: null,
							},
							{
								// Non-mutating tool: should not contribute a path.
								name: "read_file",
								arguments: { path: "/repo/c.ts" },
								result: "contents",
								error: null,
							},
							{
								// Mutating tool that failed: its result/error still pass
								// through, but it changed nothing, so no file.
								name: "string_replace",
								arguments: { path: "/repo/d.ts" },
								result: null,
								error: "failed to apply patch",
							},
							{
								// file_op is a file tool too: a move changes both ends.
								name: "file_op",
								arguments: {
									operation: "move",
									path: "/repo/e.ts",
									destination: "/repo/f.ts",
								},
								result: "File moved",
								error: null,
							},
							{
								// A relative path above the cwd the tool accepted is
								// still a changed file, not dropped.
								name: "write_file",
								arguments: { path: "../sibling/g.ts" },
								result: "ok",
								error: null,
							},
						],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "success");
		t.deepEqual(
			new Set(report.filesChanged),
			new Set([
				"/repo/a.ts",
				"/repo/b.ts",
				"/repo/e.ts",
				"/repo/f.ts",
				"../sibling/g.ts",
			]),
		);
		t.is(report.filesChanged.length, 5);

		const failedCall = report.toolCalls.find(
			(tc: { name: string }) => tc.name === "string_replace",
		);
		t.is(failedCall.result, null);
		t.is(failedCall.error, "failed to apply patch");
	},
);

/**
 * The two bypasses last different lengths of time: the flag covers one run,
 * the variable saves the directory as trusted (see the persistence test
 * below). The message has to say so, or a CI job exporting the variable
 * "for this run" trusts every checkout it touches.
 */
function assertTrustBypassWording(
	t: ExecutionContext,
	message: string,
): void {
	t.true(
		message.includes("--trust-directory to bypass the disclaimer for this run only"),
		message,
	);
	t.true(
		message.includes(
			"NANOCODER_TRUST_DIRECTORY=1 to trust this directory permanently",
		),
		message,
	);
	// "for this run" belongs to the flag alone: it appears once, before the
	// variable is mentioned, however the sentences around it are split.
	const perRun = [...message.matchAll(/for this run/gi)];
	t.is(perRun.length, 1, message);
	t.true(
		(perRun[0]?.index ?? -1) < message.indexOf("NANOCODER_TRUST_DIRECTORY=1"),
		message,
	);
}

test.serial(
	"untrusted directory short-circuits with exit code 1 and no initializePlain call",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		let initCalled = false;
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: false,
				outputFormat: "json",
				deps: baseDeps({
					loadPreferences: () => ({ trustedDirectories: [] }) as never,
					initializePlain: async () => {
						initCalled = true;
						return makeFakeInitializePlain()();
					},
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			delete process.env.NANOCODER_TRUST_DIRECTORY;
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "error");
		t.is(report.exitCode, 1);
		t.regex(report.message, /not trusted/i);
		assertTrustBypassWording(t, report.message);
		t.is(report.steps, 0);
		t.is(shutdown.code, 1);
		t.false(
			initCalled,
			"an untrusted directory must short-circuit before init",
		);
	},
);

test.serial(
	"a directory already in trustedDirectories is treated as trusted",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		const cwd = process.cwd();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: false,
				outputFormat: "json",
				deps: baseDeps({
					loadPreferences: () =>
						({
							trustedDirectories: [
								{
									path: cwd,
									fingerprint: describeProjectTrust(cwd).fingerprint,
									fingerprintVersion: TRUST_FINGERPRINT_VERSION,
								},
							],
						}) as never,
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "success",
						finalText: "trusted via preferences",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "success");
		t.is(shutdown.code, 0);
	},
);

test.serial(
	"NANOCODER_TRUST_DIRECTORY=1 trusts the cwd and persists it via savePreferences",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		let savedWith: {
			trustedDirectories?: Array<
				string | {path: string; fingerprint: string}
			>;
		} | null = null;
		process.env.NANOCODER_TRUST_DIRECTORY = "1";
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: false,
				outputFormat: "json",
				deps: baseDeps({
					loadPreferences: () => ({ trustedDirectories: [] }) as never,
					savePreferences: (prefs) => {
						savedWith = prefs as {
							trustedDirectories?: Array<
								string | {path: string; fingerprint: string}
							>;
						};
					},
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "success",
						finalText: "trusted via env var",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			delete process.env.NANOCODER_TRUST_DIRECTORY;
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "success");
		t.is(shutdown.code, 0);
		t.truthy(savedWith);
		t.deepEqual(savedWith?.trustedDirectories, [
			{
				path: process.cwd(),
				fingerprint: describeProjectTrust(process.cwd()).fingerprint,
				fingerprintVersion: TRUST_FINGERPRINT_VERSION,
			},
		]);
	},
);

test.serial(
	'initializePlain failure is reported as a kind:"error" exit-1 report',
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: async () => {
						throw new Error("no provider configured");
					},
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
		}

		const report = JSON.parse(stdout.get());
		t.is(report.kind, "error");
		t.is(report.exitCode, 1);
		t.regex(report.message, /no provider configured/);
		t.is(shutdown.code, 1);
	},
);

test.serial(
	'text schema outcome prints only the structured document to stdout',
	async t => {
		const shutdown: CapturedShutdown = {code: null};
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		try {
			await runPlainShell({
				prompt: 'classify this',
				developmentMode: 'auto-accept',
				trustDirectory: true,
				outputFormat: 'text',
				jsonSchema: {type: 'object'},
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: 'success',
						finalText: '{\n  "label": "bug"\n}',
						structured: {label: 'bug'},
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		t.deepEqual(JSON.parse(stdout.get()), {label: 'bug'});
		t.true(stdout.get().endsWith('\n'));
		t.is(stdout.get().trim().split('\n').length, 3);
		t.is(shutdown.code, 0);
		t.regex(stderr.get(), /done/);
	},
);

test.serial(
	'--json schema outcome includes the structured key in the report',
	async t => {
		const shutdown: CapturedShutdown = {code: null};
		const stdout = capturingStdout();
		try {
			await runPlainShell({
				prompt: 'classify this',
				developmentMode: 'auto-accept',
				trustDirectory: true,
				outputFormat: 'json',
				jsonSchema: {type: 'object'},
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: 'success',
						finalText: '{\n  "label": "bug"\n}',
						structured: {label: 'bug'},
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
		}

		const report = JSON.parse(stdout.get());
		t.deepEqual(report.structured, {label: 'bug'});
		t.is(report.finalText, '{\n  "label": "bug"\n}');
		t.is(shutdown.code, 0);
	},
);

// --- Text mode (outputFormat: 'text') ---
//
// Unlike --json, text mode writes status/boot/error/"done" lines to stderr
// via @/plain/writer and exits through shutdown(), not emitJsonReport(). No
// JSON is ever written to stdout in this mode.

test.serial(
	'text success outcome writes boot info and "done" to stderr',
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "text",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain({
						provider: "acme-provider",
						model: "acme-model",
					}),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "success",
						finalText: "all done",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		// Text mode never writes a JSON report to stdout — only the EOL writeLine()
		// calls around the conversation, plus whatever runPlainConversation itself
		// streamed (nothing here, since it's stubbed).
		t.false(stdout.get().includes('"kind"'));
		t.regex(stderr.get(), /acme-provider/);
		t.regex(stderr.get(), /acme-model/);
		t.regex(stderr.get(), /done/);
		t.is(shutdown.code, 0);
	},
);

test.serial(
	"plain mode appends the persisted plan to the system prompt",
	async (t) => {
		const shutdown: CapturedShutdown = {code: null};
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		let systemContent = "";
		try {
			await runPlainShell({
				prompt: "continue the plan",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "text",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: async (options) => {
						systemContent = String(options.systemMessage.content);
						return {
							kind: "success",
							finalText: "all done",
							reasoning: null,
							steps: 1,
							toolCalls: [],
						};
					},
					getShutdownManager: makeFakeShutdownManager(shutdown),
					appendActivePlanContext: async (systemPrompt) =>
						`${systemPrompt}\n\n## ACTIVE PLAN (persisted)\n\n- api`,
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		t.true(systemContent.includes("## ACTIVE PLAN (persisted)"));
		t.is(shutdown.code, 0);
	},
);

test.serial(
	"text mode recalls relevant project memories and surfaces the count on stderr",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		const calls: Array<{ query: string }> = [];
		try {
			await runPlainShell({
				prompt: "refactor the auth module",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "text",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "success",
						finalText: "all done",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
					buildProjectContextSection: async (query) => {
						calls.push({ query });
						return {
							content: "## Project Context\n\n- Auth uses Clerk.",
							memoryCount: 2,
						};
					},
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		t.is(calls.length, 1);
		t.is(calls[0]?.query, "refactor the auth module");
		t.regex(stderr.get(), /Recalling 2 project memories\.\.\./);
		t.is(shutdown.code, 0);
	},
);

test.serial(
	"text mode stays silent when no relevant memories are recalled",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "text",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "success",
						finalText: "all done",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
					buildProjectContextSection: async () => ({
						content: "",
						memoryCount: 0,
					}),
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		t.false(stderr.get().includes("Recalling"));
		t.is(shutdown.code, 0);
	},
);

test.serial(
	"text error outcome writes the error message to stderr with exit code 1",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "text",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: makeFakeRunPlainConversation({
						kind: "error",
						message: "model exploded",
						finalText: "",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		t.regex(stderr.get(), /model exploded/);
		t.is(shutdown.code, 1);
	},
);

async function runTextApprovalRequired(
	developmentMode: DevelopmentMode,
	toolNames: string[],
	autoAcceptWouldRun: boolean,
): Promise<{ stderr: string; code: number | null }> {
	const shutdown: CapturedShutdown = { code: null };
	const stdout = capturingStdout();
	const stderr = capturingStderr();
	try {
		await runPlainShell({
			prompt: "do the thing",
			developmentMode,
			trustDirectory: true,
			outputFormat: "text",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: makeFakeRunPlainConversation({
					kind: TOOL_APPROVAL_REQUIRED_KIND,
					toolNames,
					autoAcceptWouldRun,
					finalText: "",
					reasoning: null,
					steps: 1,
					toolCalls: [],
				}),
				getShutdownManager: makeFakeShutdownManager(shutdown),
			}),
		});
	} finally {
		stdout.restore();
		stderr.restore();
	}
	return { stderr: stderr.get(), code: shutdown.code };
}

test.serial(
	"text tool-approval-required outcome writes guidance to stderr with exit code 2",
	async (t) => {
		const { stderr, code } = await runTextApprovalRequired(
			"normal",
			["risky_tool"],
			true,
		);

		t.regex(stderr, /Tool approval required for: risky_tool/);
		t.regex(stderr, /--mode auto-accept or --mode yolo/);
		t.is(code, 2);
	},
);

test.serial(
	"text tool-approval-required in auto-accept does not suggest --mode auto-accept",
	async (t) => {
		const { stderr, code } = await runTextApprovalRequired(
			"auto-accept",
			["execute_bash"],
			false,
		);

		t.regex(stderr, /Tool approval required for: execute_bash/);
		t.false(stderr.includes("--mode auto-accept"));
		t.regex(stderr, /--mode yolo/);
		t.is(code, 2);
	},
);

test.serial(
	"text tool-approval-required shows alwaysAllow nested under nanocoder",
	async (t) => {
		const { stderr } = await runTextApprovalRequired(
			"auto-accept",
			["execute_bash", "file_op", "execute_bash"],
			false,
		);

		t.true(
			stderr.includes(
				'{"nanocoder": {"alwaysAllow": ["execute_bash", "file_op"]}}',
			),
		);
		t.regex(stderr, /Tool approval required for: execute_bash, file_op\./);
	},
);

test.serial(
	"text tool-approval-required does not offer alwaysAllow where architect ignores it",
	async (t) => {
		const { stderr } = await runTextApprovalRequired(
			"architect",
			["write_file"],
			true,
		);

		t.regex(stderr, /Re-run with --mode auto-accept or --mode yolo\.$/m);
		t.false(stderr.includes("alwaysAllow"));
	},
);

test.serial(
	"text mode: untrusted directory writes the trust message to stderr with exit code 1",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		let initCalled = false;
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: false,
				outputFormat: "text",
				deps: baseDeps({
					loadPreferences: () => ({ trustedDirectories: [] }) as never,
					initializePlain: async () => {
						initCalled = true;
						return makeFakeInitializePlain()();
					},
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		t.regex(stderr.get(), /not trusted/i);
		assertTrustBypassWording(t, stderr.get());
		t.is(shutdown.code, 1);
		t.false(initCalled);
	},
);

test.serial(
	"text mode: initializePlain failure writes the formatted error to stderr with exit code 1",
	async (t) => {
		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		try {
			await runPlainShell({
				prompt: "do the thing",
				developmentMode: "auto-accept",
				trustDirectory: true,
				outputFormat: "text",
				deps: baseDeps({
					initializePlain: async () => {
						throw new Error("no provider configured");
					},
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		t.regex(stderr.get(), /no provider configured/);
		t.is(shutdown.code, 1);
	},
);

// ---------------------------------------------------------------------------
// Lifecycle hooks in the headless shell.
//
// `run` / --plain is a session too, so it fires session-start, session-end and
// user-prompt-submit. None of that is exercised by the TUI's tests, and a veto
// here has to stop the run before any model call rather than after one.
// ---------------------------------------------------------------------------

const HOOK_DIR = join(tmpdir(), `nanocoder-plain-hooks-${Date.now()}`);

function withPlainHooks(hooks: HooksConfig): void {
	writeFileSync(
		join(HOOK_DIR, "agents.config.json"),
		JSON.stringify({ nanocoder: { hooks } }),
		"utf-8",
	);
	reloadAppConfig();
}

// Portable hook bodies: `sh -c` on POSIX, `cmd /c` on Windows.
const hookNode = (script: string) => `node -e "${script}"`;

test.serial(
	"plain shell prepends session-start hook output to the prompt",
	async (t) => {
		const previousCwd = process.cwd();
		const previousConfigDir = process.env.NANOCODER_CONFIG_DIR;
		mkdirSync(HOOK_DIR, { recursive: true });
		process.env.NANOCODER_CONFIG_DIR = join(HOOK_DIR, "no-global-config");
		process.chdir(HOOK_DIR);
		setProjectRoot(HOOK_DIR);
		clearPendingHookContext();
		resetSessionStartHooks();

		const stdout = capturingStdout();
		let firstUserMessage = "";
		try {
			withPlainHooks({
				"session-start": [{ command: hookNode("console.log('branch: main')") }],
			});
			await runPlainShell({
				prompt: "what changed?",
				developmentMode: "yolo",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: async (options) => {
						firstUserMessage = String(
							options.initialMessages.find((m) => m.role === "user")?.content ?? "",
						);
						return {
							kind: "success",
							finalText: "done",
							reasoning: null,
							steps: 1,
							toolCalls: [],
						};
					},
					getShutdownManager: makeFakeShutdownManager({ code: null }),
				}),
			});
		} finally {
			stdout.restore();
			process.chdir(previousCwd);
			if (previousConfigDir === undefined) {
				delete process.env.NANOCODER_CONFIG_DIR;
			} else {
				process.env.NANOCODER_CONFIG_DIR = previousConfigDir;
			}
			setProjectRoot(previousCwd);
			clearAppConfig();
			clearPendingHookContext();
			resetSessionStartHooks();
		}

		t.true(
			firstUserMessage.startsWith(
				"<hook-context>\nbranch: main\n</hook-context>\n\n",
			),
			`expected the hook context in front of the prompt, got: ${firstUserMessage}`,
		);
		t.true(stripTurnContext(firstUserMessage).endsWith("what changed?"));
	},
);

test.serial(
	"a user-prompt-submit veto stops the run before any model call",
	async (t) => {
		const previousCwd = process.cwd();
		const previousConfigDir = process.env.NANOCODER_CONFIG_DIR;
		mkdirSync(HOOK_DIR, { recursive: true });
		process.env.NANOCODER_CONFIG_DIR = join(HOOK_DIR, "no-global-config");
		process.chdir(HOOK_DIR);
		setProjectRoot(HOOK_DIR);
		clearPendingHookContext();
		resetSessionStartHooks();

		const shutdown: CapturedShutdown = { code: null };
		const stdout = capturingStdout();
		let conversationRan = false;
		try {
			withPlainHooks({
				"user-prompt-submit": [
					{
						name: "guard",
						command: hookNode("console.log('not on a Friday');process.exit(1)"),
					},
				],
			});
			await runPlainShell({
				prompt: "ship it",
				developmentMode: "yolo",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: makeFakeInitializePlain(),
					runPlainConversation: async () => {
						conversationRan = true;
						return {
							kind: "success",
							finalText: "done",
							reasoning: null,
							steps: 1,
							toolCalls: [],
						};
					},
					getShutdownManager: makeFakeShutdownManager(shutdown),
				}),
			});
		} finally {
			stdout.restore();
			process.chdir(previousCwd);
			if (previousConfigDir === undefined) {
				delete process.env.NANOCODER_CONFIG_DIR;
			} else {
				process.env.NANOCODER_CONFIG_DIR = previousConfigDir;
			}
			setProjectRoot(previousCwd);
			clearAppConfig();
			clearPendingHookContext();
			resetSessionStartHooks();
		}

		t.false(conversationRan, "the model must never be reached");
		t.is(shutdown.code, 1, "and the run exits non-zero");
		t.true(
			stdout.get().includes("not on a Friday"),
			"the hook's reason is reported",
		);
	},
);

test.serial("plain shell registers a session-end hook handler", async (t) => {
	const registered: string[] = [];
	const stdout = capturingStdout();
	try {
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "yolo",
			trustDirectory: true,
			outputFormat: "json",
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain(),
				runPlainConversation: async () => ({
					kind: "success",
					finalText: "done",
					reasoning: null,
					steps: 1,
					toolCalls: [],
				}),
				getShutdownManager: () =>
					({
						register: (handler: { name: string }) => {
							registered.push(handler.name);
						},
						unregister: () => undefined,
						gracefulShutdown: async () => undefined,
					}) as never,
			}),
		});
	} finally {
		stdout.restore();
	}

	t.true(
		registered.includes(SESSION_END_HOOK_HANDLER),
		`session-end must be registered for every exit path, got: ${registered.join(", ")}`,
	);
});

// ---------------------------------------------------------------------------
// Provider failure after a tool ran
//
// client.chat rejects on an HTTP error or a dropped connection. The run still
// has to print its report, with the tool call that already ran, exit 1, and
// go through graceful shutdown so session-end fires.
// ---------------------------------------------------------------------------

// Runs its registered handlers like the real shutdown manager, so a test can
// see the session-end hook fire.
function makeRunningShutdownManager(captured: CapturedShutdown) {
	const handlers = new Map<
		string,
		{ name: string; priority: number; handler: () => Promise<void> }
	>();
	return () => ({
		register: (entry: {
			name: string;
			priority: number;
			handler: () => Promise<void>;
		}) => {
			handlers.set(entry.name, entry);
		},
		unregister: (name: string) => {
			handlers.delete(name);
		},
		gracefulShutdown: async (code: number) => {
			captured.code = code;
			const sorted = [...handlers.values()].sort(
				(a, b) => a.priority - b.priority,
			);
			for (const entry of sorted) {
				await entry.handler();
			}
		},
	});
}

async function runShellWithFailingProvider(outputFormat: "json" | "text") {
	const previousCwd = process.cwd();
	const previousConfigDir = process.env.NANOCODER_CONFIG_DIR;
	mkdirSync(HOOK_DIR, { recursive: true });
	process.env.NANOCODER_CONFIG_DIR = join(HOOK_DIR, "no-global-config");
	process.chdir(HOOK_DIR);
	setProjectRoot(HOOK_DIR);
	clearPendingHookContext();
	resetSessionStartHooks();

	const hooksLog = join(HOOK_DIR, `session-end-${outputFormat}.log`);
	rmSync(hooksLog, { force: true });

	// First request: a tool call. Second request: the provider fails.
	let chatCalls = 0;
	const client = {
		getProviderConfig: () => ({ name: "test", type: "openai", models: [], config: {} }),
		getCurrentModel: () => "fake-model",
		chat: async () => {
			chatCalls++;
			if (chatCalls > 1) {
				throw new Error("Server error (500): upstream failed");
			}
			return {
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [
								{
									id: "call-1",
									function: { name: "safe_tool", arguments: { command: "echo hi" } },
								},
							],
						},
					},
				],
			};
		},
	} as unknown as LLMClient;
	const toolManager = {
		...FAKE_TOOL_MANAGER,
		getAvailableToolNames: () => ["safe_tool"],
		getOfferedToolNames: () => ["safe_tool"],
		getFilteredTools: () => ({ safe_tool: {} }),
		hasTool: (name: string) => name === "safe_tool",
		getToolEntry: (name: string) =>
			name === "safe_tool"
				? { name, tool: {}, handler: async () => "tool-output", approval: false }
				: undefined,
	} as unknown as ToolManager;
	let toolRuns = 0;
	setToolRegistryGetter(() => ({
		safe_tool: (async () => {
			toolRuns++;
			return "tool-output";
		}) as never,
	}));

	const shutdown: CapturedShutdown = { code: null };
	const stdout = capturingStdout();
	const stderr = capturingStderr();
	try {
		withPlainHooks({
			"session-end": [
				{ command: hookNode(`require('fs').appendFileSync('${hooksLog}', 'end')`) },
			],
		});
		await runPlainShell({
			prompt: "do it",
			developmentMode: "yolo",
			trustDirectory: true,
			outputFormat,
			deps: baseDeps({
				initializePlain: makeFakeInitializePlain({ client, toolManager }),
				getShutdownManager: makeRunningShutdownManager(shutdown) as never,
			}),
		});
	} finally {
		stdout.restore();
		stderr.restore();
		setToolRegistryGetter(() => ({}));
		process.chdir(previousCwd);
		if (previousConfigDir === undefined) {
			delete process.env.NANOCODER_CONFIG_DIR;
		} else {
			process.env.NANOCODER_CONFIG_DIR = previousConfigDir;
		}
		setProjectRoot(previousCwd);
		clearAppConfig();
		clearPendingHookContext();
		resetSessionStartHooks();
	}

	return {
		stdout: stdout.get(),
		stderr: stderr.get(),
		exitCode: shutdown.code,
		toolRuns,
		sessionEnd: existsSync(hooksLog) ? readFileSync(hooksLog, "utf-8") : "",
	};
}

test.serial(
	"--json: a provider error after a tool call still reports the tool call, exits 1 and runs session-end",
	async (t) => {
		const run = await runShellWithFailingProvider("json");

		t.is(run.toolRuns, 1);
		const report = JSON.parse(run.stdout);
		t.is(report.kind, "error");
		t.is(report.exitCode, 1);
		t.is(report.message, "Server error (500): upstream failed");
		t.is(report.toolCalls.length, 1);
		t.is(report.toolCalls[0].name, "safe_tool");
		t.regex(String(report.toolCalls[0].result), /tool-output/);
		t.is(run.exitCode, 1);
		t.is(run.sessionEnd, "end", "session-end must run on the error path");
	},
);

test.serial(
	"text: a provider error after a tool call prints the error, exits 1 and runs session-end",
	async (t) => {
		const run = await runShellWithFailingProvider("text");

		t.is(run.toolRuns, 1);
		t.true(
			run.stderr.includes("Server error (500): upstream failed"),
			`expected the provider error on stderr, got: ${run.stderr}`,
		);
		t.is(run.exitCode, 1);
		t.is(run.sessionEnd, "end", "session-end must run on the error path");
	},
);

test.serial("plain shell initializes with the run's development mode", async (t) => {
	const stdout = capturingStdout();
	let initOptions: { developmentMode?: string } | undefined;
	try {
		await runPlainShell({
			prompt: "do the thing",
			developmentMode: "plan",
			trustDirectory: true,
			outputFormat: "json",
			deps: baseDeps({
				initializePlain: async (options) => {
					initOptions = options;
					return makeFakeInitializePlain()();
				},
				runPlainConversation: async () => ({
					kind: "success",
					finalText: "done",
					reasoning: null,
					steps: 1,
					toolCalls: [],
				}),
				getShutdownManager: makeFakeShutdownManager({ code: null }),
			}),
		});
	} finally {
		stdout.restore();
	}

	// Subagents are built from this, so a plan-mode run can't hand them
	// the editing tools its own agent is not offered.
	t.is(initOptions?.developmentMode, "plan");
});

test.serial(
	"plain shell captures notifyWarning and notifyError to stderr and includes warnings in json report",
	async (t) => {
		const stdout = capturingStdout();
		const stderr = capturingStderr();
		try {
			await runPlainShell({
				prompt: "test warning capture",
				developmentMode: "yolo",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: async () => {
						notifyWarning("Invalid hooks config: unknown lifecycle event 'post-tool-uze'.");
						notifyWarning("Invalid formatters config: entries need a 'command' string.");
						notifyError("Plugin bad.mjs failed to load: boom from plugin");
						return {
							client: FAKE_CLIENT,
							toolManager: FAKE_TOOL_MANAGER,
							provider: "fake-provider",
							model: "fake-model",
						};
					},
					runPlainConversation: async () => ({
						kind: "success",
						finalText: "done",
						reasoning: null,
						steps: 1,
						toolCalls: [],
					}),
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
		}

		const stderrOutput = stderr.get();
		t.true(stderrOutput.includes("unknown lifecycle event 'post-tool-uze'"));
		t.true(stderrOutput.includes("entries need a 'command' string"));
		t.true(stderrOutput.includes("Plugin bad.mjs failed to load: boom from plugin"));

		const jsonOutput = JSON.parse(stdout.get());
		t.is(jsonOutput.kind, "success");
		t.truthy(jsonOutput.warnings);
		t.is(jsonOutput.warnings.length, 3);
		t.true(jsonOutput.warnings[0].includes("unknown lifecycle event 'post-tool-uze'"));
		t.true(jsonOutput.warnings[1].includes("entries need a 'command' string"));
		t.true(jsonOutput.warnings[2].includes("Plugin bad.mjs failed to load: boom from plugin"));
	},
);

test.serial(
	"plain shell includes collected warnings in prompt-gate-blocked json report",
	async (t) => {
		const previousCwd = process.cwd();
		const previousConfigDir = process.env.NANOCODER_CONFIG_DIR;
		mkdirSync(HOOK_DIR, { recursive: true });
		process.env.NANOCODER_CONFIG_DIR = join(HOOK_DIR, "no-global-config");
		process.chdir(HOOK_DIR);
		setProjectRoot(HOOK_DIR);
		clearPendingHookContext();
		resetSessionStartHooks();

		const stdout = capturingStdout();
		const stderr = capturingStderr();
		try {
			withPlainHooks({
				"user-prompt-submit": [
					{
						name: "veto-guard",
						command: hookNode("console.log('prompt rejected by policy');process.exit(1)"),
					},
				],
			});
			await runPlainShell({
				prompt: "blocked prompt",
				developmentMode: "yolo",
				trustDirectory: true,
				outputFormat: "json",
				deps: baseDeps({
					initializePlain: async () => {
						notifyWarning("Some startup warning");
						return {
							client: FAKE_CLIENT,
							toolManager: FAKE_TOOL_MANAGER,
							provider: "fake-provider",
							model: "fake-model",
						};
					},
				}),
			});
		} finally {
			stdout.restore();
			stderr.restore();
			process.chdir(previousCwd);
			if (previousConfigDir === undefined) {
				delete process.env.NANOCODER_CONFIG_DIR;
			} else {
				process.env.NANOCODER_CONFIG_DIR = previousConfigDir;
			}
			setProjectRoot(previousCwd);
			clearAppConfig();
			clearPendingHookContext();
			resetSessionStartHooks();
		}

		const stderrOutput = stderr.get();
		t.true(stderrOutput.includes("Some startup warning"));

		const jsonOutput = JSON.parse(stdout.get());
		t.is(jsonOutput.kind, "error");
		t.truthy(jsonOutput.warnings);
		t.is(jsonOutput.warnings.length, 1);
		t.is(jsonOutput.warnings[0], "Some startup warning");
		t.true(jsonOutput.message.includes("prompt rejected by policy"));
	},
);
