import React from 'react';
import {InfoMessage, SuccessMessage} from '@/components/message-box';
import {errorMsg, infoMsg, successMsg} from '@/components/message-factory';
import {getAppConfig} from '@/config/index';
import {
	resolveAutoCompactSettings,
	setAutoCompactEnabled,
	setAutoCompactStrategy,
	setAutoCompactThreshold,
	summaryAnchorBudget,
} from '@/conversation/compaction/auto-compact';
import {compressionBackup} from '@/conversation/compaction/compression-backup';
import {
	formatInlineToken,
	isRecognizedOverrideKey,
	parseInlineOverrides,
} from '@/conversation/compaction/inline-overrides';
import {summariseWithLLM} from '@/conversation/compaction/llm-summariser';
import {
	COMPRESSION_CONSTANTS,
	compressMessages,
	isThresholdInRange,
} from '@/conversation/compaction/message-compression';
import {clearOldToolResults} from '@/conversation/compaction/tool-result-clearing';
import {getLastBuiltPrompt} from '@/conversation/prompt-builder';
import {getModelContextLimit, getSessionContextLimit} from '@/models/index';
import {runLifecycleHooks} from '@/services/lifecycle-hooks';
import {createTokenizer} from '@/tokenization/index';
import {bumpReadContentGeneration} from '@/tools/runtime/read-tracker';
import type {
	AIProviderConfig,
	CompressionMode,
	CompressionStrategy,
} from '@/types/config';
import type {Message, StatefulCommand} from '@/types/index';
import {formatError} from '@/utils/error-formatter';
import {generateKey} from '@/utils/key-generator';

/**
 * Evaluate a once-scoped threshold gate against current usage. Returns the
 * usage percentage, or null when it cannot be evaluated (unknown tokenizer,
 * unresolvable limit) so the caller fails open to normal compaction.
 *
 * The token sum mirrors the compaction's own `originalTokenCount`
 * (system message included); the limit prefers the session override —
 * which already carries a `?context-max` once-value when one was given,
 * so the two overrides compose.
 */
async function resolveContextLimit(deps: {
	provider: string;
	model: string;
	providerConfig?: AIProviderConfig | null;
}): Promise<number | null> {
	let limit = getSessionContextLimit({
		provider: deps.provider,
		model: deps.model,
	});
	if (limit === null) {
		try {
			limit =
				(await getModelContextLimit(deps.model, {
					providerConfig: deps.providerConfig ?? undefined,
				})) ?? null;
		} catch {
			return null;
		}
	}
	return limit !== null && limit > 0 ? limit : null;
}

async function checkOnceThresholdGate(
	deps: {
		provider: string;
		model: string;
		providerConfig?: AIProviderConfig | null;
	},
	messages: Message[],
): Promise<{usagePct: number} | null> {
	try {
		const tokenizer = createTokenizer(deps.provider, deps.model);
		try {
			const systemMessage: Message = {
				role: 'system',
				content: getLastBuiltPrompt(),
			};
			let totalTokens = 0;
			for (const msg of [systemMessage, ...messages]) {
				totalTokens += tokenizer.countTokens(msg);
			}
			const limit = await resolveContextLimit(deps);
			if (limit === null) {
				return null;
			}
			return {usagePct: (totalTokens / limit) * 100};
		} finally {
			if (tokenizer.free) {
				tokenizer.free();
			}
		}
	} catch {
		return null;
	}
}

/**
 * The /compact command compresses message history to reduce context usage.
 *
 * Available flags:
 * --llm           - Force LLM-based summarisation for this invocation
 * --mechanical    - Force mechanical (regex) compression for this invocation
 * --strategy <s>  - Persist strategy for the session ("llm" or "mechanical")
 * --aggressive    - Aggressive mechanical compression mode
 * --conservative  - Conservative mechanical compression mode
 * --default       - Default balanced mechanical compression mode
 * --preview       - Show compression preview without applying
 * --restore       - Restore messages from pre-compression backup
 * --auto-on       - Enable auto-compact for this session
 * --auto-off      - Disable auto-compact for this session
 * --threshold <n> - Set auto-compact threshold (50-95%) for this session
 *
 * Any other word that does not start with `-` or `?` is focus text for the
 * LLM summariser (`/compact keep the auth decisions`). It overrides
 * `autoCompact.instructions` for this run only. A first focus word that names
 * a flag (`/compact restore`) is rejected: it is a missing `--`, and running a
 * real compaction there would rewrite the history by mistake.
 */
