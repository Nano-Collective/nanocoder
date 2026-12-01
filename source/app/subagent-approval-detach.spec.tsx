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

const tick = () => new Promise(resolve => setTimeout(resolve, 30));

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

test.serial(
	'detaches from SubagentView and renders ToolConfirmation when a subagent approval arrives',
	async t => {
		initSubagentSession('agent-a', 'explorer', [
			{role: 'user', content: 'inspect files'},
		]);

		const {lastFrame, unmount} = render(
			wrap(<AttachedHarness initialAgentId="agent-a" />),
		);
		await tick();

		t.regex(stripAnsi(lastFrame() ?? ''), /Press Esc to detach/);

		const controller = new AbortController();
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
		await tick();

		const frame = stripAnsi(lastFrame() ?? '');
		t.notRegex(frame, /Press Esc to detach/);
		t.regex(frame, /execute_bash/);

		controller.abort();
		t.false(await approvalPromise);
		unmount();
	},
);

test.serial(
	'detaches from SubagentView and renders ToolConfirmation when a main-agent confirmation arrives',
	async t => {
		initSubagentSession('agent-a', 'explorer', [
			{role: 'user', content: 'inspect files'},
		]);

		const {lastFrame, unmount} = render(
			wrap(<AttachedHarness initialAgentId="agent-a" />),
		);
		await tick();

		t.regex(stripAnsi(lastFrame() ?? ''), /Press Esc to detach/);

		const controller = new AbortController();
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
		await tick();

		const frame = stripAnsi(lastFrame() ?? '');
		t.notRegex(frame, /Press Esc to detach/);
		t.regex(frame, /string_replace/);

		controller.abort();
		t.false(await confirmPromise);
		unmount();
	},
);

test.serial(
	'detaches from SubagentView when a question prompt becomes pending',
	async t => {
		initSubagentSession('agent-a', 'explorer', [
			{role: 'user', content: 'inspect files'},
		]);

		const {lastFrame, unmount} = render(
			wrap(<AttachedHarness initialAgentId="agent-a" />),
		);
		await tick();

		t.regex(stripAnsi(lastFrame() ?? ''), /Press Esc to detach/);

		const controller = new AbortController();
		const questionPromise = signalQuestion(
			{
				question: 'Proceed?',
				options: ['Yes', 'No'],
				allowFreeform: false,
			},
			controller.signal,
		);
		await tick();

		t.notRegex(stripAnsi(lastFrame() ?? ''), /Press Esc to detach/);

		controller.abort();
		await questionPromise;
		unmount();
	},
);
