import {getAppConfig} from '@/config/index';
import {getModelContextLimit, getSessionContextLimit} from '@/models/index';
import {runLifecycleHooks} from '@/services/lifecycle-hooks';
import {defineSessionValue} from '@/services/session-context';
import {createTokenizer} from '@/tokenization/index';
import {
	bumpReadContentGeneration,
	invalidateAllVisibilityReceipts,
} from '@/tools/runtime/read-tracker';
import type {
	CompressionMode,
	CompressionStrategy,
	TuneConfig,
} from '@/types/config';
import type {AISDKCoreTool, LLMClient, Message} from '@/types/core';
import type {Tokenizer} from '@/types/tokenization';
import {calculateToolDefinitionsTokensFromDefs} from '@/usage/calculator';
import {getLogger} from '@/utils/logging';
import {forgetDroppedReadBodies} from '../message-capping';
import {filterModelFacing} from '../message-visibility';
import {
	autoCompactSessionOverrides,
	resetAutoCompactSession as resetAutoCompactSessionOverrides,
} from './auto-compact-session';
import {compressionBackup} from './compression-backup';
import {
	type SummariseSkipReason,
	type SummariseWithLLMParams,
	summariseWithLLM,
} from './llm-summariser';
import {COMPRESSION_CONSTANTS, compressMessages} from './message-compression';
import {clearOldToolResults} from './tool-result-clearing';

export {
	autoCompactSessionOverrides,
	setAutoCompactEnabled,
	setAutoCompactMode,
	setAutoCompactStrategy,
	setAutoCompactThreshold,
} from './auto-compact-session';

const LLM_SKIP_NOTICES: Record<SummariseSkipReason, string> = {
	failed: ' (summary degraded: LLM call failed)',
	'not-smaller': ' (LLM summary was not smaller, used mechanical compaction)',
	'nothing-to-compress': ' (nothing to summarise)',
};

// Tune's "Aggressive Compact" preset. It sits between the config file and the
// user's explicit `/compact` session overrides, so turning tune on or off never
// clobbers a threshold or mode the user set by hand.
// Per session: in ACP each session applies the tune of its own provider.
const tuneAggressiveCompact = defineSessionValue<boolean>();

// Deduplicates the fixed-overhead warning per limit and threshold per session.
const warnedFixedOverheadKey = defineSessionValue<string>();

/**
 * Share of the context window earlier compaction summaries may hold before the
 * anchor is rebuilt (#1574).
 *
 * Under `nanocoder.promptLanes` a compaction keeps the earlier summaries
 * byte-identical and adds its own after them, so the backend still has the
 * prefill up to the newest one. That only pays while the stack stays small:
 * past this share the summaries are folded back into one, costing a single
 * full prefill rather than letting them grow without bound.
 */
const SUMMARY_ANCHOR_BUDGET_FRACTION = 0.1;

/**
 * Tool-result clearing (#2715) replaces the summary only when it brings usage
 * below this share of the threshold. Stopping just under the threshold would
 * leave the next turn over it again, and each later pass would clear the few
 * results that have just aged out: a prefix-cache break on every turn instead
 * of one per compaction.
 */
const CLEARING_TARGET_FRACTION = 0.8;

/**
 * The `anchorTokenBudget` both automatic compaction and `/compact` pass to the
 * summariser. Undefined with the flag off, so every earlier summary is folded
 * into the new one exactly as before.
 */
export function summaryAnchorBudget(contextLimit: number): number | undefined {
	return getAppConfig().promptLanes === true
		? Math.floor(contextLimit * SUMMARY_ANCHOR_BUDGET_FRACTION)
		: undefined;
}

/** Threshold used by tune's aggressive compact (the lowest supported value). */
export const AGGRESSIVE_COMPACT_THRESHOLD =
	COMPRESSION_CONSTANTS.MIN_THRESHOLD_PERCENT;

/**
 * Apply (or clear) tune's aggressive-compact preset from a resolved tune config.
 * Call whenever the active tune changes, including at startup.
 */
export function applyTuneCompaction(tune: TuneConfig | undefined): void {
	tuneAggressiveCompact.set(Boolean(tune?.enabled && tune.aggressiveCompact));
}

export interface ResolvedAutoCompactSettings {
	enabled: boolean;
	threshold: number;
	mode: CompressionMode;
	strategy: CompressionStrategy;
	hasOverrides: boolean;
}

/**
 * Resolve the effective auto-compact settings.
 * Precedence: `/compact` session override > tune aggressive compact > config.
 *
 * `tuneAggressive` is for a caller that holds its own tune, such as an ACP
 * session on its own provider; it is used instead of the preset
 * `applyTuneCompaction` set for the active session.
 */
