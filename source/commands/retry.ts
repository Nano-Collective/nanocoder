import {isInternalWalkthroughMessage} from '@/artifacts/walkthrough-lifecycle';
import {errorMsg} from '@/components/message-factory';
import {
	ARCHITECT_REVERT_NOTICE_PREFIX,
	BASH_OUTPUT_PREFIX,
	COMPACTION_RETRY_NOTICE,
} from '@/constants';
import {parseCustomCommandArgs} from '@/custom-commands/args';
import {isAutoDiagnosticsMessage} from '@/hooks/chat-handler/conversation/auto-diagnostics';
import {isTurnRecoveryNotice} from '@/hooks/chat-handler/utils/headless-retry-guards';
import {isEvidenceRejectionMessage} from '@/services/completion-ledger';
import type {Message, StatefulCommand} from '@/types/index';
import {stripHookContext, stripTurnContext} from '@/utils/turn-context';

interface RetryArgs {
	model?: string;
	provider?: string;
}

function findRetryTarget(messages: Message[]) {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (
			message?.role !== 'user' ||
			message.displayOnly ||
			message.synthetic ||
			// Legacy shell output is formatted in source/app/utils/app-util.ts.
			message.content.startsWith(BASH_OUTPUT_PREFIX + '\n```\n$ ') ||
			message.content.startsWith(ARCHITECT_REVERT_NOTICE_PREFIX) ||
			message.content === COMPACTION_RETRY_NOTICE ||
			// Summaries are formatted in source/conversation/compaction/llm-summariser.ts.
			message.content.startsWith('<conversation-summary>\n') ||
			isTurnRecoveryNotice(message.content) ||
			isInternalWalkthroughMessage(message) ||
			isAutoDiagnosticsMessage(message) ||
			isEvidenceRejectionMessage(message)
		) {
			continue;
		}

		// Rebuild per-turn context for the retried prompt, including image-only turns.
		const text = stripTurnContext(message.content);
		if (text.trim() || message.images?.length) {
			return {index, text, images: message.images};
		}
	}

	return undefined;
}

const RETRY_USAGE =
	'Usage: /retry [--model <id>] or /retry --provider <name> --model <id>';

const RETRY_FLAGS = {'--model': 'model', '--provider': 'provider'} as const;

// Every argument must be one /retry can use: an argument it cannot read is an
// error, so a typo never re-sends the prompt on a model the user did not pick.
function parseRetryArgs(args: string[]): RetryArgs | {error: string} {
	const parsed: RetryArgs = {};

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? '';
		const equals = arg.indexOf('=');
		const flag = equals === -1 ? arg : arg.slice(0, equals);
		const key = RETRY_FLAGS[flag as keyof typeof RETRY_FLAGS];
		if (!key) {
			return {error: `Unknown argument "${arg}".`};
		}

		// --model <id> or --model=<id>
		let value: string | undefined;
		if (equals === -1) {
			const next = args[index + 1];
			if (next !== undefined && !next.startsWith('--')) {
				value = next;
				index++;
			}
		} else {
			value = arg.slice(equals + 1);
		}
		if (!value) {
			return {error: `${flag} needs a value.`};
		}
		parsed[key] = value;
	}

	if (parsed.provider && !parsed.model) {
		return {error: '--provider needs --model as well.'};
	}

	return parsed;
}

export const retryCommand: StatefulCommand = {
	name: 'retry',
	description:
		'Re-run the last user turn (use --model <id> to switch models first)',
	run: async context => {
		const target = findRetryTarget(context.messages);
		if (!target) {
			context.addToChatQueue(
				errorMsg('No user message to retry yet.', 'retry-error'),
			);
			return 'done';
		}

		// Quote-aware, so `--model "name with spaces"` stays one value.
		const parsed = parseRetryArgs(parseCustomCommandArgs(context.argText));
		if ('error' in parsed) {
			context.addToChatQueue(
				errorMsg(`${parsed.error} ${RETRY_USAGE}`, 'retry-error'),
			);
			return 'done';
		}
		const {model, provider} = parsed;
		if (model) {
			if (!context.switchModel) {
				context.addToChatQueue(
					errorMsg(
						'Model switching is not available in this context.',
						'retry-error',
					),
				);
				return 'done';
			}

			const switched = await context.switchModel(
				provider ?? context.provider,
				model,
			);
			if (!switched) {
				return 'done';
			}
		}

		// findRetryTarget already stripped last turn's <turn-context> block
		// (#1574). A leading <hook-context> block is the previous turn's hook
		// output: the gate adds a fresh one, and the hook must only see the
		// user's own text, so strip it before re-submitting.
		const retryText = stripHookContext(target.text);
		await context.submitChatMessage(retryText, retryText, {
			images: target.images,
			replaceFrom: target.index,
		});
		// The retried chat turn owns its completion signal. Signalling another
		// one here can start the next queued prompt while that turn unwinds.
		return 'handed-off';
	},
};