const FLAG_WORDS = new Set([
	'restore',
	'preview',
	'llm',
	'mechanical',
	'default',
	'conservative',
	'aggressive',
	'auto-on',
	'auto-off',
	'threshold',
	'strategy',
	'help',
]);

const COMPACT_USAGE =
	'Usage: /compact [--llm | --mechanical] [--aggressive | --conservative | --default] [--preview] [focus text], or one of --restore, --auto-on, --auto-off, --threshold <n>, --strategy llm|mechanical';

export const compactCommand: StatefulCommand = {
	name: 'compact',
	description:
		'Compress message history (default LLM summary; add focus text to steer it, or use --mechanical, --preview, --restore, --auto-on/off, --threshold <n>, --strategy llm|mechanical)',
	// `onceThreshold` is only set when the user typed `?threshold=` on this
	// invocation (see `getOnceThreshold`). Unlike the session-override store,
	// which cannot tell a once-override from a persisted `/compact
	// --threshold`, it leaves plain `/compact` unconditional.
	run: async context => {
		const {
			addToChatQueue: onAddToChatQueue,
			messages,
			setMessages,
			provider,
			model,
			client,
			providerConfig,
			setIsToolExecuting,
			onceThreshold,
		} = context;
		const trimmed = context.argText.trim();
		const commandArgs = trimmed ? trimmed.split(/\s+/) : [];

		// Defensive: the dispatcher already consumes recognised `?key=value`
		// tokens, but direct callers (and tests) may pass them through. Consume
		// recognised overrides here as well; preserve anything else verbatim so
		// it stays visible in args instead of being silently swallowed.
		const {args: positional, overrides} = parseInlineOverrides(commandArgs);
		const args = [
			...positional,
			...overrides
				.filter(o => !isRecognizedOverrideKey(o.key))
				.map(formatInlineToken),
		];
		// Explicit flags win; otherwise fall back to the same settings auto-compact
		// uses (session overrides, tune, then `autoCompact` config).
		let mode: CompressionMode | null = null;
		let preview = false;
		let strategy: CompressionStrategy | null = null;
		const focusWords: string[] = [];

		for (let i = 0; i < args.length; i++) {
			const arg = args[i];
			if (arg === '--aggressive') {
				mode = 'aggressive';
			} else if (arg === '--conservative') {
				mode = 'conservative';
			} else if (arg === '--preview') {
				preview = true;
			} else if (arg === '--default') {
				mode = 'default';
			} else if (arg === '--restore') {
				const restored = compressionBackup.restore();
				if (restored) {
					setMessages(restored);
					bumpReadContentGeneration();
					onAddToChatQueue(
						successMsg(
							`Restored ${restored.length} messages from backup.`,
							'compact-restore',
						),
					);
					compressionBackup.clearBackup();
				} else {
					onAddToChatQueue(
						errorMsg(
							'No backup available to restore.',
							'compact-restore-error',
						),
					);
				}
				return 'done-after-render';
			} else if (arg === '--auto-on') {
				setAutoCompactEnabled(true);
				onAddToChatQueue(
					successMsg(
						'Auto-compact enabled for this session.',
						'compact-auto-on',
					),
				);
				return 'done-after-render';
			} else if (arg === '--auto-off') {
				setAutoCompactEnabled(false);
				onAddToChatQueue(
					successMsg(
						'Auto-compact disabled for this session.',
						'compact-auto-off',
					),
				);
				return 'done-after-render';
			} else if (arg === '--llm') {
				strategy = 'llm';
			} else if (arg === '--mechanical') {
				strategy = 'mechanical';
			} else if (arg === '--strategy' && i + 1 < args.length) {
				const next = args[i + 1];
				if (next === 'llm' || next === 'mechanical') {
					setAutoCompactStrategy(next);
					onAddToChatQueue(
						successMsg(
							`Auto-compact strategy set to ${next} for this session.`,
							'compact-strategy',
						),
					);
					return 'done-after-render';
				}
				onAddToChatQueue(
					errorMsg(
						'Strategy must be "llm" or "mechanical".',
						'compact-strategy-error',
					),
				);
				return 'done-after-render';
			} else if (arg === '--threshold' && i + 1 < args.length) {
				const thresholdValue = Number.parseFloat(args[i + 1]);
				if (
					Number.isNaN(thresholdValue) ||
					!isThresholdInRange(thresholdValue)
				) {
					onAddToChatQueue(
						errorMsg(
							`Threshold must be a number between ${COMPRESSION_CONSTANTS.MIN_THRESHOLD_PERCENT} and ${COMPRESSION_CONSTANTS.MAX_THRESHOLD_PERCENT}.`,
							'compact-threshold-error',
						),
					);
					return 'done-after-render';
				}
				setAutoCompactThreshold(Math.round(thresholdValue));
				onAddToChatQueue(
					successMsg(
						`Auto-compact threshold set to ${Math.round(thresholdValue)}% for this session.`,
						'compact-threshold',
					),
				);
				return 'done-after-render';
			} else if (!arg.startsWith('-') && !arg.startsWith('?')) {
				// Free text steers the LLM summary. Anything that looks like a flag
				// or an inline override still has to be a recognised one (#2437).
				// Only the first word is checked, so `/compact keep the preview
				// tests` is still focus text.
				const word = arg.toLowerCase();
				if (focusWords.length === 0 && FLAG_WORDS.has(word)) {
					onAddToChatQueue(
						word === 'help'
							? infoMsg(COMPACT_USAGE, 'compact-usage')
							: errorMsg(
									`Unknown argument "${arg}". Did you mean --${word}? ${COMPACT_USAGE}`,
									'compact-args-error',
								),
					);
					return 'done-after-render';
				}
				focusWords.push(arg);
			} else {
				// An argument /compact cannot use (a typo of --preview, say, or
				// --strategy / --threshold with no value) must not fall through to
				// a real compaction: say so and leave the history as it is.
				const problem =
					arg === '--strategy' || arg === '--threshold'
						? `${arg} needs a value.`
						: `Unknown argument "${arg}".`;
				onAddToChatQueue(
					errorMsg(`${problem} ${COMPACT_USAGE}`, 'compact-args-error'),
				);
				return 'done-after-render';
			}
		}

		const inlineFocus = focusWords.join(' ');

		try {
			if (messages.length === 0) {
				onAddToChatQueue(infoMsg('No messages to compact.', 'compact-info'));
				return 'done';
			}

			// Once-scoped threshold gate (`/compact ?threshold=80`): skip the
			// manual compaction when current usage sits below the threshold,
			// mirroring the automatic path's gate in `performAutoCompact`. This
			// is what makes the override observable for the `/compact` run
			// itself. Best-effort — anything unresolvable fails open to the
			// normal unconditional compaction below.
			if (onceThreshold !== undefined) {
				const gate = await checkOnceThresholdGate(
					{
						provider,
						model,
						providerConfig: providerConfig ?? client?.getProviderConfig(),
					},
					messages,
				);
				if (gate && gate.usagePct < onceThreshold) {
					onAddToChatQueue(
						infoMsg(
							`Context at ${Math.round(gate.usagePct)}% — below the once-threshold of ${onceThreshold}% for this command; skipping compaction.`,
							'compact-once-threshold-skip',
						),
					);
					return 'done-after-render';
				}
			}

			// Same observe-only pre-compact hook the automatic path fires, so a
			// manual /compact isn't a blind spot for anything archiving context.
			await runLifecycleHooks('pre-compact', {messageCount: messages.length});

			const tokenizer = createTokenizer(provider, model);
			const systemPrompt = getLastBuiltPrompt();
			const systemMessage: Message = {role: 'system', content: systemPrompt};
			const allMessages = [systemMessage, ...messages];

			// Resolve strategy and mode: explicit flag > session override > tune >
			// config. An 'llm' strategy without a client runs mechanically.
			const autoCompactConfig = getAppConfig().autoCompact;
			const resolved = resolveAutoCompactSettings({
				enabled: autoCompactConfig?.enabled ?? true,
				threshold: autoCompactConfig?.threshold ?? 0,
				mode: autoCompactConfig?.mode ?? 'default',
				strategy: autoCompactConfig?.strategy,
			});
			const effectiveStrategy: CompressionStrategy =
				strategy ?? (client ? resolved.strategy : 'mechanical');
			const effectiveMode: CompressionMode = mode ?? resolved.mode;

			const originalTokenCount = allMessages.reduce(
				(sum, msg) => sum + tokenizer.countTokens(msg),
				0,
			);

			// What auto-compaction's first tier (clearing old tool-result bodies)
			// would free on its own, so --preview can compare it with the summary.
			let clearingPreview = '';
			if (preview) {
				const clearing = clearOldToolResults(messages);
				if (clearing.cleared.length > 0) {
					const clearedTokenCount = [
						systemMessage,
						...clearing.messages,
					].reduce((sum, msg) => sum + tokenizer.countTokens(msg), 0);
					const clearedReduction =
						originalTokenCount > 0
							? ((originalTokenCount - clearedTokenCount) /
									originalTokenCount) *
								100
							: 0;
					clearingPreview = `\n\nClearing ${clearing.cleared.length} old tool result${clearing.cleared.length === 1 ? '' : 's'} instead: ${originalTokenCount.toLocaleString()} tokens → ${clearedTokenCount.toLocaleString()} tokens (${Math.round(clearedReduction)}% reduction)`;
				} else {
					clearingPreview =
						'\n\nClearing old tool results instead: nothing to clear';
				}
			}

			let llmResult: Message[] | null = null;
			if (effectiveStrategy === 'llm' && client) {
				// Lock input during the LLM round-trip so the user can't submit a
				// new message while compaction is mid-flight, and emit a status
				// message in the chat so the user knows it landed.
				onAddToChatQueue(
					infoMsg(
						'Compacting context (LLM summary, may take a few seconds)...',
						'compact-progress',
					),
				);
				setIsToolExecuting?.(true);
				try {
					const contextLimit = await resolveContextLimit({
						provider,
						model,
						providerConfig: providerConfig ?? client.getProviderConfig(),
					});
					llmResult = (
						await summariseWithLLM({
							messages,
							systemMessage,
							client,
							tokenizer,
							anchorTokenBudget:
								contextLimit === null
									? undefined
									: summaryAnchorBudget(contextLimit),
							focus: inlineFocus || autoCompactConfig?.instructions,
						})
					).messages;
				} finally {
					setIsToolExecuting?.(false);
				}

				if (!llmResult) {
					// LLM either failed, returned empty, or produced a summary larger
					// than the source. Tell the user why we are about to fall back.
					onAddToChatQueue(
						infoMsg(
							'LLM summary unavailable - falling back to mechanical compaction.',
							'compact-fallback',
						),
					);
				}
			}

			if (llmResult) {
				const compressedTokenCount = [systemMessage, ...llmResult].reduce(
					(sum, msg) => sum + tokenizer.countTokens(msg),
					0,
				);
				const reductionPercentage =
					originalTokenCount > 0
						? ((originalTokenCount - compressedTokenCount) /
								originalTokenCount) *
							100
						: 0;

				if (tokenizer.free) tokenizer.free();

				const summaryMessage = `Context Compacted (LLM summary): ${originalTokenCount.toLocaleString()} tokens → ${compressedTokenCount.toLocaleString()} tokens (${Math.round(reductionPercentage)}% reduction)`;

				if (preview) {
					onAddToChatQueue(
						infoMsg(
							`Preview: ${summaryMessage}${clearingPreview}`,
							'compact-preview',
						),
					);
				} else {
					compressionBackup.storeBackup(messages);
					setMessages(llmResult);
					bumpReadContentGeneration();
					onAddToChatQueue(successMsg(summaryMessage, 'compact-success'));
				}
				return 'done-after-render';
			}

			// Mechanical path (also covers LLM failure / no client)
			if (inlineFocus) {
				onAddToChatQueue(
					infoMsg(
						'Focus text ignored: mechanical compaction does not use it.',
						'compact-focus-ignored',
					),
				);
			}
			const result = compressMessages(allMessages, tokenizer, {
				mode: effectiveMode,
			});

			if (tokenizer.free) {
				tokenizer.free();
			}

			const stats = `${result.preservedInfo.fileModifications} file modifications, ${result.preservedInfo.toolResults} tool results, ${result.preservedInfo.recentMessages} recent messages kept at full detail`;

			if (preview) {
				const message = `Preview: Context would be compacted: ${result.originalTokenCount.toLocaleString()} tokens → ${result.compressedTokenCount.toLocaleString()} tokens (${Math.round(result.reductionPercentage)}% reduction)\n\nPreserved: ${stats}${clearingPreview}`;
				onAddToChatQueue(
					React.createElement(InfoMessage, {
						key: generateKey('compact-preview'),
						message,
						hideBox: true,
					}),
				);
			} else {
				compressionBackup.storeBackup(messages);
				const compressedUserMessages = result.compressedMessages.filter(
					msg => msg.role !== 'system',
				);
				setMessages(compressedUserMessages);
				bumpReadContentGeneration();

				const message = `Context Compacted: ${result.originalTokenCount.toLocaleString()} tokens → ${result.compressedTokenCount.toLocaleString()} tokens (${Math.round(result.reductionPercentage)}% reduction)\n\nPreserved: ${stats}`;
				onAddToChatQueue(
					React.createElement(SuccessMessage, {
						key: generateKey('compact-success'),
						message,
						hideBox: true,
					}),
				);
			}

			return 'done-after-render';
		} catch (error) {
			onAddToChatQueue(
				errorMsg(
					`Failed to compact messages: ${formatError(error)}`,
					'compact-error',
				),
			);
			return 'done';
		}
	},
};
