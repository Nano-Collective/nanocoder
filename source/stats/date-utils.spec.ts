import {execFileSync} from 'node:child_process';
import * as path from 'node:path';
import test from 'ava';
import {
	addLocalDays,
	eachLocalDate,
	monthLabel,
	toLocalDateKey,
	toMonthKey,
	weekdayLabel,
} from './date-utils.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

/**
 * Run a snippet in a child process with a fixed TZ. Node reads TZ at startup,
 * so a zone that shifts at midnight cannot be exercised in this process.
 */
function runInTimeZone(timeZone: string, source: string): string {
	return execFileSync(
		process.execPath,
		['--import', 'tsx', '--input-type=module', '-e', source],
		{
			cwd: repoRoot,
			encoding: 'utf-8',
			env: {...process.env, TZ: timeZone},
			stdio: 'pipe',
		},
	).trim();
}

test('eachLocalDate lists every day inclusively', t => {
	t.deepEqual(eachLocalDate('2026-01-30', '2026-02-02'), [
		'2026-01-30',
		'2026-01-31',
		'2026-02-01',
		'2026-02-02',
	]);
});

test('eachLocalDate returns one day when start and end match', t => {
	t.deepEqual(eachLocalDate('2026-12-16', '2026-12-16'), ['2026-12-16']);
});

test('eachLocalDate returns nothing when the range is inverted', t => {
	t.deepEqual(eachLocalDate('2026-12-16', '2026-12-15'), []);
});

test('addLocalDays crosses month and year boundaries', t => {
	t.is(addLocalDays('2026-12-31', 1), '2027-01-01');
	t.is(addLocalDays('2026-03-01', -1), '2026-02-28');
	t.is(addLocalDays('2024-02-28', 1), '2024-02-29');
});

test('month and weekday labels follow the date key', t => {
	t.is(toMonthKey('2026-09-06'), '2026-09');
	t.is(monthLabel('2026-09'), 'Sep');
	t.is(weekdayLabel('2026-09-06'), 'Sun');
});

test('toLocalDateKey pads single-digit months and days', t => {
	t.is(toLocalDateKey(new Date(2026, 0, 5)), '2026-01-05');
});

// A DST transition at local midnight used to end the walk early: in
// America/Santiago 2026-09-06 starts at 01:00, so stepping that Date landed on
// 2026-09-07 01:00 and the last day of the range was dropped.
test('eachLocalDate keeps the last day across a midnight DST transition', t => {
	const output = runInTimeZone(
		'America/Santiago',
		"import {eachLocalDate} from './source/stats/date-utils.ts';" +
			"console.log(JSON.stringify(eachLocalDate('2026-09-05', '2026-09-07')));",
	);

	t.deepEqual(JSON.parse(output), ['2026-09-05', '2026-09-06', '2026-09-07']);
});

test('addLocalDays steps one day across a midnight DST transition', t => {
	const output = runInTimeZone(
		'America/Santiago',
		"import {addLocalDays} from './source/stats/date-utils.ts';" +
			"console.log(addLocalDays('2026-09-05', 1));",
	);

	t.is(output, '2026-09-06');
});
