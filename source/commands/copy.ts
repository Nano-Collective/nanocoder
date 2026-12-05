/**
 * /copy command
 * Copies the last assistant response to the system clipboard.
 * `/copy code` copies just the last fenced code block from that response,
 * `/copy code <n>` block n (from 1; negative counts from the end), and
 * `/copy code all` every block, separated by a blank line.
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
 * cleanly. Blocks are returned in reading order; plain `/copy code` takes
 * the last one, matching the VS Code webview.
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

const USAGE = 'Usage: /copy [code [n|all]]';
const CODE_USAGE = 'Usage: /copy code [n|all]';

/**
 * Read the argument after `code`: `all`, or a block number counting from 1
 * (negative counts from the end). No argument means the last block. Returns
 * null for anything else.
 */
function parseBlockSelector(
	argument: string | undefined,
): number | 'all' | null {
	if (argument === undefined) return -1;
	if (argument.toLowerCase() === 'all') return 'all';
	return /^-?\d+$/.test(argument) ? Number(argument) : null;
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
		'Copy the last assistant response to the clipboard (/copy code [n|all] for one code block, or all of them)',
	handler: async (args, messages) => {
		const argument = args[0]?.toLowerCase();

		if (args.length > 2) {
			return warningMsg(`Too many arguments. ${USAGE}`, 'copy');
		}

		if (args.length > 0 && argument !== 'code') {
			return warningMsg(`Unknown option "${args[0]}". ${USAGE}`, 'copy');
		}
		if (argument === 'code') {
			const selector = parseBlockSelector(args[1]);
			if (selector === null) {
				return warningMsg(`Unknown option "${args[1]}". ${CODE_USAGE}`, 'copy');
			}

			const content = findLastAssistantContent(messages);

			if (!content) {
				return warningMsg('No assistant response to copy yet.', 'copy');
			}

			const blocks = extractCodeBlocks(content);

			if (blocks.length === 0) {
				return warningMsg('No code blocks found in the last response.', 'copy');
			}

			let code: string;
			let subject: string;
			if (selector === 'all') {
				code = blocks.join('\n\n');
				subject =
					blocks.length === 1
						? 'code block'
						: `all ${blocks.length} code blocks`;
			} else {
				// 1 is the first block, -1 the last; 0 and anything past either
				// end fall outside the list.
				const index = selector > 0 ? selector - 1 : blocks.length + selector;
				if (index < 0 || index >= blocks.length) {
					const count = `${blocks.length} code ${blocks.length === 1 ? 'block' : 'blocks'}`;
					return warningMsg(
						`The last response has ${count}. ${CODE_USAGE}`,
						'copy',
					);
				}
				code = blocks[index] ?? '';
				subject =
					blocks.length === 1
						? 'code block'
						: `code block ${index + 1} of ${blocks.length}`;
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
