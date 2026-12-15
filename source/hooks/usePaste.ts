import {useEffect, useRef} from 'react';
import {pasteEvents} from '@/terminal/terminal-paste';

/**
 * Receive terminal pastes while `isActive`. Bracketed pastes are lifted off
 * stdin before Ink sees them, so they never arrive through `useInput`.
 */
export function usePaste(
	onPaste: (text: string) => void,
	isActive = true,
): void {
	const onPasteRef = useRef(onPaste);
	onPasteRef.current = onPaste;

	useEffect(() => {
		if (!isActive) return;
		// Terminals send line breaks in a paste as CR.
		const handlePaste = (payload: string) =>
			onPasteRef.current(payload.replace(/\r\n?/g, '\n'));
		pasteEvents.on('paste', handlePaste);
		return () => {
			pasteEvents.off('paste', handlePaste);
		};
	}, [isActive]);
}
