import {isApprovedPlanMessage} from '@/artifacts/approved-plan';
import {isInternalWalkthroughMessage} from '@/artifacts/walkthrough-lifecycle';
import {BASH_OUTPUT_PREFIX} from '@/constants';
import {isAutoDiagnosticsMessage} from '@/hooks/chat-handler/conversation/auto-diagnostics';
import type {Message} from '@/types/core';
import {stripTurnContext} from '@/utils/turn-context';
import {
	REDACTED,
	redactSecrets,
	SECRET_ENV_NAME,
} from '@/verify/redact-secrets';

/**
 * The `/share` payload: the part of a session worth showing someone else, in
 * a shape that serialises to the same bytes every time for the same session.
 *
 * Determinism rules:
 * - no timestamps or other per-call values (the date lives only in the
 *   generated filename);
 * - fixed key order for every object built here, and sorted keys inside tool
 *   arguments, whose order is whatever the model emitted;
 * - optional fields are omitted rather than written as `null`.
 *
 * System messages are left out: they are nanocoder's prompt scaffolding, not
 * part of the conversation. Image data is left out too (only the media type
 * is kept), so the file stays small and no screenshot is shared by accident.
 *
 * Redaction is one pass over the finished payload (`mapStrings` below) rather
 * than a per-field habit. The payload also carries the provider and model
 * labels and the tool-call ids and names, and a credential can sit in any of
 * them: a provider label built from a key, an MCP server named after a token,
 * a tool-call id derived from one (#2695).
 */

const SHARE_FORMAT = 'nanocoder-share';
const SHARE_FORMAT_VERSION = 1;

export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| {[key: string]: JsonValue};

export interface SharedToolCall {
	id: string;
	name: string;
	arguments: JsonValue;
}

export interface SharedMessage {
	role: 'user' | 'assistant' | 'tool';
	content: string;
	reasoning?: string;
	toolCalls?: SharedToolCall[];
	toolCallId?: string;
	name?: string;
	images?: {mediaType: string}[];
	outcome?: 'completed' | 'cancelled' | 'failed';
	/** Harness notices (errors, cancellations) the model never saw. */
	displayOnly?: true;
}

export interface SharePayload {
	format: typeof SHARE_FORMAT;
	version: typeof SHARE_FORMAT_VERSION;
	provider: string;
	model: string;
	redacted: boolean;
	messages: SharedMessage[];
}

export interface SharePayloadOptions {
	/** Mask secrets in every string of the payload (the default for `/share`). */
	redact: boolean;
	/** Environment scanned for secret-looking values. Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	/** Literal secrets that may not be in the environment (config API keys). */
	extraSecrets?: readonly string[];
}

export interface SharePayloadResult {
	payload: SharePayload;
	/** How many `[REDACTED]` markers redaction added. */
	redactionCount: number;
}

/** `fieldName` is the key of a tool argument when `text` is its value. */
type Transform = (text: string, fieldName?: string) => string;

const SECRET_FIELD =
	/(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)$/i;

/** Rules out references, placeholders, flags and counts such as MAX_TOKENS. */
function isSecretValue(name: string, value: string): boolean {
	if (value.length < 4 || value.includes(REDACTED)) return false;
	if (/^(?:[$<]|(?:true|false|null|undefined|none)$)/i.test(value)) {
		return false;
	}
	return !/^\d+$/.test(value) || /PASS|SECRET/i.test(name);
}

/**
 * Mask the value of an assignment, field or header whose name says it is a
 * secret. The token shapes in redactSecrets cannot catch these: a password has
 * no shape, and a session that printed a `.env` file is full of them.
 */
