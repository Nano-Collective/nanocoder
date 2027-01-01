/**
 * /skills schedule (formerly /schedule) — read-only view of cron subscriptions declared across all
 * loaded skills.
 *
 * The legacy `.nanocoder/schedules.json`-backed scheduler was replaced by
 * skill subscriptions. Mutations now happen by editing a command's
 * frontmatter or a bundle's `skill.yaml`. The daemon owns execution.
 */

import {Box, Text} from 'ink';
import React from 'react';
import {infoMsg} from '@/components/message-factory';
import {TitledBoxWithPreferences} from '@/components/ui/titled-box';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {formatCronHuman, getNextRunTime} from '@/schedule/cron';
import {getLoadedSkills} from '@/skills/skill-registry';
import type {Command} from '@/types/index';
import {generateKey} from '@/utils/key-generator';

interface CronEntry {
	skill: string;
	target: string;
	cron: string;
	human: string;
	nextMatch: string;
	confirm?: boolean;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * `Mon 2027-01-04 09:00 UTC+01:00`, in local time with the offset in force on
 * that date. Seconds only show when a six-field expression sets them.
 */
function formatLocalTime(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, '0');
	const day = [
		date.getFullYear(),
		pad(date.getMonth() + 1),
		pad(date.getDate()),
	].join('-');
	const seconds = date.getSeconds();
	const time = [
		date.getHours(),
		date.getMinutes(),
		...(seconds ? [seconds] : []),
	]
		.map(pad)
		.join(':');
	const offset = -date.getTimezoneOffset();
	const sign = offset < 0 ? '-' : '+';
	const hours = pad(Math.floor(Math.abs(offset) / 60));
	const minutes = pad(Math.abs(offset) % 60);
	return `${WEEKDAYS[date.getDay()]} ${day} ${time} UTC${sign}${hours}:${minutes}`;
}

function describeNextMatch(cron: string): string {
	const next = getNextRunTime(cron);
	return next
		? `Next match: ${formatLocalTime(next)}`
		: 'Next match unavailable';
}

function collectCronSubscriptions(): CronEntry[] {
	const out: CronEntry[] = [];
	for (const skill of getLoadedSkills()) {
		for (const trig of skill.subscribe ?? []) {
			if (trig.kind !== 'schedule.cron') continue;
			out.push({
				skill: skill.name,
				target: trig.target ?? '(self)',
				cron: trig.cron,
				human: formatCronHuman(trig.cron),
				nextMatch: describeNextMatch(trig.cron),
				confirm: trig.confirm,
			});
		}
	}
	return out;
}

function ScheduleView({entries}: {entries: CronEntry[]}) {
	const boxWidth = useTerminalWidth();
	const {colors} = useTheme();

	if (entries.length === 0) {
		return (
			<TitledBoxWithPreferences
				title="Schedules"
				width={boxWidth}
				borderColor={colors.primary}
				paddingX={2}
				paddingY={1}
				flexDirection="column"
			>
				<Text color={colors.secondary}>
					No cron subscriptions declared. Add a `schedule.cron` entry to a
					command's or agent's frontmatter, or a bundle's `skill.yaml`, and run
					`nanocoder daemon start` to make it fire.
				</Text>
			</TitledBoxWithPreferences>
		);
	}

	return (
		<TitledBoxWithPreferences
			title={`Schedules (${entries.length})`}
			width={boxWidth}
			borderColor={colors.primary}
			paddingX={2}
			paddingY={1}
			flexDirection="column"
		>
			<Text color={colors.secondary}>
				Cron subscriptions only fire while the daemon is running (`nanocoder
				daemon start`).
			</Text>
			{entries.map((e, i) => (
				<Box key={`${e.skill}-${i}`} flexDirection="column" marginTop={1}>
					<Text bold>
						{e.cron} → {e.target}
						{e.confirm ? ' [confirm: plan mode]' : ''}
					</Text>
					<Text color={colors.secondary}>
						{e.human} — declared in skill "{e.skill}"
					</Text>
					<Text color={colors.secondary}>{e.nextMatch}</Text>
				</Box>
			))}
		</TitledBoxWithPreferences>
	);
}

export const scheduleCommand: Command = {
	name: 'schedule',
	description:
		'List cron-triggered skills (single-file frontmatter + bundle skill.yaml). Read-only - edit the source file to change.',
	handler: async args => {
		if (args.length > 0) {
			return infoMsg(
				"Usage: /skills schedule\n\nMutations happen by editing a command's frontmatter `subscribe:` block, or a bundle's `skill.yaml`. See docs.",
				'schedule',
			);
		}
		return React.createElement(ScheduleView, {
			key: generateKey('schedule'),
			entries: collectCronSubscriptions(),
		});
	},
};
