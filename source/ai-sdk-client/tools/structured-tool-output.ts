import type {AISDKCoreTool} from '@/types/index';
import {extractToolSchema} from './tool-schema-extract.js';

/** Name the server reports for the envelope schema in `response_format`. */
export const TOOL_CALL_SCHEMA_NAME = 'nanocoder_tool_call';

/** Field the model uses to finish without calling a tool. */
export const FINAL_ANSWER_FIELD = 'response';

/**
 * Appended to the system prompt when the schema is in force. Constrained
 * decoding alone cannot tell the model how to finish: without a branch it can
 * only ever emit tool calls, so every conversation would run to its turn cap.
 */
export const STRUCTURED_FINAL_ANSWER_GUIDANCE =
	'\n\n## FINISHING WITHOUT A TOOL\n\nWhen you are done and need no more tools, reply with exactly one JSON object in this shape instead of a tool call:\n\n```\n{"response": "your final answer"}\n```\n';

type JSONSchema = Record<string, unknown>;

/**
 * Builds the JSON Schema for one fallback tool call: the `{name, arguments}`
 * envelope the JSON parser already expects, constrained to a single tool.
 *
 * A branch per tool (rather than one `name` enum plus a shared `arguments`
 * oneOf) keeps name and arguments correlated, so constrained decoding cannot
 * pair `read_file` with `write_file`'s parameters.
 */
function buildToolBranch(name: string, tool: AISDKCoreTool): JSONSchema {
	const argumentsSchema = (extractToolSchema(tool) ?? {
		type: 'object',
		properties: {},
	}) as JSONSchema;

	return {
		type: 'object',
		properties: {
			name: {type: 'string', enum: [name]},
			arguments: argumentsSchema,
		},
		required: ['name', 'arguments'],
		additionalProperties: false,
	};
}

/**
 * The branch that lets the model finish. A schema of tool envelopes alone
 * would force a call on every reply, so the agent could never answer and the
 * loop would end on its turn cap instead of the task.
 */
function buildFinalAnswerBranch(): JSONSchema {
	return {
		type: 'object',
		properties: {[FINAL_ANSWER_FIELD]: {type: 'string'}},
		required: [FINAL_ANSWER_FIELD],
		additionalProperties: false,
	};
}

/**
 * Builds the schema passed to an OpenAI-compatible server as
 * `response_format.json_schema` when `structuredToolOutput` is on and tune is
 * in JSON tool mode.
 *
 * The envelope follows `formatToolsForJSONPrompt`/`parseJSONToolCalls`:
 * `{"name": "<tool>", "arguments": {...}}`, plus a final-answer branch. All
 * branches are closed objects, so the shape tells them apart. Returns
 * undefined when no tools are offered, since there is nothing to constrain.
 */
export function buildStructuredToolOutputSchema(
	tools: Record<string, AISDKCoreTool>,
): JSONSchema | undefined {
	const names = Object.keys(tools);
	if (names.length === 0) return undefined;

	return {
		type: 'object',
		oneOf: [
			...names.map(name => buildToolBranch(name, tools[name])),
			buildFinalAnswerBranch(),
		],
	};
}

/**
 * Turns a final-answer reply into the plain text the turn engine expects.
 * Tool envelopes, prose from a server that ignored the schema, and anything
 * that does not parse are returned unchanged.
 */
export function unwrapStructuredFinalAnswer(content: string): string {
	let candidate = content.trim();
	const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(candidate);
	if (fenced?.[1]) candidate = fenced[1].trim();
	if (!candidate.startsWith('{')) return content;
	try {
		const parsed = JSON.parse(candidate) as Record<string, unknown>;
		const answer = parsed?.[FINAL_ANSWER_FIELD];
		return typeof answer === 'string' ? answer : content;
	} catch {
		return content;
	}
}

/** Name of the envelope key the schema's final-answer branch uses. */
const RESPONSE_KEY = '"response"';

type Decision =
	| {kind: 'wait'}
	| {kind: 'pass'}
	| {kind: 'answer'; start: number};

/**
 * Decides whether the stream so far is still a prefix of a final-answer
 * envelope. Leading whitespace is allowed before `{`, as is whitespace around
 * the key, colon and opening quote.
 */
