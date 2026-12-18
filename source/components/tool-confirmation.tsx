import {Box, Text, useInput} from 'ink';
import React from 'react';
import {RenderErrorBoundary} from '@/components/render-error-boundary';
import {StyledSelectInput} from '@/components/ui/styled-select-input';
import {TitledBoxWithPreferences} from '@/components/ui/titled-box';
import {addPermissionAllowRuleToProjectConfig} from '@/config/config-writer';
import {reloadAppConfig} from '@/config/index';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {getToolManager} from '@/message-handler';
import {getFileMutationCheckpointWarning} from '@/tools/approval-policy';
import {suggestExecuteBashAllowRule} from '@/tools/command-permissions';
import {
	getToolJsonSchema,
	validateArgsAgainstSchema,
} from '@/tools/runtime/schema-validate';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import {formatValidationError} from '@/tools/runtime/tool-validation';
import type {ToolCall} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {getLogger} from '@/utils/logging';

interface ToolConfirmationProps {
	toolCall: ToolCall;
	onConfirm: (confirmed: boolean) => void;
	onCancel: () => void;
	/**
	 * Why this call is being confirmed, when the answer is not self-evident -
	 * reading external content escalated it. Shown above the question.
	 */
	reason?: string;
}

interface ConfirmationOption {
	label: string;
	value: 'approve' | 'deny' | 'allow-rule';
}

