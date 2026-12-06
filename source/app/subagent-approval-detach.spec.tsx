import test from 'ava';
import {cleanup, render} from 'ink-testing-library';
import React, {useEffect, useState} from 'react';
import stripAnsi from 'strip-ansi';
import {useGlobalHandlerQueues} from '@/app/hooks/useGlobalHandlerQueues';
import {SubagentView} from '@/components/subagent-view';
import ToolConfirmation from '@/components/tool-confirmation';
import {themes} from '@/config/themes';
import {ThemeContext} from '@/hooks/useTheme';
import {TitleShapeContext} from '@/hooks/useTitleShape';
import {UIStateProvider} from '@/hooks/useUIState';
import {
	cleanupSubagentSession,
	initSubagentSession,
} from '@/services/subagent-session-store';
import {
	type PendingQuestion,
	signalQuestion,
} from '@/tools/runtime/question-queue';
import {
	type PendingToolApproval,
	signalToolApproval,
} from '@/tools/runtime/tool-approval-queue';
import {signalToolConfirm} from '@/tools/runtime/tool-confirm-queue';
import {shouldDetachSubagentForPrompt} from './helpers';

const themeValue = {
	currentTheme: 'tokyo-night' as const,
	colors: themes['tokyo-night'].colors,
	setCurrentTheme: () => {},
};

const titleShapeValue = {
	currentTitleShape: 'pill' as const,
	setCurrentTitleShape: () => {},
	commitTitleShape: () => {},
};

