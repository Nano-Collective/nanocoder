import type {Key} from 'ink';
import {useEffect, useRef, useState} from 'react';
import {isComposerKey} from '@/components/composer/keymap';
import {promptHistory} from '@/prompt-history';
import {pasteEvents} from '@/terminal/terminal-paste';
import type {InputState} from '@/types/hooks';

/**
 * Find the next history entry from `startIndex` in the requested direction
 * whose text contains `query` (case-insensitive). Skip malformed entries.
 */
export function findReverseMatch(
	history: InputState[],
	query: string,
	startIndex: number,
	direction: -1 | 1 = -1,
): {index: number; match: InputState} | null {
	if (history.length === 0) return null;
	const queryLower = query.toLowerCase();
	const start =
		direction === -1
			? Math.min(startIndex, history.length - 1)
			: Math.max(startIndex, 0);
	for (let i = start; i >= 0 && i < history.length; i += direction) {
		const displayValue = history[i]?.displayValue;
		if (
			typeof displayValue === 'string' &&
			displayValue.toLowerCase().includes(queryLower)
		) {
			return {index: i, match: history[i]};
		}
	}
	return null;
}

/**
 * How a key ended the search. `restore` is what the composer should show
 * next: the matched prompt on Enter (null when nothing matched, leaving the
 * composer as it was), or the draft from before the search on Escape.
 */
export interface ReverseSearchExit {
	restore: InputState | null;
}

/**
 * Ctrl+R reverse prompt search (bck-i-search): the query, the current match,
 * and the keys that drive it while it owns the keyboard.
 */
export function useReverseSearch() {
	const [isActive, setIsActive] = useState(false);
	const [query, setQuery] = useState('');
	const [matchIndex, setMatchIndex] = useState(-1);
	const [match, setMatch] = useState<InputState | null>(null);
	const draftRef = useRef<InputState>({
		displayValue: '',
		placeholderContent: {},
	});

	const showMatch = (result: ReturnType<typeof findReverseMatch>) => {
		if (result) {
			setMatchIndex(result.index);
			setMatch(result.match);
		} else {
			setMatchIndex(-1);
			setMatch(null);
		}
	};

	/** Searches the whole history, newest first, for `nextQuery`. */
	const searchFor = (nextQuery: string) => {
		const history = promptHistory.getHistory();
		setQuery(nextQuery);
		showMatch(findReverseMatch(history, nextQuery, history.length - 1));
	};

	// A bracketed paste never reaches handleKey. Read through a ref so it adds
	// to the query as of now, not as of the render that subscribed.
	const pasteRef = useRef<(payload: string) => void>(() => {});
	pasteRef.current = payload =>
		searchFor(query + payload.replace(/\s+/g, ' ').trim());
	useEffect(() => {
		if (!isActive) return;
		const handlePaste = (payload: string) => pasteRef.current(payload);
		pasteEvents.on('paste', handlePaste);
		return () => {
			pasteEvents.off('paste', handlePaste);
		};
	}, [isActive]);

	const exit = () => {
		setIsActive(false);
		setQuery('');
		setMatchIndex(-1);
		setMatch(null);
	};

	/** Enter search mode, remembering `draft` so Escape can put it back. */
	const start = (draft: InputState) => {
		const history = promptHistory.getHistory();
		draftRef.current = draft;
		setIsActive(true);
		setQuery('');
		showMatch(findReverseMatch(history, '', history.length - 1));
	};

	/** Leave the search and put the draft back. Escape, and Ctrl+C via App. */
	const cancel = (): ReverseSearchExit => {
		exit();
		return {restore: draftRef.current};
	};

	/**
	 * Handle a key while the search is active. Returns how the search ended,
	 * or null when it is still running. Every key is consumed.
	 */
	const handleKey = (input: string, key: Key): ReverseSearchExit | null => {
		// Ctrl+C is not handled here: App.tsx routes it to the composer's
		// clearDraft, which calls cancel().
		if (key.escape) {
			return cancel();
		}

		if (key.return) {
			exit();
			return {restore: match};
		}

		const older =
			isComposerKey('reverseSearch', input, key) ||
			(key.upArrow && !key.ctrl && !key.meta);
		const newer = key.downArrow && !key.ctrl && !key.meta;
		if (older || newer) {
			if (matchIndex >= 0) {
				const history = promptHistory.getHistory();
				const direction = older ? -1 : 1;
				const result = findReverseMatch(
					history,
					query,
					matchIndex + direction,
					direction,
				);
				if (result) showMatch(result);
			}
			return null;
		}

		if (key.backspace || key.delete) {
			searchFor(query.slice(0, -1));
			return null;
		}

		// Ignore other control/meta combinations while in search mode.
		if (key.ctrl || key.meta) {
			return null;
		}

		if (
			input &&
			!key.upArrow &&
			!key.downArrow &&
			!key.leftArrow &&
			!key.rightArrow &&
			!key.tab
		) {
			searchFor(query + input);
		}
		return null;
	};

	return {isActive, query, match, start, handleKey, cancel};
}
