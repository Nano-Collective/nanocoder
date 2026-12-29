import {createHash} from 'node:crypto';
import type {ImageAttachment, Message} from '@/types/core';

/**
 * Images a provider refused to process, for the rest of the process. They stay
 * in the conversation history, so without this every later request would carry
 * them again and fail the same way. Keyed by provider and model, because
 * another model may accept them.
 */
const rejectedImages = new Set<string>();

const NOTE =
	'[Image not sent: the provider could not process it. The file may be damaged, too large or in an unsupported format.]';

function imageKey(modelKey: string, image: ImageAttachment): string {
	const digest = createHash('sha256').update(image.data).digest('hex');
	return `${modelKey}\u0000${digest}`;
}

/**
 * Record which images of a refused request to leave out from now on. The error
 * does not reliably say which one is at fault. Earlier requests went through
 * with the older images, so blame the newest message group that has any; the
 * retry works back through the history if that was not it.
 *
 * @returns false when the request carried no images
 */
export function rejectNewestImages(
	modelKey: string,
	sent: readonly Message[],
): boolean {
	let newest = sent.length - 1;
	while (newest >= 0 && !sent[newest].images?.length) newest--;
	if (newest < 0) return false;

	// Parallel tool results arrive together, so they are judged together.
	let first = newest;
	if (sent[newest].role === 'tool') {
		while (sent[first - 1]?.role === 'tool') first--;
	}
	for (const message of sent.slice(first, newest + 1)) {
		for (const image of message.images ?? []) {
			rejectedImages.add(imageKey(modelKey, image));
		}
	}
	return true;
}

/** Replace images this model already refused with a note saying so. */
export function dropRejectedImages(
	modelKey: string,
	messages: Message[],
): Message[] {
	if (rejectedImages.size === 0) return messages;
	return messages.map(message => {
		if (!message.images?.length) return message;
		const images = message.images.filter(
			image => !rejectedImages.has(imageKey(modelKey, image)),
		);
		if (images.length === message.images.length) return message;
		const content = `${message.content}\n${NOTE}`;
		if (images.length > 0) return {...message, content, images};
		const {images: _images, externalFrameClose, ...rest} = message;
		return {
			...rest,
			content: externalFrameClose
				? `${content}\n${externalFrameClose}`
				: content,
		};
	});
}
