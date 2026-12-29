import React from 'react';
import {
	errorMsg,
	infoMsg,
	successMsg,
	warningMsg,
} from '@/components/message-factory';
import RewindConfirm from '@/components/rewind-confirm';
import RewindPicker from '@/components/rewind-picker';
import {
	getSessionTimeline,
	listRewindPoints,
	messagesAfterRewind,
	planRewind,
	promptTitle,
	type RewindMode,
	type RewindPoint,
	restoreConversation,
	restoreFiles,
} from '@/services/rewind';
import type {CommandContext, StatefulCommand} from '@/types/index';
import type {TimelineRevertPlan} from '@/types/timeline';
import {prefillComposer} from '@/utils/composer-draft';
import {formatError} from '@/utils/error-formatter';
import {generateKey} from '@/utils/key-generator';

/**
 * Restore the workspace and/or the conversation to just before `point`, then
 * hand the prompt back to the composer.
 *
 * Files first: `restoreFiles` also drops the timeline entries of the prompt and
 * later ones, so a failure there leaves the conversation untouched rather than
 * two records disagreeing about what is on disk. `restoreConversation` is only
 * needed for the conversation-only mode; in the combined mode the file restore
 * has already discarded those entries.
 */
async function applyRewind(
	timeline: NonNullable<ReturnType<typeof getSessionTimeline>>,
	point: RewindPoint,
	mode: RewindMode,
	messages: CommandContext['messages'],
	context: CommandContext,
	overwrite: string[] = [],
): Promise<void> {
	let filesRestored: string[] = [];
	let filesFailed: string[] = [];
	let filesKept: string[] = [];

	try {
		if (mode !== 'conversation') {
			const result = await restoreFiles(timeline, point, overwrite);
			filesRestored = result.filesRestored;
			filesFailed = result.filesFailed;
			filesKept = result.filesKept;
		}

		if (mode !== 'files') {
			const kept = messagesAfterRewind(messages, point);
			// An empty conversation is a new one, so autosave never saves this
			// session again. Without this the file keeps the last debounced save,
			// which can be from the middle of a turn.
			if (kept.length === 0) await context.flushSession?.();
			context.setMessages(kept);
			if (mode === 'conversation') {
				await restoreConversation(timeline, point);
			}
			prefillComposer(point.promptText);
		}

		const parts: string[] = [];
		if (mode !== 'conversation') {
			parts.push(`${filesRestored.length} file(s) restored`);
		}
		if (mode !== 'files') {
			parts.push(
				`${Math.max(0, messages.length - point.messageIndex)} message(s) removed`,
			);
		}

		context.addToChatQueue(
			successMsg(
				`✓ Rewound to before "${promptTitle(point.promptText) || '(empty prompt)'}": ${parts.join(', ')}${
					mode !== 'files' ? '. The prompt is back in the input.' : ''
				}`,
				'rewind-success',
			),
		);

		if (filesFailed.length > 0) {
			context.addToChatQueue(
				warningMsg(
					`Could not restore ${filesFailed.length} file(s): ${filesFailed.join(', ')}. The other restored files were written.`,
					'rewind-partial',
				),
			);
		}

		if (filesKept.length > 0) {
			context.addToChatQueue(
				warningMsg(
					`Left ${filesKept.length} file(s) as they are, because they may hold changes the agent did not make: ${filesKept.join(', ')}.`,
					'rewind-kept',
				),
			);
		}

		if (mode !== 'conversation' && filesRestored.length > 0) {
			context.addToChatQueue(
				warningMsg(
					'Bash side effects from the undone turn are not reverted.',
					'rewind-bash-note',
				),
			);
		}
	} catch (error) {
		context.addToChatQueue(
			errorMsg(
				`Rewind failed after restoring ${filesRestored.length} file(s)${
					filesRestored.length > 0 ? `: ${filesRestored.join(', ')}` : ''
				}. ${formatError(error)}`,
				'rewind-error',
			),
		);
	}
}

export const rewindCommand: StatefulCommand = {
	name: 'rewind',
	description:
		'Restore files and conversation to before an earlier prompt, with the prompt back in the input',
	run: async context => {
		const sessionId = context.handlerMetadata().sessionId;
		if (!sessionId) {
			context.addToChatQueue(
				errorMsg(
					'Rewind needs a session. Start chatting first.',
					'rewind-error',
				),
			);
			return 'done';
		}

		const timeline = getSessionTimeline(sessionId);
		if (!timeline) {
			context.addToChatQueue(
				errorMsg(
					'Rewind is unavailable in this workspace: its timeline could not be opened.',
					'rewind-error',
				),
			);
			return 'done';
		}

		let points: RewindPoint[];
		try {
			points = await listRewindPoints(timeline, context.messages);
		} catch (error) {
			context.addToChatQueue(
				errorMsg(
					`Could not read the timeline: ${formatError(error)}`,
					'rewind-error',
				),
			);
			return 'done';
		}

		if (points.length === 0) {
			context.addToChatQueue(
				infoMsg(
					'No prompts to rewind to yet. Prompts are recorded as they are sent, from the version of Nanocoder that has /rewind.',
					'rewind-info',
				),
			);
			return 'done';
		}

		context.setLiveComponentCapturesInput(true);

		const until = new Promise<void>(resolve => {
			const close = () => {
				context.setLiveComponent(null);
				context.setLiveComponentCapturesInput(false);
				resolve();
			};

			const confirmAndApply = (
				point: RewindPoint,
				mode: RewindMode,
				plan: TimelineRevertPlan,
			) => {
				context.setLiveComponent(
					React.createElement(RewindConfirm, {
						key: generateKey('rewind-confirm'),
						point,
						plan,
						onConfirm: (overwrite: boolean) => {
							void (async () => {
								try {
									await applyRewind(
										timeline,
										point,
										mode,
										context.messages,
										context,
										// By name, from the list on screen: a file that
										// changes after this is still left alone.
										overwrite ? plan.keep.map(file => file.path) : [],
									);
								} finally {
									close();
								}
							})();
						},
						onCancel: close,
					}),
				);
			};

			context.setLiveComponent(
				React.createElement(RewindPicker, {
					key: generateKey('rewind-picker'),
					points,
					currentMessageCount: context.messages.length,
					onCancel: close,
					onSelect: (point: RewindPoint, mode: RewindMode) => {
						void (async () => {
							let delegatedToConfirm = false;
							try {
								// Ask for confirmation on the exact file set before
								// writing. Conversation-only touches no files.
								if (mode !== 'conversation') {
									const plan = await planRewind(timeline, point);
									if (
										plan.restore.length +
											plan.remove.length +
											plan.keep.length >
										0
									) {
										confirmAndApply(point, mode, plan);
										delegatedToConfirm = true;
										return;
									}
								}

								await applyRewind(
									timeline,
									point,
									mode,
									context.messages,
									context,
								);
							} catch (error) {
								context.addToChatQueue(
									errorMsg(
										`Could not plan the rewind: ${formatError(error)}`,
										'rewind-error',
									),
								);
							} finally {
								if (!delegatedToConfirm) close();
							}
						})();
					},
				}),
			);
		});

		return {until};
	},
};
