/**
 * Hand a prompt back to the composer, so a restored prompt can be edited and
 * sent again instead of being re-sent blindly.
 *
 * The composer owns its draft state deep inside `UserInput`, and commands are
 * dispatched from a different branch of the tree, so the two cannot share a
 * prop. A tiny subscription keeps the hand-off to one call site on each side.
 */

export type ComposerPrefillListener = (text: string) => void;

const listeners = new Set<ComposerPrefillListener>();
let pendingText: string | null = null;

/**
 * Show `text` in the composer, replacing the draft. A command's picker can
 * take the composer's place on screen, so with no composer mounted the text
 * waits for the next one.
 */
export function prefillComposer(text: string): void {
	if (listeners.size === 0) {
		pendingText = text;
		return;
	}
	for (const listener of listeners) {
		listener(text);
	}
}

/** Called by the composer. Returns the unsubscribe function. */
export function subscribeComposerPrefill(
	listener: ComposerPrefillListener,
): () => void {
	listeners.add(listener);
	if (pendingText !== null) {
		const text = pendingText;
		pendingText = null;
		listener(text);
	}
	return () => {
		listeners.delete(listener);
	};
}

export type ComposerEditorListener = (text: string) => void;

const editorListeners = new Set<ComposerEditorListener>();

/**
 * Ask the composer to open `text` in the user's editor and load the result
 * (`/edit`). False when no composer is listening, as in `--plain`.
 */
export function requestComposerEditor(text: string): boolean {
	for (const listener of editorListeners) {
		listener(text);
	}
	return editorListeners.size > 0;
}

/** Called by the composer. Returns the unsubscribe function. */
export function subscribeComposerEditor(
	listener: ComposerEditorListener,
): () => void {
	editorListeners.add(listener);
	return () => {
		editorListeners.delete(listener);
	};
}
