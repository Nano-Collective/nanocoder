/**
 * /copy command
 * Copies the last assistant response to the system clipboard.
 * `/copy code` copies just the last fenced code block from that response.
 */
import {errorMsg, successMsg, warningMsg} from '@/components/message-factory';
import {splitFences} from '@/markdown-parser/fences';
import type {Command} from '@/types/commands';
import type {Message} from '@/types/core';
import {type ClipboardRoute, copyTextToClipboard} from '@/utils/clipboard';

function findLastAssistantContent(messages: Message[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === 'assistant' && message.content) {
			return message.content;
		}
	}
	return undefined;
}

/** Raw bodies of the fenced code blocks, in reading order. */
function extractCodeBlocks(markdown: string): string[] {
	return splitFences(markdown)
		.filter(segment => segment.kind === 'code')
		.map(segment => segment.text);
}

function copiedMessage(
	route: ClipboardRoute,
	subject: string,
	detail: string,
): string {
	if (route === 'osc52') {
		return `Sent ${subject} to the terminal clipboard via OSC 52 (${detail}; the terminal does not confirm receipt)`;
	}
	if (route === 'system-remote-too-large') {
		return `Copied ${subject} to the clipboard of the remote machine (${detail}); text exceeds the OSC 52 size limit`;
	}
	if (route === 'system-remote') {
		return `Copied ${subject} to the clipboard of the remote machine (${detail}); it was not sent to the terminal clipboard`;
	}
	return `Copied ${subject} to clipboard (${detail})`;
}

export const copyCommand: Command = {
	name: 'copy',
	description:
		'Copy the last assistant response to the clipboard (/copy [code] for the last code block)',
	handler: async (args, messages) => {
		const argument = args[0]?.toLowerCase();

		if (args.length > 1) {
			return warningMsg('Too many arguments. Usage: /copy [code]', 'copy');
		}

		if (args.length === 1 && argument !== 'code') {
			return warningMsg(
				`Unknown option "${args[0]}". Usage: /copy [code]`,
				'copy',
			);
		}
		if (argument === 'code') {
			const content = findLastAssistantContent(messages);

			if (!content) {
				return warningMsg('No assistant response to copy yet.', 'copy');
			}

			const blocks = extractCodeBlocks(content);

			if (blocks.length === 0) {
				return warningMsg('No code blocks found in the last response.', 'copy');
			}

			// Copy the most recent block, matching the VS Code webview's
			// `/copy code` (last `pre code` of the last turn).
			const code = blocks[blocks.length - 1] ?? '';

			let route: ClipboardRoute;
			try {
				route = await copyTextToClipboard(code);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				return errorMsg(`Failed to copy to clipboard: ${detail}`, 'copy');
			}

			const lineCount = code === '' ? 0 : code.split('\n').length;
			return successMsg(
				copiedMessage(
					route,
					'code block',
					`${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`,
				),
				'copy',
			);
		}

		const content = findLastAssistantContent(messages);

		if (!content) {
			return warningMsg('No assistant response to copy yet.', 'copy');
		}

		let route: ClipboardRoute;
		try {
			route = await copyTextToClipboard(content);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return errorMsg(`Failed to copy to clipboard: ${detail}`, 'copy');
		}

		return successMsg(
			copiedMessage(
				route,
				'last response',
				`${content.length.toLocaleString('en-US')} characters`,
			),
			'copy',
		);
	},
};
