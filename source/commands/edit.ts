/**
 * /edit command
 * Opens $VISUAL / $EDITOR on a new prompt (seeded with any text after /edit)
 * and loads what was saved into the composer. The same as Ctrl+X Ctrl+E, for
 * terminals that swallow that chord.
 */
import {errorMsg} from '@/components/message-factory';
import type {Command} from '@/types/commands';
import {requestComposerEditor} from '@/utils/composer-draft';

export const editCommand: Command = {
	name: 'edit',
	description:
		'Write the prompt in $VISUAL / $EDITOR, then load it into the input (/edit [text])',
	handler: async args => {
		if (requestComposerEditor(args.join(' '))) return;
		return errorMsg(
			'/edit needs the interactive prompt. It is not available here.',
			'edit-unavailable',
		);
	},
};
