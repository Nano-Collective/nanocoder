import {errorMsg, successMsg, warningMsg} from '@/components/message-factory';
import {stripThinkTags} from '@/tool-calling/index';
import {COMMIT_SYSTEM_PROMPT} from '@/tools/git/commit-prompt';
import {execGit, hasStagedChanges, truncateDiff} from '@/tools/git/utils';
import type {Command} from '@/types/commands';
import type {Message} from '@/types/core';
import {type ClipboardRoute, copyTextToClipboard} from '@/utils/clipboard';
import {formatError} from '@/utils/error-formatter';

type CommitDependencies = {
	hasStagedChanges: () => Promise<boolean>;
	execGit: (args: string[]) => Promise<string>;
	writeClipboard: (text: string) => Promise<ClipboardRoute | void>;
};

const defaultDependencies: CommitDependencies = {
	hasStagedChanges,
	execGit,
	writeClipboard: text => copyTextToClipboard(text),
};

const COPY_FLAGS = new Set(['--copy', '-c']);

export function createCommitCommand(
	dependencies: CommitDependencies = defaultDependencies,
): Command {
	return {
		name: 'commit',
		description:
			'Generate a conventional commit message from staged changes (--copy)',
		progressLabel: 'Generating commit message',
		handler: async (args, _messages, metadata) => {
			const unknownFlag = args.find(
				arg => arg.startsWith('-') && !COPY_FLAGS.has(arg.toLowerCase()),
			);

			if (unknownFlag) {
				return warningMsg(
					`Unknown option "${unknownFlag}". Usage: /commit [--copy]`,
					'commit',
				);
			}

			const copyToClipboard = args.some(arg =>
				COPY_FLAGS.has(arg.toLowerCase()),
			);

			const hasChanges = await dependencies.hasStagedChanges();

			if (!hasChanges) {
				return warningMsg('No staged changes to commit.', 'commit');
			}

			const diff = truncateDiff(
				await dependencies.execGit([
					'diff',
					'--cached',
					'--no-ext-diff',
					'--no-color',
				]),
				500,
			);

			const client = metadata.client;

			if (!client) {
				return errorMsg('No active LLM client available.', 'commit');
			}

			const commitMessages: Message[] = [
				{
					role: 'system',
					content: COMMIT_SYSTEM_PROMPT,
				},
				{
					role: 'user',
					content: diff.content,
				},
			];

			try {
				const response = await client.chat(commitMessages, {}, {});

				const commitMessage = stripThinkTags(
					response?.choices?.[0]?.message?.content ?? '',
				).trim();

				if (!commitMessage) {
					return warningMsg(
						'Model returned an empty commit message.',
						'commit',
					);
				}

				if (copyToClipboard) {
					try {
						const route = await dependencies.writeClipboard(commitMessage);
						return successMsg(
							route === 'osc52'
								? `${commitMessage}\n\nSent to the terminal clipboard via OSC 52 (the terminal does not confirm receipt).`
								: route === 'system-remote-too-large'
									? `${commitMessage}\n\nCopied to the clipboard of the remote machine; text exceeds the OSC 52 size limit.`
									: route === 'system-remote'
										? `${commitMessage}\n\nCopied to the clipboard of the remote machine; it was not sent to the terminal clipboard.`
										: `${commitMessage}\n\nCopied to clipboard.`,
							'commit',
						);
					} catch (error) {
						// The message is the valuable part — a headless box or a
						// missing pbcopy/xclip must not throw it away.
						return successMsg(
							`${commitMessage}\n\nCould not copy to clipboard: ${formatError(error)}`,
							'commit',
						);
					}
				}

				return successMsg(commitMessage, 'commit');
			} catch (error) {
				return errorMsg(formatError(error), 'commit');
			}
		},
	};
}

export const commitCommand = createCommitCommand();