const wrap = (element: React.ReactElement) => (
	<TitleShapeContext.Provider value={titleShapeValue}>
		<ThemeContext.Provider value={themeValue}>
			<UIStateProvider>{element}</UIStateProvider>
		</ThemeContext.Provider>
	</TitleShapeContext.Provider>
);

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Poll until `predicate` holds instead of sleeping a fixed time: the detach
// effect and ToolConfirmation's async validation settle on their own schedule,
// and a fixed delay is flaky on slow CI runners. Always bounded so a real
// regression fails fast with a clear message rather than hanging the suite.
async function waitUntil(
	predicate: () => boolean,
	description: string,
	timeoutMs = 5000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for: ${description}`);
		}
		await sleep(10);
	}
}

const ATTACHED = /Press Esc to detach/;

test.afterEach(() => {
	cleanup();
	cleanupSubagentSession('agent-a');
});

test('shouldDetachSubagentForPrompt returns false when no prompts are pending', t => {
	t.false(
		shouldDetachSubagentForPrompt({
			pendingSubagentApproval: null,
			pendingToolConfirmation: null,
			isQuestionMode: false,
			pendingVoiceInstall: null,
		}),
	);
});

test('shouldDetachSubagentForPrompt returns true for any pending interactive prompt', t => {
	const stub = {toolCall: {id: '1'}};
	t.true(
		shouldDetachSubagentForPrompt({
			pendingSubagentApproval: stub,
			pendingToolConfirmation: null,
			isQuestionMode: false,
			pendingVoiceInstall: null,
		}),
	);
	t.true(
		shouldDetachSubagentForPrompt({
			pendingSubagentApproval: null,
			pendingToolConfirmation: stub,
			isQuestionMode: false,
			pendingVoiceInstall: null,
		}),
	);
	t.true(
		shouldDetachSubagentForPrompt({
			pendingSubagentApproval: null,
			pendingToolConfirmation: null,
			isQuestionMode: true,
			pendingVoiceInstall: null,
		}),
	);
	t.true(
		shouldDetachSubagentForPrompt({
			pendingSubagentApproval: null,
			pendingToolConfirmation: null,
			isQuestionMode: false,
			pendingVoiceInstall: {missing: ['sox']},
		}),
	);
});

function AttachedHarness({initialAgentId}: {initialAgentId: string}) {
	const [attachedAgentId, setAttachedAgentId] = useState<string | null>(
		initialAgentId,
	);
	const [isQuestionMode, setIsQuestionMode] = useState(false);
	const [, setPendingQuestion] = useState<PendingQuestion | null>(null);

	const {
		pendingSubagentApproval,
		handleSubagentToolApproval,
		pendingToolConfirmation,
		handleToolConfirmation,
		pendingVoiceInstall,
	} = useGlobalHandlerQueues({
		setPendingQuestion,
		setIsQuestionMode,
	});

	const hasPendingPrompt = shouldDetachSubagentForPrompt({
		pendingSubagentApproval,
		pendingToolConfirmation,
		isQuestionMode,
		pendingVoiceInstall,
	});

	useEffect(() => {
		if (attachedAgentId !== null && hasPendingPrompt) {
			setAttachedAgentId(null);
		}
	}, [attachedAgentId, hasPendingPrompt]);

	if (attachedAgentId) {
		return (
			<SubagentView
				agentId={attachedAgentId}
				onDetach={() => setAttachedAgentId(null)}
				reasoningExpanded={false}
				altScreenActive={true}
			/>
		);
	}

	if (pendingSubagentApproval) {
		return (
			<ToolConfirmation
				key={pendingSubagentApproval.toolCall.id}
				toolCall={pendingSubagentApproval.toolCall}
				onConfirm={handleSubagentToolApproval}
				onCancel={() => handleSubagentToolApproval(false)}
			/>
		);
	}

	if (pendingToolConfirmation) {
		return (
			<ToolConfirmation
				key={pendingToolConfirmation.toolCall.id}
				toolCall={pendingToolConfirmation.toolCall}
				onConfirm={handleToolConfirmation}
				onCancel={() => handleToolConfirmation(false)}
			/>
		);
	}

	return null;
}

const frameOf = (lastFrame: () => string | undefined) =>
	stripAnsi(lastFrame() ?? '');

/**
 * Mounts the attached harness and guarantees teardown. Every Ink instance is
 * unmounted and every pending queue request is aborted (which settles its
 * promise) even when an assertion throws, so no render loop, timer or
 * unresolved promise keeps the AVA worker alive.
 */
async function withAttachedHarness(
	run: (ctx: {
		lastFrame: () => string | undefined;
		controller: AbortController;
	}) => Promise<void>,
): Promise<void> {
	initSubagentSession('agent-a', 'explorer', [
		{role: 'user', content: 'inspect files'},
	]);
	const controller = new AbortController();
	const {lastFrame, unmount} = render(
		wrap(<AttachedHarness initialAgentId="agent-a" />),
	);
	try {
		await waitUntil(
			() => ATTACHED.test(frameOf(lastFrame)),
			'SubagentView to render',
		);
		await run({lastFrame, controller});
	} finally {
		controller.abort();
		unmount();
	}
}

test.serial(
	'detaches from SubagentView and renders ToolConfirmation when a subagent approval arrives',
	async t => {
		await withAttachedHarness(async ({lastFrame, controller}) => {
			const approvalPromise = signalToolApproval(
				{
					toolCall: {
						id: 'call-1',
						function: {
							name: 'execute_bash',
							arguments: {command: 'echo hi'},
						},
					},
					subagentName: 'explorer',
				} as unknown as PendingToolApproval,
				controller.signal,
			);

			await waitUntil(
				() => /execute_bash/.test(frameOf(lastFrame)),
				'ToolConfirmation to render the subagent approval',
			);
			t.notRegex(frameOf(lastFrame), ATTACHED);

			controller.abort();
			t.false(await approvalPromise);
		});
	},
);

test.serial(
	'detaches from SubagentView and renders ToolConfirmation when a main-agent confirmation arrives',
	async t => {
		await withAttachedHarness(async ({lastFrame, controller}) => {
			const confirmPromise = signalToolConfirm(
				{
					toolCall: {
						id: 'call-2',
						function: {
							name: 'string_replace',
							arguments: {path: 'foo.ts', old_str: 'a', new_str: 'b'},
						},
					},
				} as unknown as Parameters<typeof signalToolConfirm>[0],
				controller.signal,
			);

			// ToolConfirmation first shows "Checking tool call..." while it
			// validates asynchronously, so wait for the tool name to appear.
			await waitUntil(
				() => /string_replace/.test(frameOf(lastFrame)),
				'ToolConfirmation to render the main-agent confirmation',
			);
			t.notRegex(frameOf(lastFrame), ATTACHED);

			controller.abort();
			t.false(await confirmPromise);
		});
	},
);

test.serial(
	'detaches from SubagentView when a question prompt becomes pending',
	async t => {
		await withAttachedHarness(async ({lastFrame, controller}) => {
			const questionPromise = signalQuestion(
				{
					question: 'Proceed?',
					options: ['Yes', 'No'],
					allowFreeform: false,
				},
				controller.signal,
			);

			await waitUntil(
				() => !ATTACHED.test(frameOf(lastFrame)),
				'SubagentView to detach for the question prompt',
			);
			t.notRegex(frameOf(lastFrame), ATTACHED);

			controller.abort();
			await questionPromise;
		});
	},
);
