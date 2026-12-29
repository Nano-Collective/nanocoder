/**
 * /copy command
 * Copies the last assistant response to the system clipboard.
 * `/copy code` copies just the last fenced code block from that response.
 * `/copy prompt` copies the last prompt the user wrote.
 */
import {isUserPrompt} from '@/commands/user-prompt';
import {errorMsg, successMsg, warningMsg} from '@/components/message-factory';
import type {Command} from '@/types/commands';
import type {Message} from '@/types/core';
import {type ClipboardRoute, copyTextToClipboard} from '@/utils/clipboard';
import {stripTurnContext} from '@/utils/turn-context';

function findLastAssistantContent(messages: Message[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === 'assistant' && message.content) {
			return message.content;
		}
	}
	return undefined;
}

async function copyLastPrompt(messages: Message[]) {
	const prompt = [...messages].reverse().find(isUserPrompt);
	if (!prompt) {
		return warningMsg('No prompt to copy yet.', 'copy');
	}

	const text = stripTurnContext(prompt.content);
	if (!text.trim()) {
		return warningMsg('The last prompt has no text to copy.', 'copy');
	}

	let route: ClipboardRoute;
	try {
		route = await copyTextToClipboard(text);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return errorMsg(`Failed to copy to clipboard: ${detail}`, 'copy');
	}

	return successMsg(
		copiedMessage(
			route,
			'last prompt',
			`${text.length.toLocaleString()} characters`,
		),
		'copy',
	);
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
	// Collected as [offset, code] and sorted by offset: running one pattern
	// after the other would otherwise list every backtick block before every
	// tilde block, so "the last block" and `/copy code <n>` would both point
	// at the wrong text in a reply that mixes the two fence characters.
	const found: Array<[number, string]> = [];
	// The docs say this mirrors `source/markdown-parser/index.ts`, and the two
	// have to agree or `/copy code <n>` counts a different set of blocks than
	// the reader sees. Same shape as the parser's: either fence character, a
	// run of three or more, closed by a run of at least the same character and
	// length, and a free-form info string (`json title="a.json"`,
	// `python:main.py`) instead of a bare language word.
	//
	// A backtick fence may not carry a backtick in its info string, so an
	// inline ```` ```npm test``` ```` on a line does not open a block here
	// either. The tilde fence has no such rule, so it keeps the free-form
	// info string.
	const patterns = [
		/^([ \t]*)(`{3,})[^`\r\n]*\r?\n([\s\S]*?)^\1\2`*[ \t]*$/gm,
		/^([ \t]*)(~{3,})[^\r\n]*\r?\n([\s\S]*?)^\1\2~*[ \t]*$/gm,
	];
	for (const pattern of patterns) {
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(markdown)) !== null) {
			const indent = match[1] ?? '';
			let code = match[3] ?? '';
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
			found.push([match.index, code]);
		}
	}
	return found.sort((a, b) => a[0] - b[0]).map(([, code]) => code);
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
			return warningMsg(
				'Too many arguments. Usage: /copy [code|prompt]',
				'copy',
			);
		}

		if (argument === 'prompt') {
			return copyLastPrompt(messages);
		}

		if (args.length === 1 && argument !== 'code') {
			return warningMsg(
				`Unknown option "${args[0]}". Usage: /copy [code|prompt]`,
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
				`${content.length.toLocaleString()} characters`,
			),
			'copy',
		);
	},
};
