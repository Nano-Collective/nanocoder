import type {SessionConfigOption} from '@agentclientprotocol/sdk';
import type {ModelParameters, SdkProvider} from '@/types/config';

export type ReasoningEffort = NonNullable<ModelParameters['reasoningEffort']>;

export const REASONING_CONFIG_ID = 'reasoning_effort';

const OFFERED: ReasoningEffort[] = ['low', 'medium', 'high'];
const LABELS: Record<ReasoningEffort, string> = {
	minimal: 'Minimal',
	low: 'Low',
	medium: 'Medium',
	high: 'High',
};

export function buildReasoningOption(
	sdkProvider: SdkProvider | undefined,
	current: ReasoningEffort | undefined,
): SessionConfigOption | undefined {
	if (sdkProvider !== 'chatgpt-codex') return undefined;
	return {
		type: 'select',
		id: REASONING_CONFIG_ID,
		name: 'Reasoning effort',
		category: 'thought_level',
		currentValue: current ?? 'medium',
		options: OFFERED.map(value => ({name: LABELS[value], value})),
	};
}

export function parseReasoningEffort(
	value: unknown,
): ReasoningEffort | undefined {
	return OFFERED.find(level => level === value);
}