export function resolveAutoCompactSettings(
	config: {
		enabled: boolean;
		threshold: number;
		mode: CompressionMode;
		strategy?: CompressionStrategy;
	},
	tuneAggressive: boolean = tuneAggressiveCompact.get() ?? false,
): ResolvedAutoCompactSettings {
	const session = autoCompactSessionOverrides;
	const tuneThreshold = tuneAggressive ? AGGRESSIVE_COMPACT_THRESHOLD : null;
	const tuneMode: CompressionMode | null = tuneAggressive ? 'aggressive' : null;
	return {
		enabled: session.enabled ?? config.enabled,
		threshold: session.threshold ?? tuneThreshold ?? config.threshold,
		mode: session.mode ?? tuneMode ?? config.mode,
		strategy: session.strategy ?? config.strategy ?? 'llm',
		hasOverrides:
			session.enabled !== null ||
			session.threshold !== null ||
			session.mode !== null ||
			tuneAggressive,
	};
}

/**
 * Perform auto-compact on messages (async)
 * Returns compressed messages if compression was performed, null otherwise.
 *
 * When `strategy` resolves to 'llm' and a client is provided, the compressible
 * segment is replaced by a single synthetic message generated by the model.
 * Falls back to the mechanical path on any LLM error.
 *
 * `nativeTools` are the tool definitions sent to the model out-of-band (native
 * tool calling). They occupy context but live outside the message list, so the
 * trigger would under-count without them and fire late, mirror the context
 * indicator by adding their token cost to the gate. Pass `{}`/undefined under
 * XML/JSON fallback, where the definitions are already inside `systemMessage`.
 *
 * `countOnlyMessages` are ephemeral request messages (a turn-context block,
 * for example). They count toward the trigger but are never compressed or
 * written into history, so compaction cannot persist per-request context.
 *
 * `fullHistory` is the conversation `messages` was capped from. The trigger
 * measures `messages` (what the model is sent); everything after it backs up,
 * compacts and returns the full history, so rows the cap hid are not lost.
 */