function maskNamedSecrets(text: string): string {
	return (
		text
			// NAME=value, as in a .env file or a shell command.
			.replace(
				/\b([A-Z][A-Z0-9_]*)=("[^"\n]*"|'[^'\n]*'|[^\s"'`;&|)]+)/g,
				(match, name: string, value: string) => {
					const quote = /^["']/.exec(value)?.[0] ?? '';
					const bare = quote ? value.slice(1, -1) : value;
					return SECRET_ENV_NAME.test(name) && isSecretValue(name, bare)
						? `${name}=${quote}${REDACTED}${quote}`
						: match;
				},
			)
			// "password": "value" and api_key = 'value'.
			.replace(
				/(?<![\w-])([\w-]+)(["']?\s*[:=]\s*)(["'])([^"'\n]*)\3/g,
				(match, name: string, separator: string, quote: string, value) =>
					SECRET_FIELD.test(name) && isSecretValue(name, value)
						? `${name}${separator}${quote}${REDACTED}${quote}`
						: match,
			)
			// Authorization: Basic value and X-Api-Key: value.
			.replace(
				/(?<![\w-])(Authorization\s*:\s*(?:Basic|Token)\s+|X-[\w-]*(?:Key|Token|Secret)\s*:\s*)[^\s"',]{4,}/gi,
				(match, name: string) =>
					match.includes(REDACTED) ? match : `${name}${REDACTED}`,
			)
	);
}

function countMarkers(text: string): number {
	return text.split(REDACTED).length - 1;
}

/**
 * Normalise a tool-argument value: sort object keys so the output does not
 * depend on the order the model emitted them, and drop anything JSON cannot
 * represent. String leaves are left as they are; redaction is a single pass
 * over the finished payload, so it cannot miss one here.
 */
function normaliseJson(value: unknown): JsonValue {
	if (typeof value === 'string') {
		return value;
	}
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value === 'boolean' || value === null) {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(item => normaliseJson(item));
	}
	if (typeof value === 'object') {
		const result: {[key: string]: JsonValue} = {};
		for (const key of Object.keys(value).sort()) {
			const item = (value as Record<string, unknown>)[key];
			if (item === undefined || typeof item === 'function') continue;
			result[key] = normaliseJson(item);
		}
		return result;
	}
	return null;
}

function hasSomethingToShow(message: SharedMessage): boolean {
	return (
		// A tool result with empty output still answers its call.
		message.role === 'tool' ||
		message.content.trim() !== '' ||
		Boolean(message.reasoning?.trim()) ||
		Boolean(message.toolCalls?.length) ||
		Boolean(message.images?.length)
	);
}

function toSharedMessage(message: Message): SharedMessage | null {
	if (message.role === 'system') {
		return null;
	}

	const shared: SharedMessage = {
		role: message.role,
		// Per-turn context was assembled for the model, so a shared transcript
		// shows the user's message as they typed it (#1574).
		content:
			message.role === 'user'
				? stripTurnContext(message.content ?? '')
				: (message.content ?? ''),
	};
	if (message.reasoning?.trim()) {
		shared.reasoning = message.reasoning;
	}
	if (message.role === 'assistant' && message.tool_calls?.length) {
		shared.toolCalls = message.tool_calls.map(call => ({
			id: call.id,
			name: call.function.name,
			arguments: normaliseJson(call.function.arguments ?? {}),
		}));
	}
	if (message.role === 'tool') {
		if (message.tool_call_id) shared.toolCallId = message.tool_call_id;
		if (message.name) shared.name = message.name;
	}
	if (message.images?.length) {
		shared.images = message.images.map(image => ({
			mediaType: image.mediaType,
		}));
	}
	if (message.outcome) {
		shared.outcome = message.outcome;
	}
	if (message.displayOnly) {
		shared.displayOnly = true;
	}

	return hasSomethingToShow(shared) ? shared : null;
}

/**
 * Apply `transform` to every string leaf of an assembled payload, keeping key
 * order (so the output stays byte-stable) and leaving everything that is not a
 * string alone.
 *
 * The payload's own keys are this module's schema names, so they stay as they
 * are. The keys inside `arguments` came from the model: they are transformed
 * too (`inArguments`), and a string under a secret-looking one is masked.
 */
function mapStrings<T>(value: T, transform: Transform, inArguments = false): T {
	if (typeof value === 'string') {
		return transform(value) as unknown as T;
	}
	if (Array.isArray(value)) {
		const items: unknown[] = value.map(item =>
			mapStrings(item, transform, inArguments),
		);
		return items as unknown as T;
	}
	if (typeof value === 'object' && value !== null) {
		const result: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			if (!inArguments) {
				result[key] = mapStrings(item, transform, key === 'arguments');
				continue;
			}
			// Two masked keys must not overwrite each other.
			const masked = transform(key);
			let name = masked;
			for (let n = 2; Object.hasOwn(result, name); n++) {
				name = `${masked} (${n})`;
			}
			result[name] =
				typeof item === 'string'
					? transform(item, key)
					: mapStrings(item, transform, true);
		}
		return result as unknown as T;
	}
	return value;
}

export function buildSharePayload(
	messages: readonly Message[],
	meta: {provider: string; model: string},
	options: SharePayloadOptions,
): SharePayloadResult {
	let redactionCount = 0;
	const env = options.env ?? process.env;
	const extraSecrets = options.extraSecrets ?? [];
	const transform: Transform = options.redact
		? (text, fieldName) => {
				const redacted =
					fieldName !== undefined &&
					SECRET_FIELD.test(fieldName) &&
					isSecretValue(fieldName, text)
						? REDACTED
						: maskNamedSecrets(redactSecrets(text, env, extraSecrets));
				if (redacted !== text) {
					redactionCount += countMarkers(redacted) - countMarkers(text);
				}
				return redacted;
			}
		: text => text;

	const shared: SharedMessage[] = [];
	for (const message of messages) {
		const item = toSharedMessage(message);
		if (item) shared.push(item);
	}

	const payload: SharePayload = {
		format: SHARE_FORMAT,
		version: SHARE_FORMAT_VERSION,
		provider: meta.provider,
		model: meta.model,
		redacted: options.redact,
		messages: shared,
	};

	// Redacting the finished object covers a field added to the payload later,
	// without anyone having to route it through the transform. With --no-redact
	// the transform is the identity, so the payload is returned as built.
	return {
		payload: options.redact ? mapStrings(payload, transform) : payload,
		redactionCount,
	};
}

/**
 * The message that says what the session was about: the first user turn the
 * user actually wrote. Both the generated filename and the page title come
 * from it, so they always describe the same turn. Skipped:
 * - display-only notices (errors, cancellations, an ACP slash command);
 * - the turns nanocoder sends as `role: 'user'` itself: an approved plan, the
 *   internal walkthrough request, post-edit diagnostics and `!bash` output.
 *   They are protocol, not requests, and session titles skip them too.
 */
export function firstUserRequest(
	messages: readonly SharedMessage[],
): SharedMessage | undefined {
	return messages.find(message => {
		if (message.role !== 'user' || message.displayOnly) return false;
		const asMessage: Message = {role: 'user', content: message.content};
		return !(
			isApprovedPlanMessage(asMessage) ||
			isInternalWalkthroughMessage(asMessage) ||
			isAutoDiagnosticsMessage(asMessage) ||
			message.content.startsWith(BASH_OUTPUT_PREFIX)
		);
	});
}

export function serializeSharePayload(payload: SharePayload): string {
	return `${JSON.stringify(payload, null, 2)}\n`;
}
