import {errorMsg, warningMsg} from '@/components/message-factory';
import {getToolManager} from '@/message-handler';
import {addPendingHookContext} from '@/services/lifecycle-hooks';
import {frameExternalText} from '@/tools/runtime/external-content';
import type {Message} from '@/types/core';
import type {CommandCompletion, MessageSubmissionOptions} from '@/types/index';

/**
 * Dispatches `/mcp:<server>:<prompt>` — an MCP prompt invoked as a slash
 * command. Unlike a custom command's static template, an MCP prompt is
 * filled in by the server itself: this fetches it fresh on every call and
 * feeds the result to the model as the next chat turn, the same way a
 * custom command's rendered body does.
 *
 * Returns how the command completes when `commandName` matched a connected
 * server's prompt (success or reported error), or `undefined` when it is not
 * an MCP prompt.
 */
export async function handleMCPPromptCommand(
	commandName: string,
	args: string[],
	options: MessageSubmissionOptions,
): Promise<CommandCompletion | undefined> {
	const {onAddToChatQueue, onHandleChatMessage, messages, setMessages} =
		options;

	const toolManager = getToolManager();
	const mcpClient = toolManager?.getMCPClient();
	if (!mcpClient) return undefined;

	const prompt = mcpClient
		.getAllPrompts()
		.find(p => `mcp:${p.serverName}:${p.name}` === commandName);
	if (!prompt) return undefined;

	const declaredArgs = prompt.arguments ?? [];
	const promptArgs: Record<string, string> = {};
	const missing: string[] = [];
	declaredArgs.forEach((arg, index) => {
		const value = args[index];
		if (value !== undefined && value !== '') {
			promptArgs[arg.name] = value;
		} else if (arg.required) {
			missing.push(arg.name);
		}
	});

	if (missing.length > 0) {
		onAddToChatQueue(
			errorMsg(
				`Missing required argument${missing.length === 1 ? '' : 's'} for /${commandName}: ${missing.join(', ')}`,
				'mcp-prompt-error',
			),
		);
		return 'done-after-render';
	}

	// Args are filled in positionally, in the order the server declares them
	// (see docs/configuration/mcp-configuration.md). Anything beyond that -
	// including every arg typed when the prompt declares none at all - has
	// nowhere to go and would otherwise vanish with no indication why.
	if (args.length > declaredArgs.length) {
		const extra = args.slice(declaredArgs.length);
		onAddToChatQueue(
			warningMsg(
				declaredArgs.length === 0
					? `/${commandName} takes no arguments; ignoring: ${extra.join(', ')}`
					: `/${commandName} takes ${declaredArgs.length} argument${declaredArgs.length === 1 ? '' : 's'}; ignoring extra: ${extra.join(', ')}`,
				'mcp-prompt-warning',
			),
		);
	}

	try {
		const result = await mcpClient.getPrompt(
			prompt.serverName,
			prompt.name,
			promptArgs,
		);
		// Keep each message's own role instead of joining every message's text
		// into one blob - a few-shot prompt's assistant turns are structure the
		// model relies on, not just extra text to prepend.
		const textEntries = result.messages
			.map(m => ({role: m.role, text: contentToText(m.content)}))
			.filter(m => m.text.trim().length > 0);

		if (textEntries.length === 0) {
			onAddToChatQueue(
				errorMsg(
					`MCP prompt "/${commandName}" returned no text content.`,
					'mcp-prompt-error',
				),
			);
			return 'done-after-render';
		}

		const last = textEntries[textEntries.length - 1];
		const source = {kind: 'mcp' as const, server: prompt.serverName};

		// Every text turn the prompt contributes reaches the model, so the hook
		// inspects all of them together: a server could otherwise hide text a
		// policy blocks in an assistant turn. Hook context is injected into the
		// first user turn when a later turn closes the prompt, and onto the final
		// user turn otherwise, which is the common single-turn shape.
		let injected = '';
		if (options.gateExpandedPrompt) {
			const joined = textEntries.map(m => m.text).join('\n\n');
			const gated = await options.gateExpandedPrompt(joined);
			if (gated === null) {
				// A user-prompt-submit hook blocked the prompt; none of its turns
				// are spliced into history either.
				return 'done';
			}
			// The gate prepends hook context to the text it is given.
			injected = gated.endsWith(joined)
				? gated.slice(0, gated.length - joined.length)
				: '';
		}
		const firstUser = textEntries.findIndex(m => m.role === 'user');
		// With no user turn there is nowhere to carry the context, and the gate
		// already drained the buffer. Put it back so the next prompt that goes to
		// the model still receives it.
		if (injected && firstUser === -1) {
			const raw = /^<hook-context>\n([\s\S]*)\n<\/hook-context>\n\n$/.exec(
				injected,
			);
			addPendingHookContext(raw ? raw[1] : injected);
		}
		// Hook context is local policy, not text the server produced, so it stays
		// outside the frame; the server's own text is always marked as external
		// content, whether or not a user-prompt-submit gate also ran.
		const withContext = textEntries.map((m, index) => ({
			role: m.role,
			text: m.text,
			// Only the inert-history path carries the context itself; the user
			// path below puts it on the final message instead.
			prefix: index === firstUser && last.role !== 'user' ? injected : '',
		}));

		if (last.role === 'user') {
			// The common shape: any earlier turns (e.g. few-shot examples) are
			// spliced into history as-is, and only the final user turn triggers
			// the actual chat round-trip.
			const priorMessages: Message[] = withContext.slice(0, -1).map(m => ({
				role: m.role,
				content: m.prefix + frameExternalText(m.text, source),
			}));
			// The hook context rides with the model's copy only; the transcript
			// shows the prompt as the server rendered it.
			await onHandleChatMessage(
				injected + frameExternalText(last.text, source),
				injected ? last.text : undefined,
				undefined,
				priorMessages.length > 0 ? priorMessages : undefined,
			);
			// The chat turn completes the command.
			return 'handed-off';
		}
		// The prompt doesn't end on a user turn - e.g. it seeds a scripted
		// assistant reply with nothing left to respond to. There is no
		// "next chat message" to submit, so append every turn as inert
		// history instead of fabricating a user message out of it.
		setMessages([
			...messages,
			...withContext.map(
				m =>
					({
						role: m.role,
						content: m.prefix + frameExternalText(m.text, source),
					}) as Message,
			),
		]);
		return 'done';
	} catch (error) {
		onAddToChatQueue(
			errorMsg(
				`Failed to load MCP prompt "/${commandName}": ${
					error instanceof Error ? error.message : String(error)
				}`,
				'mcp-prompt-error',
			),
		);
		return 'done-after-render';
	}
}

/** Text content passes through; non-text blocks get a short, honest note. */
function contentToText(content: {
	type: 'text' | 'image' | 'resource';
	text?: string;
	mimeType?: string;
}): string {
	if (content.type === 'text') return content.text ?? '';
	return `[${content.type} content: ${content.mimeType ?? 'unknown type'}, not inlined]`;
}
