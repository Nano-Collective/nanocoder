import {resetFrozenPromptInputs} from '@/conversation/prompt-builder';
import {sharedProposalStore} from '@/memory/proposal-store';
import type {StatefulCommand} from '@/types/index';

export const clearCommand: StatefulCommand = {
	name: 'clear',
	description: 'Clear the chat history, model context, and tasks',
	run: async context => {
		await context.clearMessages();
		// Memory proposals belong to the conversation being cleared.
		sharedProposalStore.clear();
		// Nothing is left of the cached prefix, so this is a free moment to pick
		// up an AGENTS.md or systemPrompt edit the session had frozen (#1574).
		resetFrozenPromptInputs();
		context.notifyCleared();
		return 'done-after-render';
	},
};