export async function performAutoCompact(
	messages: Message[],
	systemMessage: Message,
	provider: string,
	model: string,
	config: {
		enabled: boolean;
		threshold: number;
		mode: CompressionMode;
		strategy?: CompressionStrategy;
		notifyUser: boolean;
		clearToolResults?: boolean;
	},
	onNotify?: (message: string) => void,
	client?: LLMClient,
	nativeTools?: Record<string, AISDKCoreTool>,
	signal?: AbortSignal,
	tuneAggressive?: boolean,
	countOnlyMessages: readonly Message[] = [],
	fullHistory: Message[] = messages,
	onSummaryCall?: SummariseWithLLMParams['onCall'],
): Promise<Message[] | null> {
	if (signal?.aborted) {
		return null;
	}

	const {enabled, threshold, mode, strategy} = resolveAutoCompactSettings(
		config,
		tuneAggressive,
	);

	if (!enabled) {
		return null;
	}

	// Get context limit: session override takes priority
	let contextLimit: number | null;
	const sessionLimit = getSessionContextLimit({provider, model});
	if (sessionLimit !== null) {
		contextLimit = sessionLimit;
	} else {
		try {
			contextLimit = await getModelContextLimit(model, {
				providerConfig: client?.getProviderConfig(),
				// Runs inside a turn, which must not wait for a download.
				wait: false,
			});
		} catch {
			return null;
		}
	}

	if (!contextLimit) {
		return null;
	}

	if (signal?.aborted) {
		return null;
	}

	// Create tokenizer
	let tokenizer: Tokenizer | undefined;
	try {
		tokenizer = createTokenizer(provider, model);
	} catch {
		return null;
	}

	try {
		// Calculate current token count. Display-only notices are filtered out of
		// the provider payload, so counting them would trip the threshold on
		// tokens the model never receives — but they stay in `allMessages`, which
		// is what compaction rewrites and the UI renders.
		const allMessages = [systemMessage, ...messages];
		let systemTokens = 0;
		let conversationTokens = 0;
		for (const msg of filterModelFacing([
			...allMessages,
			...countOnlyMessages,
		])) {
			const tokens = tokenizer.countTokens(msg);
			if (msg.role === 'system') {
				systemTokens += tokens;
			} else {
				conversationTokens += tokens;
			}
		}
		// Native tool definitions occupy context but aren't in the message list
		// (under XML/JSON fallback callers pass nothing because the definitions are
		// already baked into systemMessage). Adding them keeps the trigger aligned
		// with the displayed ctx% so it doesn't fire late on tool-heavy setups.
		const toolDefTokens = nativeTools
			? calculateToolDefinitionsTokensFromDefs(nativeTools, tokenizer)
			: 0;
		const fixedTokens = systemTokens + toolDefTokens;
		const totalTokens = fixedTokens + conversationTokens;

		// Fixed overhead cannot be compacted. Skip at or above the limit, or below
		// the midpoint to the limit so compaction leaves headroom for the next turn.
		const fixedPercentage = (fixedTokens / contextLimit) * 100;
		const fixedAtOrAboveLimit = fixedTokens >= contextLimit;
		const fixedAtOrAboveThreshold = fixedPercentage >= threshold;
		const inBandSkipLimit = fixedTokens + (contextLimit - fixedTokens) / 2;
		if (
			fixedAtOrAboveLimit ||
			(fixedAtOrAboveThreshold && totalTokens < inBandSkipLimit)
		) {
			const warningKey = `${contextLimit}:${threshold}`;
			if (
				config.notifyUser &&
				onNotify &&
				warnedFixedOverheadKey.get() !== warningKey
			) {
				warnedFixedOverheadKey.set(warningKey);
				const fixedSubject =
					toolDefTokens > 0
						? 'system prompt and tool definitions use'
						: 'system prompt uses';
				onNotify(
					`Auto-compaction skipped: ${fixedSubject} ${fixedTokens.toLocaleString()} of ${contextLimit.toLocaleString()} tokens (${Math.round(fixedPercentage)}%, threshold ${threshold}%). Raise the context limit or switch to a smaller tool profile with /tune (such as nano).`,
				);
			}
			return null;
		}

		// Check if threshold is reached
		const usagePercentage = (totalTokens / contextLimit) * 100;
		if (usagePercentage < threshold) {
			return null;
		}

		// Last chance for a hook to see the pre-compaction conversation (e.g.
		// archive it). Observe-only: pre-compact cannot veto compaction, since
		// refusing it would leave the context over the model's limit.
		await runLifecycleHooks('pre-compact', {
			messageCount: fullHistory.length,
		});

		compressionBackup.storeBackup(fullHistory);

		// Cheap first tier: stub out old tool-result bodies. When that alone
		// brings usage well under the threshold, skip the summary round trip and
		// keep the conversation text and every tool call intact.
		let clearingNotice = '';
		if (config.clearToolResults !== false) {
			const clearing = clearOldToolResults(messages);
			if (clearing.cleared.length > 0) {
				const clearedTokens =
					fixedTokens +
					filterModelFacing([
						...clearing.messages,
						...countOnlyMessages,
					]).reduce((sum, msg) => sum + tokenizer.countTokens(msg), 0);
				const clearedPercentage = (clearedTokens / contextLimit) * 100;
				if (clearedPercentage < threshold * CLEARING_TARGET_FRACTION) {
					if (config.notifyUser && onNotify) {
						const reduction =
							totalTokens > 0
								? Math.round(
										((totalTokens - clearedTokens) / totalTokens) * 100,
									)
								: 0;
						onNotify(
							`Context at ${Math.round(usagePercentage)}% capacity - cleared ${clearing.cleared.length} old tool result${clearing.cleared.length === 1 ? '' : 's'} (no summary needed; set autoCompact.clearToolResults to false to always summarise)\n\nContext Compacted: ${totalTokens.toLocaleString()} tokens → ${clearedTokens.toLocaleString()} tokens (${reduction}% reduction)`,
						);
					}
					// Only the cleared bodies left the context: forget their read
					// stubs and receipts, and keep the rest (no generation bump).
					forgetDroppedReadBodies(clearing.cleared, clearing.messages);
					// Clearing keeps one message per message, so put the stubs back
					// in their places in the full history.
					const stubs = new Map(
						messages.map((message, index) => [
							message,
							clearing.messages[index] ?? message,
						]),
					);
					return fullHistory.map(message => stubs.get(message) ?? message);
				}
				clearingNotice = ` (clearing ${clearing.cleared.length} old tool results was not enough)`;
			}
		}

		// LLM strategy: ask the model to summarise the compressible segment into
		// a single synthetic message. Falls back to mechanical on any failure
		// (network error, malformed response, etc.) so a transient model issue
		// never blocks compaction.
		let llmSkipReason: SummariseSkipReason | null = null;
		if (strategy === 'llm' && client) {
			if (signal?.aborted) {
				return null;
			}
			if (config.notifyUser && onNotify) {
				onNotify('auto-compacting context...');
			}
			try {
				const summary = await summariseWithLLM({
					messages: fullHistory,
					systemMessage,
					client,
					tokenizer,
					signal,
					anchorTokenBudget: summaryAnchorBudget(contextLimit),
					onCall: onSummaryCall,
				});

				if (signal?.aborted) {
					return null;
				}

				const llmCompressed = summary.messages;
				if (llmCompressed) {
					// Tool definitions are constant across compaction, so include them on
					// both sides — otherwise the reduction % is inflated by tokens that
					// never get removed.
					const compressedTokenCount =
						[
							systemMessage,
							...filterModelFacing(llmCompressed),
							...filterModelFacing([...countOnlyMessages]),
						].reduce((sum, msg) => sum + tokenizer.countTokens(msg), 0) +
						toolDefTokens;
					const reductionPercentage =
						totalTokens > 0
							? ((totalTokens - compressedTokenCount) / totalTokens) * 100
							: 0;

					if (config.notifyUser && onNotify) {
						const reduction = Math.round(reductionPercentage);
						onNotify(
							`Context at ${Math.round(usagePercentage)}% capacity - auto-compacting (LLM summary)${clearingNotice}...\n\nContext Compacted: ${totalTokens.toLocaleString()} tokens → ${compressedTokenCount.toLocaleString()} tokens (${reduction}% reduction)`,
						);
					}

					bumpReadContentGeneration();
					invalidateAllVisibilityReceipts();
					return llmCompressed;
				}
				llmSkipReason = summary.reason;
			} catch (_error) {
				if (signal?.aborted) {
					return null;
				}
				llmSkipReason = 'failed';
				// fall through to mechanical
			}
		}

		if (signal?.aborted) {
			return null;
		}

		// Include system message in compression input so compressMessages()
		// preserves it and only compresses user/assistant/tool messages — matching
		// the behaviour of manual `/compact`.
		const result = compressMessages(
			[systemMessage, ...fullHistory],
			tokenizer,
			{mode},
		);

		// Filter out system messages from the compressed output (they are re-injected
		// by the chat handler on each LLM call)
		const compressedUserMessages = result.compressedMessages.filter(
			msg => msg.role !== 'system',
		);

		// Show notification if enabled
		if (config.notifyUser && onNotify) {
			const reduction = Math.round(result.reductionPercentage);
			const fallbackNotice = llmSkipReason
				? LLM_SKIP_NOTICES[llmSkipReason]
				: '';
			onNotify(
				`Context at ${Math.round(usagePercentage)}% capacity - auto-compacting${fallbackNotice}${clearingNotice}...\n\nContext Compacted: ${result.originalTokenCount.toLocaleString()} tokens → ${result.compressedTokenCount.toLocaleString()} tokens (${reduction}% reduction)`,
			);
		}

		// Return compressed user messages (without system message)
		bumpReadContentGeneration();
		invalidateAllVisibilityReceipts();
		return compressedUserMessages;
	} finally {
		// Clean up tokenizer
		if (tokenizer?.free) {
			tokenizer.free();
		}
	}
}

