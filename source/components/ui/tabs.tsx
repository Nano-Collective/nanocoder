import {Box, Text, useInput} from 'ink';
import {getColors} from '@/config/index';

interface TabsProps<N extends string> {
	tabs: ReadonlyArray<{name: N; label: string}>;
	active: N;
	onChange: (name: N) => void;
}

/**
 * A row of tabs. Tab and → select the next one, ← the previous, wrapping
 * around. Shift+Tab is left to the caller, which uses it to go back.
 */
export function Tabs<N extends string>({tabs, active, onChange}: TabsProps<N>) {
	const colors = getColors();
	const activeIndex = tabs.findIndex(tab => tab.name === active);

	useInput((_input, key) => {
		const step =
			key.rightArrow || (key.tab && !key.shift) ? 1 : key.leftArrow ? -1 : 0;
		const next = tabs[(activeIndex + step + tabs.length) % tabs.length];
		if (step !== 0 && next) onChange(next.name);
	});

	return (
		<Box>
			{tabs.map((tab, index) => (
				<Box key={tab.name}>
					{index > 0 && <Text color={colors.secondary}> | </Text>}
					<Text color={colors.secondary}>{index + 1}. </Text>
					<Text
						backgroundColor={index === activeIndex ? colors.success : undefined}
						color={index === activeIndex ? 'black' : undefined}
					>
						{tab.label}
					</Text>
				</Box>
			))}
		</Box>
	);
}
