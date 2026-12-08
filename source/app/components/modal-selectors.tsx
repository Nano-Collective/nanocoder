import React, {Suspense} from 'react';
import CheckpointSelector from '@/components/checkpoint-selector';
import ModelSelector from '@/components/model-selector';
import SessionSelector from '@/components/session-selector';
import type {ActiveMode} from '@/hooks/useAppState';
import type {CheckpointListItem, TuneConfig} from '@/types';
import {FirstRunProviderWizard} from '@/wizards/first-run-provider-wizard';
import type {SettingsTabId} from './settings-constants';
import {SettingsSelector} from './settings-selector';
import {TuneSelector} from './tune-selector';

/**
 * `@/commands/model-database` must stay out of the startup module graph: it
 * pulls the model fetcher and, transitively, the clipboard chain into every
 * session even though the modal is only reachable from the `/model-database`
 * command. Load it on first render instead — `React.lazy` caches the module,
 * so reopening the modal afterwards is synchronous. See #1775.
 */
const ModelDatabaseDisplay = React.lazy(() =>
	import('@/commands/model-database').then(mod => ({
		default: mod.ModelDatabaseDisplay,
	})),
);

export interface ModalSelectorsProps {
	onLaunchTune?: () => void;
	onLaunchIde?: () => void;
	onMcpChanged?: () => void | Promise<void>;
	onProvidersChanged?: () => void | Promise<void>;
	activeMode: ActiveMode;
	isSettingsMode: boolean;
	settingsInitialTab?: SettingsTabId;
	onSettingsTabChange?: (tab: SettingsTabId) => void;
	showAllSessions: boolean;

	// Current values
	currentModel: string;
	currentProvider: string;
	checkpointLoadData: {
		checkpoints: CheckpointListItem[];
		currentMessageCount: number;
	} | null;

	// Handlers - Model Selection
	onModelSelect: (provider: string, model: string) => Promise<unknown>;
	onModelSelectionCancel: () => void;

	// Handlers - Model Database
	onModelDatabaseCancel: () => void;

	// Handlers - Config Wizard
	onConfigWizardComplete: (configPath: string) => Promise<void>;
	onConfigWizardCancel: () => void;

	// Handlers - Checkpoint
	onCheckpointSelect: (name: string, backup: boolean) => Promise<void>;
	onCheckpointCancel: () => void;

	// Handlers - Session resume
	onSessionSelect: (sessionId: string) => void;
	onSessionCancel: () => void;
	onSessionDelete?: (sessionId: string) => void | Promise<void>;
	onSessionPin?: (sessionId: string, pinned: boolean) => void | Promise<void>;

	// Handlers - Settings
	onSettingsCancel: () => void;

	// Handlers - Model Mode
	tuneConfig: TuneConfig;
	onTuneSelect: (config: TuneConfig) => Promise<void>;
	onTuneCancel: () => void;
}

/**
 * Renders the appropriate modal selector based on current application mode
 * Returns null if no modal is active
 */
export function ModalSelectors({
	activeMode,
	isSettingsMode,
	settingsInitialTab,
	onSettingsTabChange,
	showAllSessions,
	currentModel,
	currentProvider,
	checkpointLoadData,
	onModelSelect,
	onModelSelectionCancel,
	onModelDatabaseCancel,
	onConfigWizardComplete,
	onConfigWizardCancel,
	onCheckpointSelect,
	onCheckpointCancel,
	onSessionSelect,
	onSessionCancel,
	onSessionDelete,
	onSessionPin,
	onSettingsCancel,
	onLaunchTune,
	onLaunchIde,
	onMcpChanged,
	onProvidersChanged,
	tuneConfig,
	onTuneSelect,
	onTuneCancel,
}: ModalSelectorsProps): React.ReactElement | null {
	if (activeMode === 'model') {
		return (
			<ModelSelector
				currentProvider={currentProvider}
				currentModel={currentModel}
				onModelSelect={(provider, model) => void onModelSelect(provider, model)}
				onCancel={onModelSelectionCancel}
			/>
		);
	}

	if (activeMode === 'tune') {
		return (
			<TuneSelector
				currentConfig={tuneConfig}
				currentModel={currentModel}
				onSelect={config => void onTuneSelect(config)}
				onCancel={onTuneCancel}
			/>
		);
	}

	if (isSettingsMode) {
		return (
			<SettingsSelector
				onCancel={onSettingsCancel}
				onLaunchTune={onLaunchTune}
				onLaunchIde={onLaunchIde}
				onMcpChanged={onMcpChanged}
				onProvidersChanged={onProvidersChanged}
				initialTab={settingsInitialTab}
				onTabChange={onSettingsTabChange}
			/>
		);
	}

	if (activeMode === 'modelDatabase') {
		return (
			<Suspense fallback={null}>
				<ModelDatabaseDisplay
					onCancel={onModelDatabaseCancel}
					currentProvider={currentProvider}
					onModelSelect={onModelSelect}
				/>
			</Suspense>
		);
	}

	if (activeMode === 'configWizard') {
		return (
			<FirstRunProviderWizard
				projectDir={process.cwd()}
				onComplete={configPath => void onConfigWizardComplete(configPath)}
				onCancel={onConfigWizardCancel}
			/>
		);
	}

	if (activeMode === 'checkpointLoad' && checkpointLoadData) {
		return (
			<CheckpointSelector
				checkpoints={checkpointLoadData.checkpoints}
				currentMessageCount={checkpointLoadData.currentMessageCount}
				onSelect={(name, backup) => void onCheckpointSelect(name, backup)}
				onCancel={onCheckpointCancel}
			/>
		);
	}

	if (activeMode === 'sessionSelector') {
		return (
			<SessionSelector
				onSelect={meta =>
					meta ? void onSessionSelect(meta.id) : onSessionCancel()
				}
				onCancel={onSessionCancel}
				showAll={showAllSessions}
				onDeleteSession={onSessionDelete}
				onPinSession={onSessionPin}
			/>
		);
	}

	return null;
}
