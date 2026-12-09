import type {SessionConfigOption} from '@agentclientprotocol/sdk';
import type {ModelParameters, SdkProvider} from '@/types/config';

export type ReasoningEffort = NonNullable<ModelParameters['reasoningEffort']>;

export const REASONING_CONFIG_ID = 'reasoning_effort';

const LEVELS: ReasoningEffort[] = ['low', 'medium', 'high'];
const DEFAULT_VALUE = 'default';
const LABELS: Record<string, string> = {
	[DEFAULT_VALUE]: 'Default',
	low: 'Low',
	medium: 'Medium',
	high: 'High',
};

// Codex always sends an effort, so it has no provider default to fall back to.
function offeredValues(sdkProvider: SdkProvider | undefined): string[] {
	return sdkProvider === 'chatgpt-codex' ? LEVELS : [DEFAULT_VALUE, ...LEVELS];
}

export function reasoningApplies({
	sdkProvider,
	modelReasons,
	providerSwitch,
}: {
	sdkProvider: SdkProvider | undefined;
	modelReasons: boolean | null;
	providerSwitch?: boolean;
}): boolean {
	if (providerSwitch === false) return false;
	return (
		sdkProvider === 'chatgpt-codex' ||
		providerSwitch === true ||
		modelReasons === true
	);
}

export function buildReasoningOption(
	sdkProvider: SdkProvider | undefined,
	current: ReasoningEffort | undefined,
): SessionConfigOption {
	const fallback = sdkProvider === 'chatgpt-codex' ? 'medium' : DEFAULT_VALUE;
	return {
		type: 'select',
		id: REASONING_CONFIG_ID,
		name: 'Reasoning effort',
		category: 'thought_level',
		currentValue: current ?? fallback,
		options: offeredValues(sdkProvider).map(value => ({
			name: LABELS[value],
			value,
		})),
	};
}

export function parseReasoningChoice(
	sdkProvider: SdkProvider | undefined,
	value: unknown,
): {effort: ReasoningEffort | undefined} | undefined {
	if (typeof value !== 'string') return undefined;
	if (!offeredValues(sdkProvider).includes(value)) return undefined;
	return {
		effort: value === DEFAULT_VALUE ? undefined : (value as ReasoningEffort),
	};
}
