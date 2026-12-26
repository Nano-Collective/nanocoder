import {useCallback, useEffect, useState} from 'react';
import type {
	QueuedUserMessage,
	QueueMoveDirection,
} from '@/hooks/useUserMessageQueue';

interface UseQueuedMessageSelectionOptions {
	queuedMessages: QueuedUserMessage[];
	/** The composer's text. The queue is only navigable from an empty prompt. */
	input: string;
	onRemoveQueuedMessage?: (id: string) => void;
	onMoveQueuedMessage?: (id: string, direction: QueueMoveDirection) => void;
	/**
	 * Put a queued message back in the composer for editing. Called before the
	 * message is removed from the queue. Must be stable across renders.
	 */
	onLoadForEditing: (message: QueuedUserMessage) => void;
}

/**
 * Picking a queued message from an empty prompt: ↓ walks into the list, ↑
 * walks back out to the prompt, Enter loads the highlighted message for
 * editing (taking it out of the queue), Delete removes it, ←/→ move it earlier
 * or later.
 *
 * The selection follows the message, not its position. `selectedIndex` is -1
 * while the prompt itself is selected.
 */
export function useQueuedMessageSelection({
	queuedMessages,
	input,
	onRemoveQueuedMessage,
	onMoveQueuedMessage,
	onLoadForEditing,
}: UseQueuedMessageSelectionOptions) {
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const selectedIndex = queuedMessages.findIndex(
		message => message.id === selectedId,
	);

	// Drop the selection once its message leaves the queue, so it does not come
	// back if a failed dispatch re-queues it.
	useEffect(() => {
		if (selectedId !== null && selectedIndex < 0) {
			setSelectedId(null);
		}
	}, [selectedId, selectedIndex]);

	/** Back to the prompt (after a submit or queue). */
	const resetSelection = useCallback(() => setSelectedId(null), []);

	/**
	 * Move through the queue. Returns false when the key should fall through
	 * to prompt-history navigation instead.
	 */
	const navigate = useCallback(
		(direction: 'up' | 'down') => {
			if (input.length > 0 || queuedMessages.length === 0) {
				return false;
			}

			if (direction === 'up') {
				// At the input (-1) there's nothing above the queue, so let the press
				// fall through to history navigation. From the first queued item, step
				// back up to the input.
				if (selectedIndex < 0) {
					return false;
				}
				setSelectedId(queuedMessages[selectedIndex - 1]?.id ?? null);
				return true;
			}

			// Down enters the queue from the input, then walks toward the last item
			// and stops there (no wrap-around).
			if (selectedIndex >= queuedMessages.length - 1) {
				return selectedIndex >= 0;
			}
			setSelectedId(queuedMessages[selectedIndex + 1].id);
			return true;
		},
		[input.length, queuedMessages, selectedIndex],
	);

	const hasSelection = input.length === 0 && selectedIndex >= 0;

	/** Enter: load the highlighted message for editing. False if none. */
	const loadSelected = useCallback(() => {
		if (!hasSelection) {
			return false;
		}

		const queuedMessage = queuedMessages[selectedIndex];
		onLoadForEditing(queuedMessage);
		onRemoveQueuedMessage?.(queuedMessage.id);
		setSelectedId(null);
		return true;
	}, [
		hasSelection,
		selectedIndex,
		queuedMessages,
		onLoadForEditing,
		onRemoveQueuedMessage,
	]);

	/**
	 * Delete / Backspace: remove the highlighted message. Safe to bind bare:
	 * it no-ops (returns false) unless a queued item is selected and the
	 * prompt is empty, so normal backspace-to-edit still falls through.
	 */
	const removeSelected = useCallback(() => {
		if (!hasSelection) {
			return false;
		}

		const neighbour =
			queuedMessages[selectedIndex + 1] ?? queuedMessages[selectedIndex - 1];
		onRemoveQueuedMessage?.(queuedMessages[selectedIndex].id);
		setSelectedId(neighbour?.id ?? null);
		return true;
	}, [hasSelection, selectedIndex, queuedMessages, onRemoveQueuedMessage]);

	/**
	 * ← / →: move the highlighted message. False when nothing is selected, so the
	 * arrows keep moving the cursor. At either end the key is still consumed.
	 */
	const moveSelected = useCallback(
		(direction: QueueMoveDirection) => {
			if (!hasSelection) {
				return false;
			}

			onMoveQueuedMessage?.(queuedMessages[selectedIndex].id, direction);
			return true;
		},
		[hasSelection, selectedIndex, queuedMessages, onMoveQueuedMessage],
	);

	return {
		selectedIndex,
		resetSelection,
		navigate,
		loadSelected,
		removeSelected,
		moveSelected,
	};
}
