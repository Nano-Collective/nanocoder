import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {findPlaceholderOccurrences} from '@/input/placeholders';
import {type InputState, PlaceholderType} from '@/types/hooks';
import {runEditor} from '@/utils/editor';
import {stripUtf8Bom} from '@/utils/strip-utf8-bom';

/**
 * The prompt as the user should see it in an editor: pasted text expanded
 * back in place of its `[Paste #N]` placeholder. File and resource mentions
 * stay as typed, so their content is not dumped into the editor.
 */
export function promptTextForEditor(state: InputState): string {
	let text = state.displayValue;
	const occurrences = findPlaceholderOccurrences(
		text,
		state.placeholderContent,
	);
	// Walk backwards so each splice leaves the earlier offsets valid.
	for (let i = occurrences.length - 1; i >= 0; i--) {
		const {id, start, end} = occurrences[i];
		const placeholder = state.placeholderContent[id];
		if (placeholder?.type !== PlaceholderType.PASTE) continue;
		text = text.slice(0, start) + placeholder.content + text.slice(end);
	}
	return text;
}

/**
 * The composer state after an edit. Paste placeholders were expanded before
 * the edit, so only the other placeholders are kept; any whose token the user
 * deleted simply no longer matches.
 */
export function stateAfterEdit(state: InputState, edited: string): InputState {
	const placeholderContent: InputState['placeholderContent'] = {};
	for (const [id, placeholder] of Object.entries(state.placeholderContent)) {
		if (placeholder.type !== PlaceholderType.PASTE) {
			placeholderContent[id] = placeholder;
		}
	}
	return {displayValue: edited, placeholderContent};
}

/**
 * Open `text` in the user's editor and return what they saved, or null to
 * keep the draft: the file came back empty or unchanged. One trailing newline
 * (which most editors add) is dropped and CRLF line breaks become LF.
 *
 * Throws when the editor cannot start or exits non-zero; the draft is kept.
 * The temp file is removed either way. The default launcher leaves the
 * terminal alone, so call it inside Ink's `suspendTerminal`.
 */
export function editTextInEditor(
	text: string,
	launch: (filePath: string) => void = runEditor,
): string | null {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-prompt-'));
	const filePath = join(dir, 'prompt.md');
	try {
		writeFileSync(filePath, text, {encoding: 'utf-8', mode: 0o600});
		launch(filePath);
		const saved = stripUtf8Bom(readFileSync(filePath, 'utf-8'))
			.replace(/\r\n/g, '\n')
			.replace(/\n$/, '');
		if (!saved.trim() || saved === text) return null;
		return saved;
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
}
