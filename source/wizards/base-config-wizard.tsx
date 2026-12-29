import {existsSync, readFileSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {Box, Text, useFocus, useInput} from 'ink';
import Spinner from 'ink-spinner';
import React, {useCallback, useEffect, useState} from 'react';
import {StyledSelectInput} from '@/components/ui/styled-select-input';
import {TitledBoxWithPreferences} from '@/components/ui/titled-box';
import {getColors} from '@/config/index';
import {getConfigPath} from '@/config/paths';
import {useResponsiveTerminal} from '@/hooks/useTerminalWidth';
import {EditorExitError, openInEditor as launchEditor} from '@/utils/editor';
import {formatError} from '@/utils/error-formatter';
import {atomicWritePrivateJson} from '@/utils/fs/atomic-write';
import {notifyError, notifyInfo} from '@/utils/message-queue-core';
import {stripUtf8Bom} from '@/utils/strip-utf8-bom';
import {type ConfigLocation, LocationStep} from './steps/location-step';
import {WizardEscapeContext} from './wizard-escape';

export type BaseWizardStep =
	| 'location'
	| 'configure'
	| 'summary'
	| 'confirm-delete'
	| 'editing'
	| 'saving'
	| 'complete';

export interface ConfigureStepArgs<T> {
	items: T;
	onComplete: (items: T) => void;
	onBack: () => void;
	onDelete: () => void;
	configExists: boolean;
}

export interface BaseConfigWizardProps<T> {
	/** Title rendered in the wizard's outer box. */
	title: string;
	/** Focus ID passed to ink's `useFocus`. Must be unique per wizard. */
	focusId: string;
	/** File name appended to the chosen base directory (project or global). */
	configFileName: string;
	/** Initial items value before any config is loaded from disk. */
	initialItems: T;
	/**
	 * Parse an on-disk config file into the wizard's items shape. Receives the
	 * raw file contents (as JSON-decoded `unknown`) so each wizard can pluck
	 * its slice from a larger config object.
	 */
	parseConfig: (raw: unknown) => T;
	/**
	 * Build the JSON object to write to disk from the current items and the
	 * file's present contents (undefined for a new file), whose other settings
	 * must survive.
	 */
	buildConfig: (items: T, current?: unknown) => unknown;
	/** Whether the items value carries any actual entries to save. */
	hasItems: (items: T) => boolean;
	/** Render the wizard-specific configure step. */
	renderConfigureStep: (args: ConfigureStepArgs<T>) => React.ReactNode;
	/** Render the items list shown in the summary step. */
	renderSummaryItems: (items: T) => React.ReactNode;
	/** Optional extra content to render in the complete step (after the header). */
	renderCompleteExtras?: (items: T) => React.ReactNode;
	projectDir: string;
	onComplete: (configPath: string) => void;
	onCancel?: () => void;
}

export function BaseConfigWizard<T>({
	title,
	focusId,
	configFileName,
	initialItems,
	parseConfig,
	buildConfig,
	hasItems,
	renderConfigureStep,
	renderSummaryItems,
	renderCompleteExtras,
	projectDir,
	onComplete,
	onCancel,
}: BaseConfigWizardProps<T>) {
	const colors = getColors();
	const [step, setStep] = useState<BaseWizardStep>('location');
	const [configPath, setConfigPath] = useState('');
	const [isProjectConfig, setIsProjectConfig] = useState(false);
	const [items, setItems] = useState<T>(initialItems);
	const [error, setError] = useState<string | null>(null);
	const [configCorrupted, setConfigCorrupted] = useState(false);
	const [escapeHint, setEscapeHint] = useState<string | null>(null);
	const {boxWidth, isNarrow} = useResponsiveTerminal();

	useFocus({autoFocus: true, id: focusId});

	// Loads the existing config at `path` into wizard state. MUST run before
	// entering the configure step: its child steps capture `items` in useState
	// initializers at mount, so a load that lands after mount is silently
	// ignored — and a later save would then REPLACE the file with only the
	// newly-added entries, destroying the user's existing ones.
	const loadExistingConfig = useCallback(
		(path: string) => {
			try {
				if (existsSync(path)) {
					try {
						const content = stripUtf8Bom(readFileSync(path, 'utf-8'));
						const raw = JSON.parse(content) as unknown;
						setItems(parseConfig(raw));
						setConfigCorrupted(false);
					} catch (err) {
						notifyError('Failed to load configuration', true, {
							context: {configPath: path},
							error: formatError(err),
						});
						setConfigCorrupted(true);
						setError(
							`Configuration file has invalid JSON and cannot be loaded. ` +
								`Fix the syntax error or delete the file before proceeding. ` +
								`File: ${path}`,
						);
					}
				}
			} catch (err) {
				notifyError('Failed to load existing configuration', true, {
					context: {configPath: path},
					error: formatError(err),
				});
			}
		},
		[parseConfig],
	);

	useEffect(() => {
		if (!configPath) return;
		loadExistingConfig(configPath);
	}, [configPath, loadExistingConfig]);

	const writeConfigToDisk = (data: T): void => {
		const exists = existsSync(configPath);
		if (!hasItems(data) && !exists) return;
		if (configCorrupted) {
			throw new Error(
				'Cannot save: the existing configuration file contains invalid JSON. ' +
					'Fix the syntax error or delete the file before saving.',
			);
		}
		// Read again rather than reuse what was loaded: the file may have changed
		// while the wizard was open. The first run leaves an empty placeholder.
		const content = exists
			? stripUtf8Bom(readFileSync(configPath, 'utf-8')).trim()
			: '';
		const config = buildConfig(
			data,
			content ? (JSON.parse(content) as unknown) : undefined,
		);
		// Config files can contain plaintext API keys and bearer tokens, so new
		// files are created owner-only (0600) and existing modes are preserved.
		// Atomic so an interrupted save cannot truncate the file.
		atomicWritePrivateJson(configPath, config);
	};

	const handleLocationComplete = (location: ConfigLocation) => {
		const baseDir = location === 'project' ? projectDir : getConfigPath();
		const nextPath = join(baseDir, configFileName);
		setConfigPath(nextPath);
		setIsProjectConfig(location === 'project');
		// Synchronous load before the configure step mounts — see
		// loadExistingConfig for why deferring this loses existing entries.
		loadExistingConfig(nextPath);
		setStep('configure');
	};

	const handleConfigureComplete = (newItems: T) => {
		setItems(newItems);
		setStep('summary');
	};

	const handleSave = () => {
		setStep('saving');
		setError(null);
		try {
			writeConfigToDisk(items);
			setStep('complete');
		} catch (err) {
			setError(
				err instanceof Error ? err.message : 'Failed to save configuration',
			);
			setStep('summary');
		}
	};

	const handleDeleteConfig = () => setStep('confirm-delete');

	const handleConfirmDelete = () => {
		try {
			if (existsSync(configPath)) {
				unlinkSync(configPath);
				notifyInfo(`Deleted configuration file: ${configPath}`);
			}
			setConfigCorrupted(false);
			setError(null);
			onComplete(configPath);
		} catch (err) {
			setError(
				err instanceof Error ? err.message : 'Failed to delete configuration',
			);
			setStep('configure');
		}
	};

	const openInEditor = () => {
		try {
			// Skip writing when config is corrupted — open the existing

			if (!configCorrupted) {
				writeConfigToDisk(items);
			}

			launchEditor(configPath);

			if (existsSync(configPath)) {
				try {
					const editedContent = stripUtf8Bom(readFileSync(configPath, 'utf-8'));
					const editedRaw = JSON.parse(editedContent) as unknown;
					setItems(parseConfig(editedRaw));
					setConfigCorrupted(false);
				} catch (parseErr) {
					setError(
						parseErr instanceof Error
							? `Invalid JSON: ${parseErr.message}`
							: 'Failed to parse edited configuration',
					);
					setStep('summary');
					return;
				}
			}
			setStep('summary');
			setError(null);
		} catch (err) {
			setError(
				err instanceof EditorExitError
					? err.message
					: err instanceof Error
						? `Failed to open editor: ${err.message}`
						: 'Failed to open editor',
			);
			setStep('summary');
		}
	};

	useInput((input, key) => {
		if (step === 'complete' && key.return) {
			onComplete(configPath);
			return;
		}

		if (key.escape) {
			if (escapeHint === null) onCancel?.();
			return;
		}

		if (
			key.ctrl &&
			input === 'e' &&
			configPath &&
			(step === 'configure' || step === 'summary')
		) {
			openInEditor();
		}
	});

	const renderStep = () => {
		switch (step) {
			case 'location': {
				return (
					<LocationStep
						projectDir={projectDir}
						onComplete={handleLocationComplete}
						onBack={onCancel}
						configFileName={configFileName}
					/>
				);
			}
			case 'configure': {
				return renderConfigureStep({
					items,
					onComplete: handleConfigureComplete,
					onBack: () => setStep('location'),
					onDelete: handleDeleteConfig,
					configExists: existsSync(configPath),
				});
			}
			case 'summary': {
				return (
					<Box flexDirection="column">
						<Box marginBottom={1}>
							<Text bold color={colors.primary}>
								Configuration Summary
							</Text>
						</Box>
						<Box marginBottom={1} flexDirection="column">
							<Text color={colors.secondary}>Config file:</Text>
							<Text color={colors.success}>{configPath}</Text>
						</Box>
						{isProjectConfig && (
							<Box marginBottom={1}>
								<Text color={colors.warning}>
									This file lives inside your project. Add it to .gitignore and
									avoid committing API keys. Prefer $VAR references.
								</Text>
							</Box>
						)}
						{renderSummaryItems(items)}
						<Box marginTop={1} flexDirection="column">
							<Text color={colors.secondary}>• Enter: Save configuration</Text>
							<Text color={colors.secondary}>• Shift+Tab: Go back</Text>
							<Text color={colors.secondary}>• Esc: Cancel</Text>
						</Box>
					</Box>
				);
			}
			case 'confirm-delete': {
				const deleteOptions = [
					{label: 'Yes, delete the file', value: 'yes'},
					{label: 'No, go back', value: 'no'},
				];
				return (
					<Box flexDirection="column">
						<Box marginBottom={1}>
							<Text bold color={colors.error}>
								Delete Configuration?
							</Text>
						</Box>
						<Box marginBottom={1}>
							<Text>
								Are you sure you want to delete{' '}
								<Text color={colors.warning}>{configPath}</Text>?
							</Text>
						</Box>
						<Box marginBottom={1}>
							<Text>This action cannot be undone.</Text>
						</Box>
						<StyledSelectInput
							items={deleteOptions}
							onSelect={(item: {value: string}) => {
								if (item.value === 'yes') {
									handleConfirmDelete();
								} else {
									setStep('configure');
								}
							}}
						/>
					</Box>
				);
			}
			case 'saving': {
				return (
					<Box flexDirection="column">
						<Box>
							<Text color={colors.success}>
								<Spinner type="dots" /> Saving configuration...
							</Text>
						</Box>
					</Box>
				);
			}
			case 'complete': {
				return (
					<Box flexDirection="column">
						<Box marginBottom={1}>
							<Text color={colors.success} bold>
								✓ Configuration saved!
							</Text>
						</Box>
						<Box marginBottom={1}>
							<Text>Saved to: {configPath}</Text>
						</Box>
						{renderCompleteExtras?.(items)}
						<Box>
							<Text color={colors.secondary}>Press Enter to continue</Text>
						</Box>
					</Box>
				);
			}
			default: {
				return null;
			}
		}
	};

	return (
		<TitledBoxWithPreferences
			title={title}
			width={boxWidth}
			borderColor={colors.primary}
			paddingX={2}
			paddingY={1}
			flexDirection="column"
			marginBottom={1}
		>
			{error && (
				<Box marginBottom={1}>
					<Text color={colors.error}>Error: {error}</Text>
				</Box>
			)}

			<WizardEscapeContext.Provider value={setEscapeHint}>
				{renderStep()}
			</WizardEscapeContext.Provider>

			{(step === 'location' || step === 'configure' || step === 'summary') &&
				(isNarrow ? (
					<Box marginTop={1} flexDirection="column">
						<Text color={colors.secondary}>
							Esc: {escapeHint ?? 'Exit wizard'}
						</Text>
						<Text color={colors.secondary}>Shift+Tab: Go back</Text>
						{configPath && (
							<Text color={colors.secondary}>Ctrl+E: Edit manually</Text>
						)}
					</Box>
				) : (
					<Box marginTop={1}>
						<Text color={colors.secondary}>
							Esc: {escapeHint ?? 'Exit wizard'} | Shift+Tab: Go back
							{configPath && ' | Ctrl+E: Edit manually'}
						</Text>
					</Box>
				))}

			{step === 'summary' && (
				<SummaryStepActions
					onSave={handleSave}
					onAddItems={() => setStep('configure')}
					onCancel={() => onCancel?.()}
				/>
			)}
		</TitledBoxWithPreferences>
	);
}

interface SummaryStepActionsProps {
	onSave: () => void;
	onAddItems: () => void;
	onCancel: () => void;
}

function SummaryStepActions({
	onSave,
	onAddItems,
	onCancel,
}: SummaryStepActionsProps) {
	useInput((_input, key) => {
		if (key.shift && key.tab) {
			onAddItems();
		} else if (key.return) {
			onSave();
		} else if (key.escape) {
			onCancel();
		}
	});

	return null;
}
