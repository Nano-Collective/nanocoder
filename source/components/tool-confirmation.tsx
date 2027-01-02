import {Box, Text, useInput} from 'ink';
import React from 'react';
import {RenderErrorBoundary} from '@/components/render-error-boundary';
import TextInput from '@/components/text-input';
import {StyledSelectInput} from '@/components/ui/styled-select-input';
import {TitledBoxWithPreferences} from '@/components/ui/titled-box';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {TYPING_GUARD_HINT, useTypingGuard} from '@/hooks/useTypingGuard';
import {getToolManager} from '@/message-handler';
import {getFileMutationCheckpointWarning} from '@/tools/approval-policy';
import {
	getToolJsonSchema,
	validateArgsAgainstSchema,
} from '@/tools/runtime/schema-validate';
import {
	formatSessionApprovalRule,
	type SessionApprovalRule,
	suggestSessionApprovalRule,
} from '@/tools/runtime/session-approval-rules';
import {hasIrreversibleCalls} from '@/tools/runtime/tool-approval';
import {
	normalizeDeclineNote,
	type ToolApprovalDecision,
} from '@/tools/runtime/tool-approval-decision';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import {formatValidationError} from '@/tools/runtime/tool-validation';
import type {ToolCall} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {getLogger} from '@/utils/logging';

interface ToolConfirmationProps {
	toolCall: ToolCall;
	onConfirm: (decision: ToolApprovalDecision) => void;
	onCancel: () => void;
	/**
	 * Why this call is being confirmed, when the answer is not self-evident -
	 * reading external content escalated it. Shown above the question.
	 */
	reason?: string;
}

interface ConfirmationOption {
	label: string;
	value: 'approve' | 'decline' | 'note' | 'approve-session';
}

/** Longest command shown in the "don't ask again" label; the rule keeps all of it. */
const MAX_RULE_LABEL_LENGTH = 40;

function describeSessionRule(rule: SessionApprovalRule): string {
	if (rule.kind === 'bash-command') {
		const command =
			rule.command.length > MAX_RULE_LABEL_LENGTH
				? `${rule.command.slice(0, MAX_RULE_LABEL_LENGTH)}…`
				: rule.command;
		return `\`${command}\``;
	}
	return formatSessionApprovalRule(rule);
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
	// "No, and tell the agent what to do instead": the select list gives way
	// to a one-line input. Escape goes back to the list rather than cancelling.
	const [isNoteMode, setIsNoteMode] = React.useState(false);
	const [note, setNote] = React.useState('');
	// useInput's handler reads this, so it never acts on a stale mode.
	const noteModeRef = React.useRef(false);
	noteModeRef.current = isNoteMode;

	const typingGuard = useTypingGuard(!isChecking);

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
		setIsNoteMode(false);
		setNote('');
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
	useInput((inputChar, key) => {
		if (key.escape) {
			if (noteModeRef.current) {
				setIsNoteMode(false);
				setNote('');
				return;
			}
			answerOnce(onCancel);
			return;
		}
		// Until the selector mounts and takes over, still notice typing.
		if (isChecking && !key.return) typingGuard.accepts(inputChar, key);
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
			answerOnce(() => onConfirm({kind: 'decline'}));
		}
	}, [hasFormatterError, hasValidationError, onConfirm, answerOnce]);

	const checkpointWarning = getFileMutationCheckpointWarning(
		toolCall.function.name,
		toolCall.function.arguments,
	);

	// The rule "don't ask again" would add, or undefined when the option must
	// not be offered (escalated, outside the project, irreversible, ...).
	const sessionRule = suggestSessionApprovalRule(
		toolCall.function.name,
		toolCall.function.arguments,
		{
			escalated: reason !== undefined,
			outsideCheckpoint: checkpointWarning !== undefined,
			knownTool: Boolean(toolManager?.getToolEntry(toolCall.function.name)),
		},
	);

	// "No" stays second so Down+Enter still declines, and the widest grant
	// goes last, where an extra keypress cannot reach it by accident.
	const options: ConfirmationOption[] = [
		{label: '✓ Yes, execute this tool', value: 'approve'},
		{label: '✗ No, cancel execution', value: 'decline'},
		{label: '✎ No, and tell the agent what to do instead…', value: 'note'},
	];
	if (sessionRule && !hasValidationError) {
		options.push({
			label: `✓ Yes, and don't ask again this session for ${describeSessionRule(sessionRule)}`,
			value: 'approve-session',
		});
	}

	const handleSelect = (item: ConfirmationOption) => {
		switch (item.value) {
			case 'approve':
				answerOnce(() => onConfirm({kind: 'approve'}));
				return;
			case 'decline':
				answerOnce(() => onConfirm({kind: 'decline'}));
				return;
			case 'note':
				setIsNoteMode(true);
				return;
			case 'approve-session':
				if (sessionRule) {
					answerOnce(() =>
						onConfirm({kind: 'approve-session', rule: sessionRule}),
					);
				}
				return;
		}
	};

	const submitNote = (value: string) => {
		const declineNote = normalizeDeclineNote(value);
		answerOnce(() =>
			onConfirm(
				declineNote ? {kind: 'decline', note: declineNote} : {kind: 'decline'},
			),
		);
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

						{isNoteMode ? (
							<Box flexDirection="column">
								<Text color={colors.tool}>
									Tell the agent what to do instead:
								</Text>
								<Box>
									<Text color={colors.secondary}>{'> '}</Text>
									<TextInput
										value={note}
										onChange={setNote}
										onSubmit={submitNote}
									/>
								</Box>
							</Box>
						) : (
							<Box flexDirection="column">
								<StyledSelectInput
									items={options}
									onSelect={handleSelect}
									typingGuard={typingGuard}
								/>
								{/* Its own line, not the label: the list cuts long labels. */}
								{sessionRule !== undefined &&
									sessionRule.kind !== 'bash-command' &&
									hasIrreversibleCalls(sessionRule.toolName) && (
										<Text color={colors.secondary}>
											{`Don't ask again never covers ${sessionRule.toolName} deletes or overwrites.`}
										</Text>
									)}
							</Box>
						)}

						<Box marginTop={1} flexDirection="column">
							{!isNoteMode && typingGuard.isLocked && (
								<Text color={colors.warning}>{TYPING_GUARD_HINT}</Text>
							)}
							<Text color={colors.secondary}>
								{isNoteMode
									? 'Enter to send, Escape to go back'
									: 'Press Escape to cancel'}
							</Text>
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
