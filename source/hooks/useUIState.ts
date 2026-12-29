import React, {
	createContext,
	useCallback,
	useContext,
	useMemo,
	useRef,
	useState,
} from 'react';
import {type EditorState, emptyEditorState} from '@/hooks/useInputState';
import {Completion} from '@/types/components';
import type {ImageAttachment} from '@/types/core';

/**
 * The composer's unsent message. Held here rather than in the composer
 * because approvals, questions and pickers unmount it. A plain mutable object:
 * the composer writes it and renders from its own state.
 */
export interface ComposerDraft {
	/** Text, collapsed pastes and undo history. */
	readonly editor: {current: EditorState};
	readonly attachments: {current: ImageAttachment[]};
	/** When a key last reached the composer or a guarded prompt. */
	lastKeyAt: number;
}

type UIState = {
	showClearMessage: boolean;
	showCompletions: boolean;
	completions: Completion[];
	pendingFileMentions: string[];
	selectedCompletionIndex: number;
	setShowClearMessage: React.Dispatch<React.SetStateAction<boolean>>;
	setShowCompletions: React.Dispatch<React.SetStateAction<boolean>>;
	setCompletions: React.Dispatch<React.SetStateAction<Completion[]>>;
	setPendingFileMentions: React.Dispatch<React.SetStateAction<string[]>>;
	setSelectedCompletionIndex: React.Dispatch<React.SetStateAction<number>>;
	resetUIState: () => void;
	composerDraft: ComposerDraft;
};

export const UIStateContext = createContext<UIState | undefined>(undefined);

// Existing hook that builds the UI state (kept to separate creation from context)
function useUIState(): UIState {
	const [showClearMessage, setShowClearMessage] = useState(false);
	const [showCompletions, setShowCompletions] = useState(false);
	const [completions, setCompletions] = useState<Completion[]>([]);
	const [pendingFileMentions, setPendingFileMentions] = useState<string[]>([]);
	const [selectedCompletionIndex, setSelectedCompletionIndex] = useState(-1);

	const composerDraft = useRef<ComposerDraft>({
		editor: {current: emptyEditorState()},
		attachments: {current: []},
		lastKeyAt: 0,
	}).current;

	const resetUIState = useCallback(() => {
		setShowClearMessage(false);
		setShowCompletions(false);
		setCompletions([]);
		setPendingFileMentions([]);
		setSelectedCompletionIndex(-1);
	}, []);

	return useMemo(
		() => ({
			showClearMessage,
			showCompletions,
			completions,
			pendingFileMentions,
			selectedCompletionIndex,
			setShowClearMessage,
			setShowCompletions,
			setCompletions,
			setPendingFileMentions,
			setSelectedCompletionIndex,
			resetUIState,
			composerDraft,
		}),
		[
			showClearMessage,
			showCompletions,
			completions,
			pendingFileMentions,
			selectedCompletionIndex,
			resetUIState,
			composerDraft,
		],
	);
}

// Provider to expose a single shared UI state instance to the subtree
export function UIStateProvider({children}: {children: React.ReactNode}) {
	const state = useUIState();
	return React.createElement(UIStateContext.Provider, {value: state}, children);
}

// Hook to consume the shared UI state from context (preferred for consumers)
export function useUIStateContext(): UIState {
	const ctx = useContext(UIStateContext);
	if (!ctx) {
		throw new Error('useUIStateContext must be used within a UIStateProvider');
	}
	return ctx;
}
