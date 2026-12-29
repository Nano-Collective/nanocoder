import {Box, Text, useInput} from 'ink';
import {Tab, Tabs} from 'ink-tab';
import {useEffect, useState} from 'react';
import TextInput from '@/components/text-input';
import {StyledSelectInput} from '@/components/ui/styled-select-input';
import {getColors} from '@/config/index';
import {usePaste} from '@/hooks/usePaste';
import {useResponsiveTerminal} from '@/hooks/useTerminalWidth';
import {applyFormEdits} from '../edit-merge';
import {
	formatArgsField,
	MCP_TEMPLATES,
	type McpServerConfig,
	type McpTemplate,
	resolveMcpTemplateId,
} from '../templates/mcp-templates';
import {useWizardEscape} from '../wizard-escape';
import {useListLimit} from './use-list-limit';
import {useWizardForm} from './use-wizard-form';

/**
 * The tabs step carries more furniture than a plain list step — the tab bar
 * and its "Select a … server to add:" prompt sit between the heading and the
 * list, and a navigation hint sits under it.
 */
const TABS_CHROME_ROWS = 18;

interface McpStepProps {
	onComplete: (mcpServers: Record<string, McpServerConfig>) => void;
	onBack?: () => void;
	onDelete?: () => void;
	existingServers?: Record<string, McpServerConfig>;
	configExists?: boolean;
	/**
	 * Open straight into the edit/delete choice for this server instead of the
	 * initial menu. An unknown name falls back to the normal menu, since the
	 * caller lists the resolved config while this step lists whichever config
	 * file the wizard loaded.
	 */
	initialEditName?: string;
}

function findServerName(
	servers: Record<string, McpServerConfig>,
	name: string | undefined,
): string | null {
	if (!name) return null;
	return Object.hasOwn(servers, name) ? name : null;
}

/** Fields entered as multiple lines (Enter adds a line, Esc submits). */
const MULTILINE_FIELDS = new Set(['envVars', 'headers']);

/**
 * Starting buffer for a multiline field: its saved answer, so editing a
 * server shows (and keeps) its existing env vars or headers. The buffer, not
 * the answer, is what the field submits.
 */
function multilineSeed(
	template: McpTemplate,
	index: number,
	answers: Record<string, string>,
): string {
	const name = template.fields[index]?.name;
	return name && MULTILINE_FIELDS.has(name) ? (answers[name] ?? '') : '';
}

type Mode =
	| 'initial-menu'
	| 'tabs'
	| 'edit-selection'
	| 'edit-or-delete'
	| 'field-input';

interface TemplateOption {
	label: string;
	value: string;
	category?: string;
}

