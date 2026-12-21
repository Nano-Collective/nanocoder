import {extractRootError} from './error-extractor.js';

/**
 * The request field names a server complains about when it cannot accept a
 * schema-constrained response. Kept narrow: a generic 400 that happens to say
 * "JSON" must not disable the feature for the rest of the session.
 */
const STRUCTURED_OUTPUT_PATTERNS = [
	/response_format/i,
	/json_schema/i,
	/json schema/i,
	/structured output/i,
];

function responseBodyText(error: Error): string {
	const body = (error as {responseBody?: unknown}).responseBody;
	if (typeof body === 'string') return body;
	if (body === undefined || body === null) return '';
	try {
		return JSON.stringify(body);
	} catch {
		return '';
	}
}

function mentionsStructuredOutput(error: Error): boolean {
	const text = `${error.message} ${responseBodyText(error)}`;
	return STRUCTURED_OUTPUT_PATTERNS.some(pattern => pattern.test(text));
}

/**
 * Detects a server refusing the `response_format` we sent for the JSON
 * tool-call fallback, so chat can retry once without it instead of failing
 * the turn. Streamed refusals surface as a bare NoOutputGeneratedError, so
 * the errors collected by streamText's onError are checked too.
 */
export function isStructuredOutputRejection(
	error: unknown,
	streamingErrors: readonly Error[] = [],
): boolean {
	const candidates = [error, extractRootError(error), ...streamingErrors];
	return candidates.some(
		candidate =>
			candidate instanceof Error && mentionsStructuredOutput(candidate),
	);
}
