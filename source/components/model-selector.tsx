import {useEffect, useState} from 'react';
import {mergeCodexModels} from '@/auth/codex-models';
import {
	ItemSelector,
	type ItemSelectorOption,
} from '@/components/item-selector';
import {loadAllProviderConfigs} from '@/config/mcp-config-loader';
import type {ProviderConfig} from '@/types/config';

interface ModelSelectorProps {
	currentProvider: string;
	currentModel: string;
	onModelSelect: (provider: string, model: string) => void;
	onCancel: () => void;
	/** Looks up the models a signed-in account offers beyond the config. */
	discoverModels?: (provider: ProviderConfig) => Promise<string[]>;
}

async function discoverAccountModels(
	provider: ProviderConfig,
): Promise<string[]> {
	if (provider.sdkProvider !== 'chatgpt-codex') return [];
	const {discoverCodexModels} = await import(
		'@/ai-sdk-client/providers/provider-factory'
	);
	return discoverCodexModels({
		name: provider.name,
		config: {baseURL: provider.baseUrl},
	});
}

export default function ModelSelector({
	currentProvider,
	currentModel,
	onModelSelect,
	onCancel,
	discoverModels = discoverAccountModels,
}: ModelSelectorProps) {
	// Flat list of every model across every configured provider. The option
	// value is the entry's index, so a selection maps back to its
	// (provider, model) pair without encoding a delimiter into the value.
	const [providers] = useState(() => loadAllProviderConfigs());
	const [entries, setEntries] = useState<{provider: string; model: string}[]>(
		() =>
			providers.flatMap(provider =>
				(provider.models ?? []).map(model => ({
					provider: provider.name,
					model,
				})),
			),
	);

	useEffect(() => {
		let isMounted = true;
		for (const provider of providers) {
			const configured = provider.models ?? [];
			void discoverModels(provider)
				.then(discovered => {
					const added = mergeCodexModels(configured, discovered).slice(
						new Set(configured).size,
					);
					if (!isMounted || added.length === 0) return;
					// Appended, so the index of every listed entry stays valid.
					setEntries(prev => [
						...prev,
						...added.map(model => ({provider: provider.name, model})),
					]);
				})
				.catch(() => {});
		}
		return () => {
			isMounted = false;
		};
	}, [providers, discoverModels]);

	const items: ItemSelectorOption[] = entries.map((entry, index) => ({
		label: `${entry.model} (${entry.provider})${
			entry.provider === currentProvider && entry.model === currentModel
				? ' (current)'
				: ''
		}`,
		value: String(index),
	}));

	const error =
		entries.length === 0
			? 'No models available. Please check your configuration.'
			: null;

	const currentIndex = entries.findIndex(
		entry => entry.provider === currentProvider && entry.model === currentModel,
	);

	return (
		<ItemSelector
			title="Select a Model"
			items={items}
			searchable
			initialSelectedValue={
				currentIndex >= 0 ? String(currentIndex) : undefined
			}
			onSelect={value => {
				const entry = entries[Number(value)];
				if (entry) {
					onModelSelect(entry.provider, entry.model);
				}
			}}
			onCancel={onCancel}
			error={error}
			errorTitle="Model Selection - Error"
			errorHint="Make sure your providers are properly configured."
		/>
	);
}