export default function ToolConfirmation({
	toolCall,
	onConfirm,
	onCancel,
	reason,
}: ToolConfirmationProps) {
	const boxWidth = useTerminalWidth();
	const {colors} = useTheme();
	const [formatterPreview, setFormatterPreview] = React.useState<
		React.ReactElement | string | null
	>(null);
	const [isLoadingPreview, setIsLoadingPreview] = React.useState(false);
	const [hasFormatterError, setHasFormatterError] = React.useState(false);
	const [hasValidationError, setHasValidationError] = React.useState(false);
	// True until the schema check, validator and formatter preview have all
	// settled. The Yes/No selector stays unmounted until then so Enter cannot
	// approve a call before it has been checked and shown. Escape still cancels.
	const [isChecking, setIsChecking] = React.useState(true);

	// One answer per request. The queue in useGlobalHandlerQueues resolves its
	// head on every answer, so a second answer for a request that is already
	// settled would consume the NEXT queued request and resolve it with this
	// answer without ever showing it — a silent approval of a tool the user was
	// never asked about. Escape and the formatter-crash auto-cancel below are
	// two paths into the same slot, so the guard covers all of them.
	//
	// Reset when a new request arrives: chat-input keys this component on
	// toolCall.id so queue advances remount it, but the guard must not depend on
	// that key surviving a future refactor. Mirrors question-prompt.tsx.
	const answeredRef = React.useRef(false);
	const [previousToolCall, setPreviousToolCall] = React.useState(toolCall);
	if (toolCall !== previousToolCall) {
		setPreviousToolCall(toolCall);
		answeredRef.current = false;
		// Reset during render, not in the preview effect: the auto-cancel effect
		// runs in the same commit and would act on the previous request's
		// formatter error, cancelling the new call before it is shown.
		setIsChecking(true);
		setIsLoadingPreview(false);
		setHasFormatterError(false);
		setHasValidationError(false);
		setFormatterPreview(null);
	}
	const answerOnce = React.useCallback((settle: () => void) => {
		if (answeredRef.current) return;
		answeredRef.current = true;
		settle();
	}, []);

	// Get MCP tool info for display
	const toolManager = getToolManager();
	const mcpInfo = toolManager?.getMCPToolInfo(toolCall.function.name) || {
		isMCPTool: false,
	};

	// Load formatter preview
	React.useEffect(() => {
		// A newer request (or theme change) re-runs this effect; results from
		// the stale run must not open the gate for the new one.
		let cancelled = false;
		setIsChecking(true);
		setIsLoadingPreview(false);
		setHasFormatterError(false);
		setHasValidationError(false);
		setFormatterPreview(null);

		const loadPreview = async () => {
			try {
				if (!toolManager) return;

				let parsedArgs: Record<string, unknown> = {};
				try {
					parsedArgs = parseToolArguments(toolCall.function.arguments);
				} catch {
					// Leave as {} — the schema/validator will surface the real problem.
				}

				// runToolTurn prechecks interactive calls; subagents still use this.
				// 1. Schema type-check — the same check the executed handler runs, so a
				// wrong-typed argument shows red here and is fed back to the model.
				const schema = getToolJsonSchema(
					toolManager.getToolEntry(toolCall.function.name)?.tool,
				);
				const typeErrors = schema
					? validateArgsAgainstSchema(parsedArgs, schema)
					: [];
				if (typeErrors.length > 0) {
					const msg = formatValidationError(
						'one or more arguments have the wrong type — fix the types and call the tool again',
						typeErrors,
					);
					setHasValidationError(true);
					setFormatterPreview(<Text color={colors.error}>{msg}</Text>);
					return;
				}

				// 2. Per-tool validator.
				const validator = toolManager.getToolValidator(toolCall.function.name);
				if (validator) {
					try {
						const validationResult = await validator(parsedArgs);
						if (cancelled) return;
						if (!validationResult.valid) {
							setHasValidationError(true);
							setFormatterPreview(
								<Text color={colors.error}>{validationResult.error}</Text>,
							);
							return;
						}
					} catch (error) {
						if (cancelled) return;
						const logger = getLogger();
						logger.error(
							{error: formatError(error)},
							'Error running validator',
						);
						const errorMsg = `Validation error: ${formatError(error)}`;
						setHasValidationError(true);
						setFormatterPreview(<Text color={colors.error}>{errorMsg}</Text>);
						return;
					}
				}

				// 3. Formatter preview.
				const formatter = toolManager.getToolFormatter(toolCall.function.name);
				if (formatter) {
					setIsLoadingPreview(true);
					try {
						const preview = await formatter(parsedArgs);
						if (cancelled) return;
						setFormatterPreview(preview);
					} catch (error) {
						if (cancelled) return;
						const logger = getLogger();
						logger.error(
							{error: formatError(error)},
							'Error loading formatter preview',
						);
						setHasFormatterError(true);
						setFormatterPreview(
							<Text color={colors.error}>Error: {String(error)}</Text>,
						);
					} finally {
						if (!cancelled) setIsLoadingPreview(false);
					}
				}
			} finally {
				if (!cancelled) setIsChecking(false);
			}
		};

		void loadPreview();

		return () => {
			cancelled = true;
		};
	}, [toolCall, toolManager, colors.error]);

	// Handle escape key to cancel
	useInput((_inputChar, key) => {
		if (key.escape) {
			answerOnce(onCancel);
		}
	});

	// Auto-handle formatter crashes without user interaction. Schema-validation
	// errors are deliberately NOT auto-resolved: auto-approving would execute the
	// tool without the user ever seeing the consent prompt. Instead the prompt
	// renders below together with the validation error, and approving re-runs
	// the validator so the error is fed back to the model for self-correction.
	//
	// Deliberate trade-off: a malformed approval-required call now costs the user
	// a consent prompt that previously self-resolved silently (auto-execute →
	// validation error → model correction → one approval for the valid call).
	// Nothing executes without consent is the requirement; the prompt is the
	// cost. Revisit only if prompt fatigue becomes measurably worse than the
	// consent gap it closes.
	React.useEffect(() => {
		if (hasFormatterError && !hasValidationError) {
			// Automatically cancel the tool execution only for formatter crashes
			answerOnce(() => onConfirm(false));
		}
	}, [hasFormatterError, hasValidationError, onConfirm, answerOnce]);

	const checkpointWarning = getFileMutationCheckpointWarning(
		toolCall.function.name,
		toolCall.function.arguments,
	);

	let command: string | null = null;
	if (toolCall.function.name === 'execute_bash') {
		try {
			const parsed = parseToolArguments<Record<string, unknown>>(
				toolCall.function.arguments,
			);
			command = typeof parsed.command === 'string' ? parsed.command : null;
		} catch {
			command = null;
		}
	}
	const suggestedAllowRule =
		command !== null ? suggestExecuteBashAllowRule(command) : null;
	const suggestedPattern =
		suggestedAllowRule?.match(/^execute_bash\((.*)\)$/)?.[1] ?? null;
	const suggestedLabel =
		suggestedPattern === null
			? null
			: suggestedPattern.endsWith('*')
				? `✓ Always allow commands starting with "${suggestedPattern.slice(0, -1)}"`
				: `✓ Always allow this command ("${suggestedPattern}")`;

	const options: ConfirmationOption[] = [
		{label: '✓ Yes, execute this tool', value: 'approve'},
		...(suggestedAllowRule && suggestedLabel
			? [
					{
						label: suggestedLabel,
						value: 'allow-rule' as const,
					},
				]
			: []),
		{label: '✗ No, cancel execution', value: 'deny'},
	];

	const handleSelect = (item: ConfirmationOption) => {
		answerOnce(() => {
			if (item.value === 'allow-rule' && suggestedAllowRule) {
				const saved = addPermissionAllowRuleToProjectConfig(suggestedAllowRule);
				if (saved) {
					// Reload so the saved rule applies to the rest of this session.
					reloadAppConfig();
				}
				onConfirm(true);
				return;
			}
			onConfirm(item.value === 'approve');
		});
	};

	return (
		<TitledBoxWithPreferences
			title="Tool Approval"
			width={boxWidth}
			borderColor={colors.tool}
			paddingX={2}
			paddingY={1}
			marginBottom={1}
		>
			<Box flexDirection="column">
				{isChecking && !isLoadingPreview && (
					<Box marginBottom={1}>
						<Text color={colors.secondary}>Checking tool call...</Text>
					</Box>
				)}

				{checkpointWarning && (
					<Box marginBottom={1}>
						<Text color={colors.warning}>{checkpointWarning}</Text>
					</Box>
				)}

				{/* Formatter preview */}
				{isLoadingPreview && (
					<Box marginBottom={1}>
						<Text color={colors.secondary}>Loading preview...</Text>
					</Box>
				)}

				{formatterPreview && !isLoadingPreview && (
					<Box marginBottom={1} flexDirection="column">
						<Box>
							{React.isValidElement(formatterPreview) ? (
								<RenderErrorBoundary label={toolCall.function.name}>
									{formatterPreview}
								</RenderErrorBoundary>
							) : (
								<Text color={colors.text}>{String(formatterPreview)}</Text>
							)}
						</Box>
					</Box>
				)}

				{isChecking && (
					<Box>
						<Text color={colors.secondary}>Press Escape to cancel</Text>
					</Box>
				)}

				{/* Show the approval prompt once every check has settled, unless a
					formatter crash already auto-cancelled the call. Validation
					errors render above the prompt so the user sees what is wrong
					before deciding. */}
				{!isChecking && !hasFormatterError && (
					<>
						{reason !== undefined && (
							<Box marginBottom={1}>
								<Text color={colors.warning}>{`⚠ ${reason}`}</Text>
							</Box>
						)}

						<Box marginBottom={1}>
							<Text color={colors.tool}>
								{`Do you want to execute ${
									mcpInfo.isMCPTool
										? `MCP tool "${toolCall.function.name}" from server "${mcpInfo.serverName}"`
										: `tool "${toolCall.function.name}"`
								}?`}
							</Text>
						</Box>

						<StyledSelectInput items={options} onSelect={handleSelect} />

						<Box marginTop={1}>
							<Text color={colors.secondary}>Press Escape to cancel</Text>
						</Box>
					</>
				)}

				{/* Show automatic cancellation message for formatter crashes only */}
				{hasFormatterError && !hasValidationError && (
					<Box marginTop={1}>
						<Text color={colors.error}>
							Tool execution cancelled due to formatter error.
						</Text>
						<Text color={colors.secondary}>Press Escape to continue</Text>
					</Box>
				)}
			</Box>
		</TitledBoxWithPreferences>
	);
}