function classify(buffer: string): Decision {
	const length = buffer.length;
	let index = 0;
	const skipWhitespace = () => {
		while (index < length && /\s/.test(buffer[index] ?? '')) index++;
	};

	skipWhitespace();
	if (index >= length) return {kind: 'wait'};
	if (buffer[index] !== '{') return {kind: 'pass'};
	index++;

	skipWhitespace();
	if (index >= length) return {kind: 'wait'};
	const rest = buffer.slice(index);
	const available = Math.min(rest.length, RESPONSE_KEY.length);
	if (rest.slice(0, available) !== RESPONSE_KEY.slice(0, available)) {
		return {kind: 'pass'};
	}
	if (rest.length < RESPONSE_KEY.length) return {kind: 'wait'};
	index += RESPONSE_KEY.length;

	skipWhitespace();
	if (index >= length) return {kind: 'wait'};
	if (buffer[index] !== ':') return {kind: 'pass'};
	index++;

	skipWhitespace();
	if (index >= length) return {kind: 'wait'};
	if (buffer[index] !== '"') return {kind: 'pass'};
	index++;

	return {kind: 'answer', start: index};
}

/**
 * Incremental display filter for a streaming reply. While the text is still
 * a final-answer envelope (`{"response": "..."}`), only the decoded string
 * is emitted, so neither the TUI nor `--plain` shows the raw JSON wrapper.
 * Anything else (a tool envelope, prose, other JSON) passes through
 * unchanged as soon as the text can no longer be the envelope. Text stays
 * buffered only until that decision is certain.
 */
export function createStructuredFinalAnswerStreamFilter() {
	let state: 'deciding' | 'answer' | 'pass' | 'done' = 'deciding';
	let held = '';

	// JSON string decoder state, used only in `answer` mode.
	let escaping: 'none' | 'escape' | 'unicode' = 'none';
	let unicodeHex = '';

	const decode = (input: string): string => {
		let output = '';
		for (const char of input) {
			if (state !== 'answer') break;
			if (escaping === 'unicode') {
				if (/[0-9a-fA-F]/.test(char) && unicodeHex.length < 4) {
					unicodeHex += char;
					if (unicodeHex.length === 4) {
						output += String.fromCharCode(Number.parseInt(unicodeHex, 16));
						escaping = 'none';
						unicodeHex = '';
					}
				} else {
					// Not a valid \u escape: show what arrived rather than drop it.
					output += `\\u${unicodeHex}${char}`;
					escaping = 'none';
					unicodeHex = '';
				}
				continue;
			}
			if (escaping === 'escape') {
				escaping = 'none';
				switch (char) {
					case 'n':
						output += '\n';
						break;
					case 't':
						output += '\t';
						break;
					case 'r':
						output += '\r';
						break;
					case 'b':
						output += '\b';
						break;
					case 'f':
						output += '\f';
						break;
					case 'u':
						escaping = 'unicode';
						unicodeHex = '';
						break;
					case '"':
					case '\\':
					case '/':
						output += char;
						break;
					default:
						output += char;
				}
				continue;
			}
			if (char === '\\') {
				escaping = 'escape';
				continue;
			}
			if (char === '"') {
				state = 'done';
				break;
			}
			output += char;
		}
		return output;
	};

	return {
		/** Feed the next streamed chunk. Returns the text safe to display now. */
		push(text: string): string {
			if (state === 'pass') return text;
			if (state === 'done') return '';
			if (state === 'answer') return decode(text);

			held += text;
			const decision = classify(held);
			if (decision.kind === 'wait') return '';
			if (decision.kind === 'pass') {
				state = 'pass';
				const output = held;
				held = '';
				return output;
			}
			state = 'answer';
			const content = held.slice(decision.start);
			held = '';
			return decode(content);
		},
		/** Release anything still buffered when the stream ends. */
		flush(): string {
			if (state === 'deciding') {
				state = 'pass';
				const output = held;
				held = '';
				return output;
			}
			if (state !== 'answer') return '';
			let output = '';
			if (escaping === 'escape') output = '\\';
			if (escaping === 'unicode') output = `\\u${unicodeHex}`;
			state = 'done';
			return output;
		},
	};
}

/**
 * The request body field servers such as llama.cpp, vLLM, LM Studio and
 * LocalAI read for schema-constrained JSON output.
 */
export function toResponseFormat(schema: JSONSchema): JSONSchema {
	return {
		type: 'json_schema',
		json_schema: {
			name: TOOL_CALL_SCHEMA_NAME,
			schema,
		},
	};
}
