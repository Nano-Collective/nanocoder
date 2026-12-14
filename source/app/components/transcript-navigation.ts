import React from 'react';

/**
 * Plain-text projection of a rendered transcript component.
 *
 * The fullscreen viewport holds React nodes, not messages, so search and the
 * editor dump have to read the same text Ink renders. Strings and numbers are
 * the leaves; element children are walked in order.
 */
export function nodeToText(node: React.ReactNode): string {
	if (node == null || typeof node === 'boolean') return '';
	if (typeof node === 'string') return node;
	if (typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(child => nodeToText(child)).join('');
	if (React.isValidElement(node)) {
		const {children} = node.props as {children?: React.ReactNode};
		return nodeToText(children);
	}
	return '';
}

/** Index of every case-insensitive occurrence of `query` in `text`. */
export function findTextMatches(text: string, query: string): number[] {
	if (!query) return [];
	const haystack = text.toLowerCase();
	const needle = query.toLowerCase();
	const matches: number[] = [];
	let from = 0;
	while (from <= haystack.length - needle.length) {
		const index = haystack.indexOf(needle, from);
		if (index === -1) break;
		matches.push(index);
		from = index + Math.max(1, needle.length);
	}
	return matches;
}

/** One rendered transcript row block, in top-to-bottom order. */
export interface TranscriptRow {
	height: number;
	isPrompt: boolean;
	text: string;
}

/** Total height of a list of row blocks. */
export function transcriptHeight(rows: readonly TranscriptRow[]): number {
	return rows.reduce((sum, row) => sum + row.height, 0);
}

/**
 * Scroll offset (rows above the bottom) that puts a row block at the top of
 * the viewport. The viewport is bottom-anchored, so offsets are measured from
 * the bottom of the content: `offset = rowsBelowTarget + targetHeight - viewport`.
 */
export function offsetToRevealRow(
	rows: readonly TranscriptRow[],
	targetIndex: number,
	viewportHeight: number,
): number {
	if (targetIndex < 0 || targetIndex >= rows.length) return 0;
	const target = rows[targetIndex];
	if (!target) return 0;
	let rowsBelow = 0;
	for (let i = targetIndex + 1; i < rows.length; i++) {
		rowsBelow += rows[i]?.height ?? 0;
	}
	const maxOffset = Math.max(0, transcriptHeight(rows) - viewportHeight);
	return clampOffset(rowsBelow + target.height - viewportHeight, maxOffset);
}

	/**
	 * Scroll offset for the previous/next user prompt relative to the current
	 * viewport, or `undefined` when there is no prompt in that direction.
	 *
	 * `prev` walks towards older content (larger offsets), `next` towards newer
	 * content. A prompt counts as reached when its top is at or above the
	 * viewport top, so repeated presses cycle prompt by prompt instead of
	 * sticking on one.
	 */
export function promptJumpOffset(
	rows: readonly TranscriptRow[],
	currentOffset: number,
	viewportHeight: number,
	direction: 'prev' | 'next',
): number | undefined {
	const contentHeight = transcriptHeight(rows);
	const maxOffset = Math.max(0, contentHeight - viewportHeight);
	const offset = clampOffset(currentOffset, maxOffset);
	const viewportTop = contentHeight - viewportHeight - offset;

	let top = 0;
	const promptTops: number[] = [];
	for (const row of rows) {
		if (row.isPrompt) promptTops.push(top);
		top += row.height;
	}
	if (promptTops.length === 0) return undefined;

	if (direction === 'prev') {
		for (let i = promptTops.length - 1; i >= 0; i--) {
			const promptTop = promptTops[i] as number;
			if (promptTop < viewportTop) {
				return offsetToRevealRow(
					rows,
					indexOfTop(rows, promptTop),
					viewportHeight,
				);
			}
		}
		return maxOffset;
	}

	for (const promptTop of promptTops) {
		if (promptTop > viewportTop) {
			return offsetToRevealRow(
				rows,
				indexOfTop(rows, promptTop),
				viewportHeight,
			);
		}
	}
	return 0;
}

function indexOfTop(rows: readonly TranscriptRow[], targetTop: number): number {
	let top = 0;
	for (let i = 0; i < rows.length; i++) {
		if (top === targetTop) return i;
		top += rows[i]?.height ?? 0;
	}
	return -1;
}

export function clampOffset(offset: number, maxOffset: number): number {
	return Math.max(0, Math.min(offset, Math.max(0, maxOffset)));
}
