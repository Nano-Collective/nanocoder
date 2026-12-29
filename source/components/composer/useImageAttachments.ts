import {useCallback, useRef, useState} from 'react';
import {
	extractImageReferences,
	readClipboardImage,
	readImageFile,
} from '@/input/clipboard-image';
import type {ImageAttachment} from '@/types/core';

/**
 * Turn image file paths the user typed, pasted or dragged into the prompt
 * (often quoted, mixed in with prose) into attachments. Each path that reads
 * as an image is replaced in both the sent text and the displayed text by an
 * `[Image #N]` placeholder, numbered after the attachments already added.
 * Paths that don't read as images leave the text untouched.
 */
export function collectDroppedImages(
	attachments: ImageAttachment[],
	assembled: string,
	display: string,
): {images: ImageAttachment[]; assembled: string; display: string} {
	const {text: cleanedAssembled, paths} = extractImageReferences(
		assembled,
		attachments.length,
	);
	if (paths.length > 0) {
		const dropped = paths
			.map(readImageFile)
			.filter((img): img is ImageAttachment => img !== null);
		if (dropped.length > 0) {
			return {
				images: [...attachments, ...dropped],
				assembled: cleanedAssembled,
				display: extractImageReferences(display, attachments.length).text,
			};
		}
	}
	return {images: attachments, assembled, display};
}

/**
 * Images waiting to go out with the next message. We never gate on a
 * model-capability heuristic: if the model can't see images it will say so
 * or error, which is clearer than an over-cautious warning on every attach.
 *
 * `sharedStore` keeps the list where it outlives this hook, like the draft
 * text in useInputState.
 */
export function useImageAttachments(sharedStore?: {
	current: ImageAttachment[];
}) {
	const localStoreRef = useRef<ImageAttachment[]>([]);
	const storeRef = sharedStore ?? localStoreRef;
	const [attachments, setSnapshot] = useState(storeRef.current);
	/** Replace the whole list (restoring a draft or a queued message). */
	const replace = useCallback(
		(images: ImageAttachment[]) => {
			storeRef.current = images;
			setSnapshot(images);
		},
		[storeRef],
	);

	/**
	 * Ctrl+V: attach the image on the system clipboard, if there is one. Text
	 * pasted into the terminal arrives as a bracketed paste on stdin (cli.tsx
	 * enables DECSET 2004 and routes payloads to pasteEvents), never as a
	 * Ctrl+V keypress, so the key is free to mean "paste image".
	 */
	const attachFromClipboard = useCallback(() => {
		const image = readClipboardImage();
		if (image) {
			replace([...storeRef.current, image]);
		}
	}, [replace, storeRef]);

	/** Ctrl+X: drop the most recently added image. */
	const removeLast = useCallback(() => {
		replace(storeRef.current.slice(0, -1));
	}, [replace, storeRef]);

	const clear = useCallback(() => {
		replace([]);
	}, [replace]);

	return {attachments, attachFromClipboard, removeLast, replace, clear};
}
