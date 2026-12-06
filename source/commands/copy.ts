/**
 * /copy command
 * Copies the last assistant response to the system clipboard.
 * `/copy code` copies just the last fenced code block from that response.
 */
import {errorMsg, successMsg, warningMsg} from '@/components/message-factory';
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

/**
 * Extract raw bodies of fenced code blocks from markdown.
 *
 * Mirrors the fence recognition in `source/markdown-parser/index.ts`: both
 * fences must sit at the start of a line (after optional spaces/tabs only)
 * so fences nested inside a blockquote (`> ``` `) are not treated as
 * copyable code. Leading indentation on the opening fence is stripped from
 * each content line so indented fences (e.g. inside a list item) copy
 * cleanly. Matches the VS Code webview behaviour of copying the most
 * recent (last) block — callers pick `blocks[blocks.length - 1]`.
 */
function extractCodeBlocks(markdown: string): string[] {
	const blocks: string[] = [];
	const pattern =
		/^([ \t]*)```[a-zA-Z0-9\-+#]*[ \t]*\r?\n([\s\S]*?)^\1```[ \t]*$/gm;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(markdown)) !== null) {
		const indent = match[1] ?? '';
		let code = match[2] ?? '';
		if (indent) {
			code = code
				.split('\n')
				.map(line =>
					line.startsWith(indent) ? line.slice(indent.length) : line,
				)
				.join('\n');
		}
		// The capture includes the newline before the closing fence; drop one
		// trailing newline to match the webview's `textContent.replace(/\n$/, '')`.
		code = code.replace(/\r?\n$/, '');
		blocks.push(code);
	}
	return blocks;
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
		'Copy the last assistant response to the clipboard (/copy code [n|all] for code blocks)',
	handler: async (args, messages) => {
		const argument = args[0]?.toLowerCase();
		const selector = args[1]?.toLowerCase();

		if (args.length > 2) {
			return warningMsg(
				'Too many arguments. Usage: /copy [code [n|all]]',
				'copy',
			);
		}

		if (selector !== undefined && argument !== 'code') {
			return warningMsg(
				`Unknown option "${args[0]}". Usage: /copy [code [n|all]]`,
				'copy',
			);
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

			// No selector keeps the most recent block, matching the VS Code
			// webview's `/copy code` (last `pre code` of the last turn).
			let code: string;
			let subject: string;
			if (selector === undefined) {
				code = blocks[blocks.length - 1] ?? '';
				subject = 'code block';
			} else if (selector === 'all') {
				code = blocks.join('\n\n');
				subject = 'all code blocks';
			} else {
				const wanted = Number.parseInt(selector, 10);
				// 1-based from the top, negative from the end: -1 is the last.
				const index =
					Number.isNaN(wanted) || wanted === 0
						? -1
						: wanted > 0
							? wanted - 1
							: blocks.length + wanted;
				const picked = index >= 0 ? blocks[index] : undefined;
				if (picked === undefined) {
					return warningMsg(
						`The last response has ${blocks.length} code ${
							blocks.length === 1 ? 'block' : 'blocks'
						}. Usage: /copy code [n|all]`,
						'copy',
					);
				}
				code = picked;
				subject = `code block ${wanted > 0 ? wanted : blocks.length + wanted + 1} of ${blocks.length}`;
			}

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
					subject,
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
				`${content.length.toLocaleString()} characters`,
			),
			'copy',
		);
	},
};
