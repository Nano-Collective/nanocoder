/**
 * Token breakdown by category
 */
export interface TokenBreakdown {
	system: number;
	userMessages: number;
	assistantMessages: number;
	toolDefinitions: number;
	toolResults: number;
	total: number;
}

/**
 * Provider-reported usage for a single API response, plus the estimated
 * cost when pricing data is available. Rendered as the per-response
 * indicator under each assistant message.
 */
export interface ResponseUsage {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	/** Estimated cost of this API call in USD; omitted when pricing is unknown. */
	cost?: number;
	/** Whether the rate came from provider config or the models.dev estimate. */
	costSource?: 'configured' | 'estimated';
}

/**
 * Estimated cost breakdown in USD
 */
export interface CostBreakdown {
	currentContext: number; // Cost of current context window
	cumulativeSession: number; // Session total spend
	currentContextSource?: 'configured' | 'estimated';
	cumulativeSessionSource?: 'configured' | 'estimated' | 'mixed';
	perProvider?: Record<string, number>; // Per-provider subtotals
	sessionPartial?: boolean; // cumulativeSession leaves out calls with no known price
	partialProviders?: string[]; // Providers whose subtotal leaves out such calls
}
