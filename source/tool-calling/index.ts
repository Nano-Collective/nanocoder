/**
 * Tool calling utilities - main exports
 */

export {
	parseNativeTurnToolCalls,
	parseToolCalls,
	stripEmbeddedToolCallText,
	stripThinkTags,
	stripThinkTagsOutsideToolCalls,
} from '@/tool-calling/tool-parser';
