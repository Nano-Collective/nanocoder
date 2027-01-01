/**
 * Local-timezone date helpers for the lifetime stats ledger.
 */

/** Format a Date as local YYYY-MM-DD. */
export function toLocalDateKey(date: Date = new Date()): string {
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, '0');
	const d = String(date.getDate()).padStart(2, '0');
	return `${y}-${m}-${d}`;
}

/** Parse YYYY-MM-DD as local midnight. */
function parseLocalDateKey(key: string): Date {
	const [ys, ms, ds] = key.split('-');
	const y = Number(ys);
	const m = Number(ms);
	const d = Number(ds);
	return new Date(y, m - 1, d);
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Days are stepped in UTC, never in local time.
 *
 * Stepping a local-midnight Date by `setDate` skips or repeats a day wherever a
 * DST transition lands at midnight, which is the rule in Chile, Cuba and parts
 * of Brazil: in `America/Santiago` the local 2026-09-06 starts at 01:00, so the
 * next step lands on 2026-09-07 01:00 and a range ending at local midnight
 * silently loses its last day. UTC has no transitions, so the calendar walk is
 * exact and the keys stay local dates.
 */
function parseUtcDateKey(key: string): number {
	const [ys, ms, ds] = key.split('-');
	return Date.UTC(Number(ys), Number(ms) - 1, Number(ds));
}

function formatUtcDateKey(ms: number): string {
	const d = new Date(ms);
	const y = d.getUTCFullYear();
	const m = String(d.getUTCMonth() + 1).padStart(2, '0');
	const day = String(d.getUTCDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

/** Inclusive list of local date keys from start..end (YYYY-MM-DD). */
export function eachLocalDate(startKey: string, endKey: string): string[] {
	const out: string[] = [];
	let cur = parseUtcDateKey(startKey);
	const end = parseUtcDateKey(endKey);
	while (cur <= end) {
		out.push(formatUtcDateKey(cur));
		cur += MS_PER_DAY;
	}
	return out;
}

/** Subtract days from a local date key. */
export function addLocalDays(dateKey: string, deltaDays: number): string {
	return formatUtcDateKey(parseUtcDateKey(dateKey) + deltaDays * MS_PER_DAY);
}

/** Month key YYYY-MM from a date key. */
export function toMonthKey(dateKey: string): string {
	return dateKey.slice(0, 7);
}

/** Short weekday label for a local date key (Mon, Tue, …). */
export function weekdayLabel(dateKey: string): string {
	const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
	return labels[parseLocalDateKey(dateKey).getDay()] ?? dateKey;
}

/** Short month label from YYYY-MM (Jan, Feb, …). */
export function monthLabel(monthKey: string): string {
	const labels = [
		'Jan',
		'Feb',
		'Mar',
		'Apr',
		'May',
		'Jun',
		'Jul',
		'Aug',
		'Sep',
		'Oct',
		'Nov',
		'Dec',
	];
	const month = Number(monthKey.slice(5, 7));
	return labels[month - 1] ?? monthKey;
}