export function McpStep({
	onComplete,
	onBack,
	onDelete,
	existingServers = {},
	configExists = false,
	initialEditName,
}: McpStepProps) {
	const colors = getColors();
	const {isNarrow} = useResponsiveTerminal();
	const tabsListLimit = useListLimit(TABS_CHROME_ROWS);
	const editListLimit = useListLimit();
	const [servers, setServers] =
		useState<Record<string, McpServerConfig>>(existingServers);

	// Update servers when existingServers prop changes
	useEffect(() => {
		setServers(existingServers);
	}, [existingServers]);

	const [mode, setMode] = useState<Mode>(() =>
		findServerName(existingServers, initialEditName) === null
			? 'initial-menu'
			: 'edit-or-delete',
	);
	const {
		selectedTemplate,
		currentFieldIndex,
		fieldAnswers,
		setFieldAnswers,
		startingAnswers,
		currentValue,
		setCurrentValue,
		error,
		setError,
		inputKey,
		beginTemplate,
		loadField,
		resetForm,
		bumpInputKey,
	} = useWizardForm<McpTemplate>();
	const [multilineBuffer, setMultilineBuffer] = useState('');
	const [editingServerName, setEditingServerName] = useState<string | null>(
		() => findServerName(existingServers, initialEditName),
	);
	const activeField =
		mode === 'field-input'
			? selectedTemplate?.fields[currentFieldIndex]
			: undefined;
	const isMultilineActive = MULTILINE_FIELDS.has(activeField?.name ?? '');
	useWizardEscape(
		activeField ? (isMultilineActive ? 'Submit field' : 'Back') : null,
	);
	usePaste(text => setMultilineBuffer(prev => prev + text), isMultilineActive);
	const [activeTab, setActiveTab] = useState<'local' | 'remote'>('local');

	const serverCount = Object.keys(servers).length;

	// Filter templates by category
	const localTemplates = MCP_TEMPLATES.filter(
		template => template.category === 'local',
	);
	const remoteTemplates = MCP_TEMPLATES.filter(
		template => template.category === 'remote',
	);

	// Initial menu options
	const initialOptions = [
		{label: 'Add MCP servers', value: 'add'},
		...(serverCount > 0
			? [{label: 'Edit existing servers', value: 'edit'}]
			: []),
		{label: 'Done & Save', value: 'done'},
		...(configExists && onDelete
			? [{label: 'Delete config file', value: 'delete'}]
			: []),
	];

	// Create template options for current tab
	const getTemplateOptions = (): TemplateOption[] => {
		if (mode === 'tabs') {
			const options: TemplateOption[] = [];
			const templates =
				activeTab === 'local' ? localTemplates : remoteTemplates;

			// Add templates for current tab
			templates.forEach(template => {
				options.push({
					label: isNarrow
						? `${template.name}`
						: `${template.name} - ${template.description}`,
					value: template.id,
					category: activeTab,
				});
			});

			// Add done option at the end
			options.push({
				label: 'Done & Save',
				value: 'done',
			});

			return options;
		}

		return [];
	};

	const handleInitialSelect = (item: {value: string}) => {
		if (item.value === 'add') {
			setMode('tabs');
		} else if (item.value === 'edit') {
			setMode('edit-selection');
		} else if (item.value === 'done') {
			onComplete(servers);
		} else if (item.value === 'delete' && onDelete) {
			onDelete();
		}
	};

	const handleTemplateSelect = (item: TemplateOption) => {
		if (item.value === 'done') {
			// Done adding servers
			onComplete(servers);
			return;
		}

		// Adding new server
		const template = MCP_TEMPLATES.find(t => t.id === item.value);
		if (template) {
			// Check if template has no fields
			if (template.fields.length === 0) {
				// Automatically build config and add server when no fields are required
				try {
					const serverConfig = template.buildConfig({});
					setServers({...servers, [serverConfig.name]: serverConfig});
					// Stay in tabs mode to allow adding more servers
					setMode('tabs');
				} catch (err) {
					setError(
						err instanceof Error
							? err.message
							: 'Failed to build configuration',
					);
				}
			} else {
				// Template has fields, proceed with normal flow
				setEditingServerName(null); // Not editing
				beginTemplate(template);
				setMultilineBuffer('');
				setMode('field-input');
			}
		}
	};

	const handleEditSelect = (item: TemplateOption) => {
		// Store the server name and show edit/delete options
		if (item.value.startsWith('edit-')) {
			const serverKey = item.value.replace('edit-', '');
			setEditingServerName(serverKey);
			setMode('edit-or-delete');
		}
	};

	const handleEditOrDeleteChoice = (item: {value: string}) => {
		if (item.value === 'delete' && editingServerName !== null) {
			// Delete the server
			const newServers = {...servers};
			delete newServers[editingServerName];
			setServers(newServers);
			setEditingServerName(null);
			// Go back to initial menu after deleting
			setMode('initial-menu');
			return;
		}

		if (item.value === 'edit' && editingServerName !== null) {
			const server = servers[editingServerName];
			if (server) {
				// Resolve the template that built this server. Prefer the stamped
				// templateId / tags over the server name so a custom-named
				// instance (e.g. `you-paid`) resolves back to its template
				// instead of falling through to `custom`, which rebuilds it from
				// generic fields rather than the template's own.
				const templateId = resolveMcpTemplateId(server);
				const template =
					(templateId
						? MCP_TEMPLATES.find(t => t.id === templateId)
						: undefined) ||
					MCP_TEMPLATES.find(t => t.id === editingServerName) ||
					MCP_TEMPLATES.find(t => t.id === 'custom');

				if (template) {
					// Pre-populate field answers from existing server
					const answers: Record<string, string> = {};

					// Map server properties to field names based on template fields
					for (const field of template.fields) {
						if (field.name === 'serverName' && server.name) {
							answers.serverName = server.name;
						} else if (field.name === 'transport' && server.transport) {
							answers.transport = server.transport;
						} else if (field.name === 'url' && server.url) {
							answers.url = server.url;
						} else if (field.name === 'headers' && server.headers) {
							// Custom MCP Server: servers from a removed template
							// (Serply, FXMacroData) land here and keep their key
							// only through this field.
							answers.headers = Object.entries(server.headers)
								.map(([key, value]) => `${key}: ${value}`)
								.join('\n');
						} else if (field.name === 'command' && server.command) {
							answers.command = server.command;
						} else if (field.name === 'allowedDirs' && server.args) {
							// Special handling for filesystem server - extract allowed directories
							const packageIndex = server.args.findIndex(arg =>
								arg.includes('@modelcontextprotocol/server-filesystem'),
							);
							if (packageIndex !== -1) {
								const dirs = server.args.slice(packageIndex + 1);
								answers.allowedDirs = dirs.join(', ');
							}
						} else if (field.name === 'args' && server.args) {
							answers.args = formatArgsField(server.args);
						} else if (field.name === 'envVars' && server.env) {
							answers.envVars = Object.entries(server.env)
								.map(([key, value]) => `${key}=${value}`)
								.join('\n');
						} else if (field.name === 'apiKey') {
							// Try env first, then a bearer Authorization header.
							// `you` uses `apiKey`. `github-remote` uses
							// `githubToken`.
							const apiKeyEntry = server.env
								? Object.entries(server.env).find(
										([key]) => key.includes('API_KEY') || key.includes('TOKEN'),
									)
								: undefined;
							if (apiKeyEntry) {
								answers.apiKey = apiKeyEntry[1];
							} else if (server.headers?.Authorization?.startsWith('Bearer ')) {
								answers.apiKey = server.headers.Authorization.slice(
									'Bearer '.length,
								);
							}
						} else if (
							field.name === 'githubToken' &&
							server.headers?.Authorization?.startsWith('Bearer ')
						) {
							answers.githubToken = server.headers.Authorization.slice(
								'Bearer '.length,
							);
						}
					}

					beginTemplate(template, answers);
					setMultilineBuffer(multilineSeed(template, 0, answers));
					setMode('field-input');
				}
			}
		}
	};

	const handleFieldSubmit = () => {
		if (!selectedTemplate) return;

		const currentField = selectedTemplate.fields[currentFieldIndex];
		if (!currentField) return;

		// For multiline fields, handle differently
		const isMultiline = MULTILINE_FIELDS.has(currentField.name);
		const finalValue = isMultiline ? multilineBuffer : currentValue.trim();

		// Validate required fields
		if (currentField.required && !finalValue) {
			setError('This field is required');
			return;
		}

		// Validate with custom validator
		if (currentField.validator && finalValue) {
			const validationError = currentField.validator(finalValue);
			if (validationError) {
				setError(validationError);
				return;
			}
		}

		// Save answer
		const newAnswers = {
			...fieldAnswers,
			[currentField.name]: finalValue,
		};
		setFieldAnswers(newAnswers);
		setError(null);

		// Move to next field or complete
		if (currentFieldIndex < selectedTemplate.fields.length - 1) {
			loadField(selectedTemplate, currentFieldIndex + 1, newAnswers);
			setMultilineBuffer(
				multilineSeed(selectedTemplate, currentFieldIndex + 1, newAnswers),
			);
		} else {
			// Build config and add/update server
			try {
				if (editingServerName !== null) {
					// Keep every setting the form doesn't show, and the position.
					const edited = applyFormEdits(
						selectedTemplate,
						servers[editingServerName],
						startingAnswers,
						newAnswers,
					);
					if (
						edited.name !== editingServerName &&
						Object.hasOwn(servers, edited.name)
					) {
						setError(`A server named '${edited.name}' already exists`);
						return;
					}
					setServers(
						Object.fromEntries(
							Object.entries(servers).map(([key, server]) =>
								key === editingServerName
									? [edited.name, edited]
									: [key, server],
							),
						),
					);
				} else {
					const serverConfig = selectedTemplate.buildConfig(newAnswers);
					// Add new server
					setServers({...servers, [serverConfig.name]: serverConfig});
				}

				// Reset for next server
				resetForm();
				setMultilineBuffer('');
				setEditingServerName(null);
				setMode('tabs');
			} catch (err) {
				setError(
					err instanceof Error ? err.message : 'Failed to build configuration',
				);
			}
		}
	};

	const editOptions: TemplateOption[] = [
		...Object.entries(servers).map(([key, server], index) => ({
			label: `${index + 1}. ${server.name}`,
			value: `edit-${key}`,
		})),
	];

	// Handle keyboard navigation
	useInput((input, key) => {
		// Handle Shift+Tab for going back (but not regular Tab, let Tabs component handle it)
		if (key.shift && key.tab) {
			if (mode === 'field-input') {
				// In field input mode, check if we can go back to previous field
				if (currentFieldIndex > 0) {
					// Go back to previous field
					if (selectedTemplate) {
						loadField(selectedTemplate, currentFieldIndex - 1, fieldAnswers);
						setMultilineBuffer(
							multilineSeed(
								selectedTemplate,
								currentFieldIndex - 1,
								fieldAnswers,
							),
						);
					} else {
						setMultilineBuffer('');
					}
					bumpInputKey(); // Force remount to reset cursor position
					setError(null);
				} else {
					// At first field, go back based on context
					if (editingServerName !== null) {
						// Was editing, go back to edit-or-delete choice
						setMode('edit-or-delete');
					} else {
						// Was adding, go back to tabs
						setMode('tabs');
					}
					resetForm();
					setMultilineBuffer('');
				}
			} else if (mode === 'edit-or-delete') {
				// In edit-or-delete, go back to edit selection
				setEditingServerName(null);
				setMode('edit-selection');
			} else if (mode === 'edit-selection') {
				// In edit selection, go back to initial menu
				setMode('initial-menu');
			} else if (mode === 'tabs') {
				// At tabs screen, go back to initial menu
				setMode('initial-menu');
			} else if (mode === 'initial-menu' && onBack) {
				// At initial menu, call parent's onBack
				onBack();
			}
			return;
		}

		if (mode === 'field-input' && selectedTemplate) {
			const currentField = selectedTemplate.fields[currentFieldIndex];
			const isMultiline = MULTILINE_FIELDS.has(currentField?.name ?? '');

			if (isMultiline) {
				// Handle multiline input. Keys can reach this handler faster
				// than the component re-renders (Ink also fires every key from
				// one stdin chunk in the same tick), so each update builds on
				// the previous one rather than on the `multilineBuffer` this
				// render closed over - otherwise fast typing drops characters.
				if (key.return) {
					// Add newline to buffer
					setMultilineBuffer(prev => prev + '\n');
				} else if (key.escape) {
					// Submit multiline input on Escape
					handleFieldSubmit();
				} else if (key.backspace) {
					setMultilineBuffer(prev => prev.slice(0, -1));
				} else if (!key.ctrl && !key.meta && input) {
					setMultilineBuffer(prev => prev + input);
				}
			} else {
				if (key.return) {
					handleFieldSubmit();
				} else if (key.escape) {
					// Go back to tabs or initial menu
					if (editingServerName !== null) {
						setMode('edit-or-delete');
					} else {
						setMode('tabs');
					}
					resetForm();
					setMultilineBuffer('');
				}
			}
		}
	});

	if (mode === 'initial-menu') {
		return (
			<Box flexDirection="column">
				<Box marginBottom={1}>
					<Text bold color={colors.primary}>
						Configure MCP Servers
					</Text>
				</Box>
				{serverCount > 0 && (
					<Box flexDirection="column" marginBottom={1}>
						<Text color={colors.success}>
							{serverCount} MCP server(s) configured:
						</Text>
						{Object.values(servers).map((server, index) => (
							<Text key={index} color={colors.secondary}>
								• {server.name} ({server.transport})
							</Text>
						))}
					</Box>
				)}
				<StyledSelectInput
					items={initialOptions}
					onSelect={(item: {value: string}) => handleInitialSelect(item)}
				/>
			</Box>
		);
	}

	if (mode === 'tabs') {
		const templateOptions = getTemplateOptions();

		return (
			<Box flexDirection="column">
				<Box marginBottom={1}>
					<Text bold color={colors.primary}>
						Add MCP Servers:
					</Text>
				</Box>
				{serverCount > 0 && (
					<Box marginBottom={1}>
						<Text color={colors.success}>
							Added:{' '}
							{Object.values(servers)
								.map(s => s.name)
								.join(', ')}
						</Text>
					</Box>
				)}
				<Tabs
					onChange={name => setActiveTab(name as 'local' | 'remote')}
					defaultValue={activeTab}
					flexDirection="row"
					colors={{
						activeTab: {
							color: colors.success,
						},
					}}
				>
					<Tab name="local">Local Servers (STDIO)</Tab>
					<Tab name="remote">Remote Servers (HTTP/WebSocket)</Tab>
				</Tabs>
				<Box marginTop={1} marginBottom={1}>
					<Text>
						{activeTab === 'local'
							? 'Select a local MCP server to add:'
							: 'Select a remote MCP server to add:'}
					</Text>
				</Box>
				<StyledSelectInput
					items={templateOptions}
					limit={tabsListLimit}
					onSelect={handleTemplateSelect}
				/>
				<Box marginTop={1}>
					<Text color={colors.secondary}>
						Arrow keys: Navigate (list scrolls) | Tab: Switch tabs
					</Text>
				</Box>
			</Box>
		);
	}

	if (mode === 'edit-selection') {
		return (
			<Box flexDirection="column">
				<Box marginBottom={1}>
					<Text bold color={colors.primary}>
						Select an MCP server to edit:
					</Text>
				</Box>
				<StyledSelectInput
					items={editOptions}
					limit={editListLimit}
					onSelect={(item: TemplateOption) => handleEditSelect(item)}
				/>
			</Box>
		);
	}

	if (mode === 'edit-or-delete') {
		const server =
			editingServerName !== null ? servers[editingServerName] : null;
		const editOrDeleteOptions = [
			{label: 'Edit this server', value: 'edit'},
			{label: 'Delete this server', value: 'delete'},
		];

		return (
			<Box flexDirection="column">
				<Box marginBottom={1}>
					<Text bold color={colors.primary}>
						{server?.name} - What would you like to do?
					</Text>
				</Box>
				<StyledSelectInput
					items={editOrDeleteOptions}
					onSelect={(item: {value: string}) => handleEditOrDeleteChoice(item)}
				/>
			</Box>
		);
	}

	if (mode === 'field-input' && selectedTemplate) {
		const currentField = selectedTemplate.fields[currentFieldIndex];
		if (!currentField) return null;

		const isMultiline = MULTILINE_FIELDS.has(currentField.name);

		return (
			<Box flexDirection="column">
				<Box marginBottom={1}>
					<Text bold color={colors.primary}>
						{selectedTemplate.name} Configuration
					</Text>
					<Text>
						{' '}
						(Field {currentFieldIndex + 1}/{selectedTemplate.fields.length})
					</Text>
				</Box>

				<Box>
					<Text>
						{currentField.prompt}
						{currentField.required && <Text color={colors.error}> *</Text>}
						{currentField.default && <Text> [{currentField.default}]</Text>}:{' '}
						{currentField.sensitive && '****'}
					</Text>
				</Box>

				{isMultiline ? (
					<Box flexDirection="column" marginBottom={1}>
						<Box
							borderStyle="round"
							borderColor={colors.secondary}
							paddingX={1}
						>
							<Text>{multilineBuffer || <Text>(empty)</Text>}</Text>
						</Box>
						<Box marginTop={1}>
							<Text color={colors.secondary}>
								Type to add lines. Press Esc when done to submit.
							</Text>
						</Box>
					</Box>
				) : currentField.sensitive ? (
					<Box
						marginBottom={1}
						borderStyle="round"
						borderColor={colors.secondary}
					>
						<TextInput
							key={inputKey}
							value={currentValue}
							onChange={setCurrentValue}
							onSubmit={handleFieldSubmit}
							mask="*"
						/>
					</Box>
				) : (
					<Box
						marginBottom={1}
						borderStyle="round"
						borderColor={colors.secondary}
					>
						<TextInput
							key={inputKey}
							value={currentValue}
							onChange={setCurrentValue}
							onSubmit={handleFieldSubmit}
						/>
					</Box>
				)}

				{error && (
					<Box marginBottom={1}>
						<Text color={colors.error}>{error}</Text>
					</Box>
				)}

				<Box>
					<Text color={colors.secondary}>
						{isMultiline ? 'Press Esc to submit' : 'Press Enter to continue'}
					</Text>
				</Box>
			</Box>
		);
	}

	return null;
}
