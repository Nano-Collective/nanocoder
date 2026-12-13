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