export async function maybeAutoCompact(
	messages: Message[],
	systemMessage: Message,
	client: LLMClient,
	nativeTools?: Record<string, AISDKCoreTool>,
	options?: {
		signal?: AbortSignal;
		onNotify?: (message: string) => void;
		// Callers that already track the active provider/model (the TUI reads
		// them from app state) pass them explicitly. Everything else derives
		// them from the client.
		provider?: string;
		model?: string;
		// A caller with its own tune (an ACP session) passes its aggressive-compact
		// preset here instead of relying on the process-wide one.
		aggressiveCompact?: boolean;
		// Ephemeral request messages to include in the token count only.
		countOnlyMessages?: readonly Message[];
		// The conversation `messages` was capped from, when a cap applied.
		fullHistory?: Message[];
		// Called once per summary request, with its response unless it threw.
		onSummaryCall?: SummariseWithLLMParams['onCall'];
	},
): Promise<Message[]> {
	if (options?.signal?.aborted) {
		return messages;
	}

	const autoCompactConfig = getAppConfig().autoCompact;
	if (!autoCompactConfig) {
		return messages;
	}

	try {
		const compressed = await performAutoCompact(
			messages,
			systemMessage,
			options?.provider ?? client.getProviderConfig().name,
			options?.model ?? client.getCurrentModel(),
			autoCompactConfig,
			options?.onNotify,
			client,
			nativeTools,
			options?.signal,
			options?.aggressiveCompact,
			options?.countOnlyMessages,
			options?.fullHistory,
			options?.onSummaryCall,
		);
		return compressed ?? messages;
	} catch (error) {
		getLogger().debug('auto-compact failed; leaving history unchanged', error);
		return messages;
	}
}

// Set session override helpers live in `./auto-compact-session` (a
// lightweight module without the tokenizer/config graph, so the inline
// `?key=value` parser specs can import them without timing out). They are
// re-exported above so existing importers keep working.
//
// `resetAutoCompactSession` is defined (not re-exported) here because it
// additionally clears tune's aggressive-compact preset.
export function resetAutoCompactSession(): void {
	resetAutoCompactSessionOverrides();
	tuneAggressiveCompact.reset();
	warnedFixedOverheadKey.reset();
}
