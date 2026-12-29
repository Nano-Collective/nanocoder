/**
 * /copy command
 * Copies the last assistant response to the system clipboard.
 * `/copy code [n|all]` copies one fenced code block (the last by default) or
 * all of them from that response.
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
 * cleanly. Blocks are returned in reading order.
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

const USAGE = '/copy [code [n|all]]';
const CODE_USAGE = '/copy code [n|all]';

type CodeBlockSelection =
	| {kind: 'last'}
	| {kind: 'index'; index: number}
	| {kind: 'all'};

type CopyRequest =
	| {kind: 'response'}
	| {kind: 'code'; selection: CodeBlockSelection}
	| {kind: 'invalid'; warning: string};

function parseCopyArgs(args: string[]): CopyRequest {
	const [target, selector] = args;
	if (args.length > 2) {
		return {kind: 'invalid', warning: `Too many arguments. Usage: ${USAGE}`};
	}
	if (target === undefined) {
		return {kind: 'response'};
	}
	if (target.toLowerCase() !== 'code') {
		return {
			kind: 'invalid',
			warning: `Unknown option "${target}". Usage: ${USAGE}`,
		};
	}
	if (selector === undefined) {
		return {kind: 'code', selection: {kind: 'last'}};
	}
	if (selector.toLowerCase() === 'all') {
		return {kind: 'code', selection: {kind: 'all'}};
	}
	if (/^-?\d+$/.test(selector)) {
		return {
			kind: 'code',
			selection: {kind: 'index', index: Number.parseInt(selector, 10)},
		};
	}
	return {
		kind: 'invalid',
		warning: `Unknown code block "${selector}". Usage: ${CODE_USAGE}`,
	};
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function selectCodeBlocks(
	blocks: string[],
	selection: CodeBlockSelection,
): {code: string; subject: string} | undefined {
	const total = blocks.length;
	if (selection.kind === 'all') {
		return {code: blocks.join('\n\n'), subject: plural(total, 'code block')};
	}
	const position =
		selection.kind === 'last'
			? total
			: selection.index < 0
				? total + selection.index + 1
				: selection.index;
	const code = blocks[position - 1];
	if (position < 1 || code === undefined) {
		return undefined;
	}
	return {code, subject: `code block ${position} of ${total}`};
}

export const copyCommand: Command = {
	name: 'copy',
	description:
		'Copy the last assistant response to the clipboard (/copy code [n|all] for its code blocks)',
	handler: async (args, messages) => {
		const request = parseCopyArgs(args);

		if (request.kind === 'invalid') {
			return warningMsg(request.warning, 'copy');
		}

		const content = findLastAssistantContent(messages);

		if (!content) {
			return warningMsg('No assistant response to copy yet.', 'copy');
		}

		if (request.kind === 'code') {
			const blocks = extractCodeBlocks(content);

			if (blocks.length === 0) {
				return warningMsg('No code blocks found in the last response.', 'copy');
			}

			const selected = selectCodeBlocks(blocks, request.selection);

			if (!selected) {
				return warningMsg(
					`The last response has ${plural(blocks.length, 'code block')}. Usage: ${CODE_USAGE}`,
					'copy',
				);
			}

			let route: ClipboardRoute;
			try {
				route = await copyTextToClipboard(selected.code);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				return errorMsg(`Failed to copy to clipboard: ${detail}`, 'copy');
			}

			const lineCount =
				selected.code === '' ? 0 : selected.code.split('\n').length;
			return successMsg(
				copiedMessage(route, selected.subject, plural(lineCount, 'line')),
				'copy',
			);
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
