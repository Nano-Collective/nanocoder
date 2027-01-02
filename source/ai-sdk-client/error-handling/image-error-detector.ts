import {extractRootError} from './error-extractor.js';

const IMAGE_TERMS =
	/\b(image|images|image_url|vision|multimodal|multi-modal)\b/i;

const REJECTION_TERMS =
	/not support|unsupported|does not support|doesn'?t support|only supported|not a multimodal|not enabled|not allowed|missing data required|mmproj|cannot (?:process|accept|handle)/i;

// The image is at fault, not the model: the bytes could not be decoded, or the
// format is not accepted.
const BAD_IMAGE =
	/(?:could not|couldn'?t|can'?t|cannot|unable to|failed to) (?:process|decode|load|read|parse|open|identify)(?: (?:the|this|an?|your|input|provided|base64))* image\b(?! (?:input|content))|(?:invalid|corrupt(?:ed)?|malformed|unsupported)[ _](?:base64[ _])?image(?![a-z]|_url| input)|\bvalid image|\bimage is valid|image[ _](?:format|media type)/i;

/** Statuses a provider uses for a request whose content it will not take. */
const BAD_REQUEST_STATUSES = new Set([400, 413, 422]);

function errorText(error: unknown): string {
	if (!(error instanceof Error)) {
		return typeof error === 'string' ? error : '';
	}
	// APICallError keeps the server's explanation in responseBody; the
	// message alone is often just the status text ("Internal Server Error").
	const body = (error as {responseBody?: unknown}).responseBody;
	return typeof body === 'string' ? `${error.message}\n${body}` : error.message;
}

/**
 * Detects a provider rejecting a request because it carries image input the
 * model cannot take, e.g. llama.cpp's "image input is not supported - hint:
 * ... mmproj", LM Studio's "Model does not support images", vLLM's "is not a
 * multimodal model" or OpenAI's "image_url is only supported by certain
 * models". Checks the thrown error, its root cause, and any errors the stream
 * reported via onError.
 */
export function isImageSupportError(
	error: unknown,
	streamingErrors: readonly Error[] = [],
): boolean {
	const candidates = [error, extractRootError(error), ...streamingErrors];
	return candidates.some(candidate => {
		const text = errorText(candidate);
		return (
			IMAGE_TERMS.test(text) &&
			REJECTION_TERMS.test(text) &&
			!BAD_IMAGE.test(text)
		);
	});
}

/**
 * Detects a provider rejecting one of the images in a request (damaged file,
 * wrong format, too large) as opposed to image input as such. Any "bad request"
 * that talks about an image counts, because the image would stay in the history
 * and fail every later request too. Context-length errors can mention image
 * tokens and are left to compaction.
 */
export function isInvalidImageError(
	error: unknown,
	streamingErrors: readonly Error[] = [],
): boolean {
	if (isImageSupportError(error, streamingErrors)) return false;
	const candidates = [error, extractRootError(error), ...streamingErrors];
	return candidates.some(candidate => {
		const text = errorText(candidate);
		if (BAD_IMAGE.test(text)) return true;
		const status = (candidate as {statusCode?: unknown} | null | undefined)
			?.statusCode;
		return (
			typeof status === 'number' &&
			BAD_REQUEST_STATUSES.has(status) &&
			IMAGE_TERMS.test(text) &&
			!/context|token/i.test(text)
		);
	});
}
