import {join} from 'node:path';
import {Box, Text, useInput} from 'ink';
import {useState} from 'react';
import {StyledSelectInput} from '@/components/ui/styled-select-input';
import {getColors} from '@/config';
import {getConfigPath} from '@/config/paths';
import {MIN_PATH_BUDGET_CHARS, WIZARD_ROW_CHROME_CHARS} from '@/constants';
import {useResponsiveTerminal} from '@/hooks/useTerminalWidth';
import {homeRelative, truncateMiddle} from '@/utils/fs/path';
import {hasSavedConfig} from '@/wizards/first-run-providers';

export type ConfigLocation = 'project' | 'global';

interface LocationStepProps {
	onComplete: (location: ConfigLocation) => void;
	onBack?: () => void;
	projectDir: string;
	configFileName?: string; // Name of the config file (default: 'agents.config.json')
}

interface LocationOption {
	label: string;
	value: ConfigLocation;
	path: string;
}

export function LocationStep({
	onComplete,
	onBack,
	projectDir,
	configFileName = 'agents.config.json',
}: LocationStepProps) {
	const colors = getColors();
	const {boxWidth, isNarrow} = useResponsiveTerminal();
	const projectPath = join(projectDir, configFileName);
	const globalPath = join(getConfigPath(), configFileName);

	// Startup leaves an empty `{}` global placeholder, which is not a config.
	const projectExists = hasSavedConfig(projectPath);
	const globalExists = hasSavedConfig(globalPath);

	const [mode, setMode] = useState<
		'select-location' | 'existing-config' | null
	>(() => {
		// If project config exists, show existing config menu
		if (projectExists) {
			return 'existing-config';
		}
		// If global exists but project doesn't, still show location selection
		// but we'll note the global config exists
		return 'select-location';
	});

	const existingPath = projectExists ? projectPath : globalPath;

	const locationOptions: LocationOption[] = [
		{
			label: 'Global user config',
			value: 'global',
			path: homeRelative(getConfigPath()),
		},
		{
			label: 'Current project directory',
			value: 'project',
			path: homeRelative(projectDir),
		},
	];

	const existingConfigOptions = [
		{label: 'Edit this configuration', value: 'edit'},
		{label: 'Create new config in different location', value: 'new'},
	];

	const handleLocationSelect = (item: LocationOption) => {
		onComplete(item.value);
	};

	const handleExistingConfigSelect = (item: {value: string}) => {
		if (item.value === 'edit') {
			const location: ConfigLocation = projectExists ? 'project' : 'global';
			onComplete(location);
		} else if (item.value === 'new') {
			setMode('select-location');
		} else {
			// Cancel
			onBack?.();
		}
	};

	// Handle Shift+Tab to go back from select-location to existing-config
	useInput((_input, key) => {
		if (key.shift && key.tab) {
			// If we're in select-location mode and came from existing-config, go back
			if (mode === 'select-location' && (projectExists || globalExists)) {
				setMode('existing-config');
			}
			// Otherwise, do nothing - this is the first screen of the wizard
			// The user should use Esc to exit the wizard completely
		}
	});

	if (mode === 'existing-config') {
		return (
			<Box flexDirection="column">
				<Box marginBottom={1} flexDirection="column">
					<Text bold color={colors.primary}>
						Configuration found at:{' '}
					</Text>
					<Text color={colors.secondary}>
						{isNarrow ? truncateMiddle(existingPath, 40) : existingPath}
					</Text>
				</Box>
				<StyledSelectInput
					items={existingConfigOptions}
					onSelect={(item: {value: string}) => handleExistingConfigSelect(item)}
				/>
			</Box>
		);
	}

	return (
		<Box flexDirection="column">
			<Box marginBottom={1}>
				<Text bold color={colors.primary}>
					{isNarrow
						? 'Where to create config?'
						: 'Where would you like to create your configuration?'}
				</Text>
			</Box>
			{globalExists && !projectExists && (
				<Box marginBottom={1} flexDirection="column">
					<Text color={colors.warning}>
						{isNarrow
							? 'Note: Global config exists'
							: 'Note: Global config exists at'}
					</Text>
					{!isNarrow && <Text color={colors.secondary}>{globalPath}</Text>}
				</Box>
			)}
			<StyledSelectInput
				items={locationOptions}
				onSelect={(item: LocationOption) => handleLocationSelect(item)}
				itemComponent={({isSelected, label, path}) => {
					const color = isSelected ? colors.primary : colors.text;
					const pathBudget = Math.max(
						MIN_PATH_BUDGET_CHARS,
						boxWidth - WIZARD_ROW_CHROME_CHARS,
					);
					return (
						<Box flexDirection="column">
							<Text color={color} wrap="truncate-end">
								{label}
							</Text>
							<Box marginLeft={2}>
								<Text color={colors.secondary} wrap="truncate-end">
									{truncateMiddle(path, pathBudget)}
								</Text>
							</Box>
						</Box>
					);
				}}
			/>
			{!isNarrow && (
				<Box marginTop={1}>
					<Text color={colors.secondary}>
						Tip: Project configs are useful for team settings. Global configs
						work across all projects.
					</Text>
				</Box>
			)}
		</Box>
	);
}
