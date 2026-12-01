import type {Message} from '@/types/core';
import {estimateTokens} from '@/utils/token-calculator';
import type {Tokenizer} from '../../types/tokenization';
import {serializeToolCalls} from '../serialize-tool-calls.js';

/**
 * Fallback tokenizer for unsupported models
 * Uses a simple character-based estimation (see estimateTokens)
 */
export class FallbackTokenizer implements Tokenizer {
	encode(text: string): number {
		return estimateTokens(text);
	}

	countTokens(message: Message): number {
		const content = message.content || '';
		const role = message.role || '';
		const toolCallsText = serializeToolCalls(message.tool_calls);

		// Count tokens for content, tool_calls (if any), and role overhead
		return (
			this.encode(content) +
			(toolCallsText ? this.encode(toolCallsText) : 0) +
			estimateTokens(role)
		);
	}

	getName(): string {
		return 'fallback';
	}
}
