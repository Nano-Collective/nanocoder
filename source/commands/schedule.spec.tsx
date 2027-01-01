import {mock} from 'node:test';
import test from 'ava';
import React from 'react';
import {resetSkillRegistry, setLoadedSkills} from '@/skills/skill-registry';
import {renderWithTheme} from '@/test-utils/render-with-theme';
import type {Skill} from '@/types/skills';
import {scheduleCommand} from './schedule';

void React; // JSX runtime requires React in scope

// ============================================================================
// Command Definition
// ============================================================================

test('scheduleCommand has correct name', t => {
	t.is(scheduleCommand.name, 'schedule');
});

test('scheduleCommand has a description', t => {
	t.truthy(scheduleCommand.description);
	t.is(typeof scheduleCommand.description, 'string');
});

test('scheduleCommand has a handler function', t => {
	t.is(typeof scheduleCommand.handler, 'function');
});

// ============================================================================
// Default invocation — renders the read-only schedules view
// ============================================================================

test.serial('schedule with no args renders the schedules view', async t => {
	const result = await scheduleCommand.handler([]);
	t.truthy(result);
	t.true(React.isValidElement(result));
	if (React.isValidElement(result)) {
		const {lastFrame} = renderWithTheme(result);
		const output = lastFrame();
		t.truthy(output);
		t.regex(output!, /Schedules|No cron subscriptions declared/);
	}
});

// ============================================================================
// Any args → usage message (subcommands like `list` and `add` are gone)
// ============================================================================

test('schedule with any subcommand falls through to usage', async t => {
	const result = await scheduleCommand.handler(['anything']);
	t.truthy(result);
	if (React.isValidElement(result)) {
		const {lastFrame} = renderWithTheme(result);
		const output = lastFrame();
		t.regex(output!, /Usage: \/skills schedule/);
		t.notRegex(output!, /\blist\b/);
		t.notRegex(output!, /\badd\b/);
	}
});

test('schedule list is no longer a recognized subcommand', async t => {
	const result = await scheduleCommand.handler(['list']);
	if (React.isValidElement(result)) {
		const {lastFrame} = renderWithTheme(result);
		const output = lastFrame();
		t.regex(output!, /Usage: \/skills schedule/);
	}
});

test('schedule add is no longer a recognized subcommand', async t => {
	const result = await scheduleCommand.handler(['add', '"0 9 * * *"', 'x.md']);
	if (React.isValidElement(result)) {
		const {lastFrame} = renderWithTheme(result);
		const output = lastFrame();
		t.regex(output!, /Usage: \/skills schedule/);
	}
});

// ============================================================================
// Next match — local time, frozen clock
// ============================================================================

function skillWith(
	name: string,
	crons: Array<{cron: string; confirm?: boolean}>,
): Skill {
	return {
		name,
		description: name,
		subscribe: crons.map(entry => ({
			kind: 'schedule.cron' as const,
			target: `command:${name}`,
			...entry,
		})),
		toolsVisibility: 'global',
		source: {priority: 'project', shape: 'single-file', rootPath: name},
	};
}

/** Run `/skills schedule` with the clock stopped at `now` in `timeZone`. */
async function scheduleAt(
	now: string,
	timeZone: string,
	skills: Skill[],
): Promise<string> {
	const originalTz = process.env.TZ;
	process.env.TZ = timeZone;
	mock.timers.enable({apis: ['Date'], now: new Date(now)});
	setLoadedSkills({skills, loadErrors: [], collisions: []});
	try {
		const result = await scheduleCommand.handler([]);
		const {lastFrame} = renderWithTheme(result as React.ReactElement);
		return lastFrame() ?? '';
	} finally {
		resetSkillRegistry();
		mock.timers.reset();
		if (originalTz === undefined) delete process.env.TZ;
		else process.env.TZ = originalTz;
	}
}

test.serial('schedule rolls a weekday job over the weekend', async t => {
	// Friday 18:00 in Paris, after that day's 09:00 run.
	const output = await scheduleAt('2027-01-01T17:00:00Z', 'Europe/Paris', [
		skillWith('standup', [{cron: '0 9 * * 1-5', confirm: true}]),
	]);

	t.regex(output, /Next match: Mon 2027-01-04 09:00 UTC\+01:00/);
	t.regex(output, /Mon-Fri at 9:00 — declared in skill "standup"/);
	t.regex(output, /\[confirm: plan mode\]/);
	t.regex(output, /only fire while the daemon is running/);
});

test.serial('schedule uses the offset in force at the match, not today', async t => {
	// Paris moves from UTC+01:00 to UTC+02:00 on Sunday 2027-03-28.
	const output = await scheduleAt('2027-03-26T17:00:00Z', 'Europe/Paris', [
		skillWith('standup', [{cron: '0 9 * * 1-5'}]),
	]);

	t.regex(output, /Next match: Mon 2027-03-29 09:00 UTC\+02:00/);
});

test.serial('schedule shows negative and half-hour offsets', async t => {
	const skills = [skillWith('nightly', [{cron: '0 9 * * *'}])];

	t.regex(
		await scheduleAt('2027-01-01T17:00:00Z', 'America/New_York', skills),
		/Next match: Sat 2027-01-02 09:00 UTC-05:00/,
	);
	t.regex(
		await scheduleAt('2027-01-01T17:00:00Z', 'Asia/Kolkata', skills),
		/Next match: Sat 2027-01-02 09:00 UTC\+05:30/,
	);
});

test.serial('schedule shows the seconds a six-field expression sets', async t => {
	const output = await scheduleAt('2027-01-01T17:00:00Z', 'UTC', [
		skillWith('ticker', [{cron: '30 15 9 * * *'}, {cron: '0 45 9 * * *'}]),
	]);

	t.regex(output, /Next match: Sat 2027-01-02 09:15:30 UTC\+00:00/);
	t.regex(output, /Next match: Sat 2027-01-02 09:45 UTC\+00:00/);
});

test.serial('schedule marks only the entry without a next match as unavailable', async t => {
	// 30 February never comes.
	const output = await scheduleAt('2027-01-01T17:00:00Z', 'UTC', [
		skillWith('never', [{cron: '0 0 30 2 *'}]),
		skillWith('nightly', [{cron: '0 9 * * *'}]),
	]);

	t.is(output.match(/Next match unavailable/g)?.length, 1);
	t.is(output.match(/Next match: Sat 2027-01-02 09:00 UTC\+00:00/g)?.length, 1);
});

test.serial('opening the schedule view starts no timers', async t => {
	setLoadedSkills({
		skills: [skillWith('nightly', [{cron: '0 9 * * *'}])],
		loadErrors: [],
		collisions: [],
	});
	const setTimeoutSpy = mock.method(globalThis, 'setTimeout');
	try {
		const result = await scheduleCommand.handler([]);
		t.true(React.isValidElement(result));
		// A running croner job schedules its next tick with setTimeout.
		t.is(setTimeoutSpy.mock.callCount(), 0);
	} finally {
		setTimeoutSpy.mock.restore();
		resetSkillRegistry();
	}
});
