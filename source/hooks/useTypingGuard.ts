import type {Key} from 'ink';
import {useCallback, useContext, useEffect, useRef, useState} from 'react';
import {UIStateContext} from '@/hooks/useUIState';

/** Enter is ignored this long after a prompt appears mid-keystroke. */
const GRACE_MS = 500;
/** A key this close to the prompt appearing counts as mid-keystroke. */
const RECENT_KEY_MS = 1000;

export interface TypingGuard {
	/** Nothing is highlighted and Enter does nothing until an arrow key. */
	isLocked: boolean;
	/**
	 * Call first for every key. False: the prompt must ignore it.
	 */
	accepts: (input: string, key: Key) => boolean;
}

/**
 * Keeps text meant for the composer from answering a decision prompt.
 *
 * The composer takes typing while the agent works, so an approval can replace
 * it mid-sentence and receive the rest of the line. The prompt starts locked
 * when there is an unsent draft, and locks as soon as text is typed into it;
 * only an arrow key unlocks it (Up lands on the current option, Down on the
 * next). With no draft, an Enter that was already on its way when the prompt
 * appeared is dropped.
 *
 * `isReady` is when the options are on screen; the grace period starts then.
 */
export function useTypingGuard(isReady = true): TypingGuard {
	const composer = useContext(UIStateContext)?.composerDraft;
	const [isLocked, setIsLocked] = useState(
		() => (composer?.editor.current.current.displayValue ?? '') !== '',
	);
	// Several keys can arrive before a re-render.
	const isLockedRef = useRef(isLocked);
	const graceUntilRef = useRef(0);

	useEffect(() => {
		if (!isReady || !composer) return;
		const now = Date.now();
		if (now - composer.lastKeyAt < RECENT_KEY_MS) {
			graceUntilRef.current = now + GRACE_MS;
		}
	}, [isReady, composer]);

	const accepts = useCallback(
		(input: string, key: Key): boolean => {
			const setLocked = (locked: boolean) => {
				isLockedRef.current = locked;
				setIsLocked(locked);
			};
			const now = Date.now();
			if (composer) composer.lastKeyAt = now;
			const isEarly = now < graceUntilRef.current;

			if (key.upArrow || key.downArrow) {
				if (!isLockedRef.current) return true;
				setLocked(false);
				return key.downArrow;
			}
			if (key.return) return !isLockedRef.current && !isEarly;
			if (!input || key.ctrl || key.meta || key.escape || key.tab) return true;
			// The menu's own shortcuts: a digit moves the highlight, as do j and k.
			if (!isLockedRef.current && !isEarly && /^[1-9jk]$/.test(input)) {
				return true;
			}
			setLocked(true);
			return false;
		},
		[composer],
	);

	return {isLocked, accepts};
}

/** Footer hint for a locked prompt, in place of its usual key hints. */
export const TYPING_GUARD_HINT =
	'You were typing, so Enter is off. Press ↑ or ↓ to choose first.';
