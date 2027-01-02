import {Box, Text, useInput} from 'ink';
import {useState} from 'react';
import TextInput from '@/components/text-input';
import {StyledSelectInput} from '@/components/ui/styled-select-input';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {TYPING_GUARD_HINT, useTypingGuard} from '@/hooks/useTypingGuard';

export interface ArchitectReviewPromptProps {
	/** Keep the changes made during the Architect turn. */
	onKeep: () => void;
	/** Revert the changes made during the Architect turn. */
	onRevert: () => void;
	/** Revert the changes and ask the model to revise them. */
	onRevertAndRevise: (instructions: string) => void;
	/** Files changed during the Architect turn. */
	filesChanged: string[];
	/** Files that did not exist before the Architect turn. */
	filesMissing: string[];
}

type ArchitectAction = 'keep' | 'revert' | 'revertAndRevise';

interface ArchitectOption {
	label: string;
	value: ArchitectAction;
	description: string;
}

const OPTIONS: ArchitectOption[] = [
	{
		label: 'Keep',
		value: 'keep',
		description: 'Keep all changes made during this Architect turn',
	},
	{
		label: 'Revert',
		value: 'revert',
		description: 'Restore the files to their state before this turn',
	},
	{
		label: 'Revert & Revise',
		value: 'revertAndRevise',
		description: 'Restore the files and ask the model to revise its changes',
	},
];

// This list sits above the Keep/Revert/Revise choices in a footer that can't
// shrink, so a turn touching many files must not push those choices off
// screen. Matches LiveCompactCounts's cap in tool-result-display.tsx.
const MAX_FILE_LIST_ROWS = 5;

function FileList({files}: {files: string[]}) {
	const {colors} = useTheme();
	const hiddenCount = files.length - MAX_FILE_LIST_ROWS;
	return (
		<>
			{files.slice(0, MAX_FILE_LIST_ROWS).map(file => (
				<Text key={file} color={colors.secondary}>
					{'  '}
					{file}
				</Text>
			))}
			{hiddenCount > 0 && (
				<Text color={colors.secondary}>
					{'  '}+{hiddenCount} more
				</Text>
			)}
		</>
	);
}

export default function ArchitectReviewPrompt({
	onKeep,
	onRevert,
	onRevertAndRevise,
	filesChanged,
	filesMissing,
}: ArchitectReviewPromptProps) {
	const {colors} = useTheme();
	const typingGuard = useTypingGuard();
	const boxWidth = useTerminalWidth();
	const [highlighted, setHighlighted] = useState<ArchitectAction>('keep');
	const [isReviseMode, setIsReviseMode] = useState(false);
	const [reviseInstructions, setReviseInstructions] = useState('');

	// Escape keeps. It is the reflex key for "get me out of this prompt", so it
	// must resolve to the non-destructive branch - reverting here would discard
	// a whole turn's work on a keypress people make without reading. Keep is
	// still an explicit outcome, not a no-op: it clears the gate, reports what
	// it did, and releases the checkpoint.
	useInput((_input, key) => {
		if (key.escape) {
			if (isReviseMode) {
				setIsReviseMode(false);
				setReviseInstructions('');
			} else {
				onKeep();
			}
		}
	});

	const handleReviseSubmit = (value: string) => {
		const instructions = value.trim();
		if (!instructions) return;

		onRevertAndRevise(instructions);
	};

	const handleSelect = (item: {value: ArchitectAction}) => {
		if (item.value === 'keep') {
			onKeep();
		} else if (item.value === 'revert') {
			onRevert();
		} else {
			setIsReviseMode(true);
		}
	};

	const activeDescription =
		OPTIONS.find(option => option.value === highlighted)?.description ?? '';

	return (
		<Box
			flexDirection="column"
			marginTop={1}
			marginBottom={1}
			padding={1}
			width={boxWidth}
			borderStyle="bold"
			borderLeft={true}
			borderRight={false}
			borderTop={false}
			borderBottom={false}
			borderLeftColor={colors.primary}
		>
			<Box marginBottom={1}>
				<Text color={colors.primary} bold>
					Architect turn complete.{' '}
				</Text>
				<Text color={colors.secondary}>
					Review the changes before continuing.
				</Text>
			</Box>

			<Box flexDirection="column" marginBottom={1}>
				<Text color={colors.secondary} bold>
					Changed files: {filesChanged.length}
				</Text>

				<FileList files={filesChanged} />

				{filesMissing.length > 0 && (
					<Box flexDirection="column" marginTop={1}>
						<Text color={colors.secondary} bold>
							New files: {filesMissing.length}
						</Text>

						<FileList files={filesMissing} />
					</Box>
				)}
			</Box>

			{isReviseMode ? (
				<Box flexDirection="column">
					<Box>
						<Text color={colors.secondary}>{'> '}</Text>
						<TextInput
							value={reviseInstructions}
							onChange={setReviseInstructions}
							onSubmit={handleReviseSubmit}
							placeholder="Enter revision instructions..."
						/>
					</Box>
					<Box marginTop={1}>
						<Text color={colors.secondary}>
							Press Enter to submit, Escape to go back
						</Text>
					</Box>
				</Box>
			) : (
				<StyledSelectInput
					items={OPTIONS}
					onSelect={handleSelect}
					typingGuard={typingGuard}
					onHighlight={item => setHighlighted(item.value)}
				/>
			)}

			<Box marginTop={1}>
				<Text color={colors.secondary} italic wrap="wrap">
					{activeDescription}
				</Text>
			</Box>

			{/* Menu-only: while typing revise instructions Escape goes back rather
			    than keeping, and the input carries its own hint for that. */}
			{!isReviseMode && (
				<Box marginTop={1} flexDirection="column">
					{typingGuard.isLocked && (
						<Text color={colors.warning}>{TYPING_GUARD_HINT}</Text>
					)}
					<Text color={colors.secondary}>
						↑/↓ to move · Enter to select · Esc to keep
					</Text>
				</Box>
			)}
		</Box>
	);
}
