import test from 'ava';
import {formatCronHuman, getNextRunTime, validateCron} from './cron';

// ============================================================================
// validateCron Tests
// ============================================================================

test('validateCron returns null for valid cron expressions', t => {
	t.is(validateCron('* * * * *'), null);
	t.is(validateCron('0 9 * * MON'), null);
	t.is(validateCron('30 14 1 * *'), null);
	t.is(validateCron('0 0 * * *'), null);
	t.is(validateCron('*/5 * * * *'), null);
});

test('validateCron returns error string for invalid expressions', t => {
	const result = validateCron('not a cron');
	t.is(typeof result, 'string');
	t.truthy(result);
});

test('validateCron returns error for empty string', t => {
	const result = validateCron('');
	t.is(typeof result, 'string');
	t.truthy(result);
});

test('validateCron returns error for too few fields', t => {
	const result = validateCron('* *');
	t.is(typeof result, 'string');
});

test('validateCron rejects expressions that can never fire', t => {
	// February 30 and April 31 parse as cron syntax but have no date
	// they can ever match.
	t.is(validateCron('0 9 30 2 *'), 'expression never fires');
	t.is(validateCron('0 9 31 4 *'), 'expression never fires');
	// A valid February day still works (leap years included).
	t.is(validateCron('0 9 29 2 *'), null);
	t.is(validateCron('0 9 * * *'), null);
});

test('validateCron accepts day-of-week names', t => {
	t.is(validateCron('0 9 * * MON'), null);
	t.is(validateCron('0 9 * * MON-FRI'), null);
	t.is(validateCron('0 9 * * MON,WED,FRI'), null);
});

// ============================================================================
// getNextRunTime Tests
// ============================================================================

test('getNextRunTime returns a Date for valid expressions', t => {
	const result = getNextRunTime('* * * * *');
	t.true(result instanceof Date);
});

test('getNextRunTime returns a future date', t => {
	const result = getNextRunTime('* * * * *');
	t.truthy(result);
	t.true(result!.getTime() > Date.now() - 60_000); // Within a minute tolerance
});

test('getNextRunTime returns null for invalid expressions', t => {
	const result = getNextRunTime('invalid');
	t.is(result, null);
});

// ============================================================================
// formatCronHuman Tests
// ============================================================================

test('formatCronHuman formats step minutes as every N minutes', t => {
	t.is(formatCronHuman('*/15 * * * *'), 'every 15 minutes');
	t.is(formatCronHuman('*/30 * * * *'), 'every 30 minutes');
	t.is(formatCronHuman('*/2 * * * *'), 'every 2 minutes');
	t.is(formatCronHuman('*/1 * * * *'), 'every minute');
});

test('formatCronHuman formats step hours as every N hours', t => {
	t.is(formatCronHuman('0 */2 * * *'), 'every 2 hours at minute 0');
	t.is(formatCronHuman('30 */3 * * *'), 'every 3 hours at minute 30');
});

test('formatCronHuman reads a 6-field expression with a zero seconds field', t => {
	t.is(formatCronHuman('0 0 9 * * *'), 'daily at 9:00');
	t.is(formatCronHuman('0 */5 * * * *'), 'every 5 minutes');
});

test('formatCronHuman returns the raw expression when the seconds field is not zero', t => {
	t.is(formatCronHuman('30 0 9 * * *'), '30 0 9 * * *');
	t.is(formatCronHuman('*/10 * * * * *'), '*/10 * * * * *');
	t.is(formatCronHuman('* * * * * *'), '* * * * * *');
});

test('formatCronHuman returns the raw expression for a wildcard minute with a step hour', t => {
	t.is(formatCronHuman('* */2 * * *'), '* */2 * * *');
});

test('formatCronHuman returns raw expression for 7-field expressions with a year', t => {
	// A trailing year field is not described: return the input unchanged
	t.is(formatCronHuman('0 0 9 * * * 2025'), '0 0 9 * * * 2025');
});

test('formatCronHuman formats every minute', t => {
	t.is(formatCronHuman('* * * * *'), 'every minute');
});

test('formatCronHuman formats hourly pattern', t => {
	t.is(formatCronHuman('30 * * * *'), 'every hour at minute 30');
	t.is(formatCronHuman('0 * * * *'), 'every hour at minute 0');
});

test('formatCronHuman formats daily pattern', t => {
	t.is(formatCronHuman('0 9 * * *'), 'daily at 9:00');
	t.is(formatCronHuman('30 14 * * *'), 'daily at 14:30');
	t.is(formatCronHuman('5 0 * * *'), 'daily at 0:05');
});

test('formatCronHuman lists each time for comma-separated minutes or hours', t => {
	t.is(formatCronHuman('0,30 9 * * *'), 'daily at 9:00, 9:30');
	t.is(formatCronHuman('0 9,17 * * *'), 'daily at 9:00, 17:00');
	t.is(formatCronHuman('0 9,17 * * 1-5'), 'Mon-Fri at 9:00, 17:00');
	t.is(formatCronHuman('15,45 6 1 * *'), 'monthly on day 1 at 6:15, 6:45');
});

test('formatCronHuman returns the raw expression for minute or hour ranges it cannot read as a time', t => {
	// "daily at 9-17:00" would be wrong: this fires at the top of every hour 9 to 17.
	t.is(formatCronHuman('0 9-17 * * *'), '0 9-17 * * *');
	t.is(formatCronHuman('0-5 9 * * *'), '0-5 9 * * *');
	t.is(formatCronHuman('0 9 * * MON'), 'Mon at 9:00');
	// Too many combinations to list.
	t.is(formatCronHuman('0,15,30,45 9,17 * * *'), '0,15,30,45 9,17 * * *');
});

test('formatCronHuman formats weekly pattern with day names', t => {
	t.is(formatCronHuman('0 9 * * MON'), 'Mon at 9:00');
	t.is(formatCronHuman('0 9 * * 1'), 'Mon at 9:00');
});

test('formatCronHuman formats day-of-week ranges', t => {
	const result = formatCronHuman('0 9 * * 1-5');
	t.is(result, 'Mon-Fri at 9:00');
});

test('formatCronHuman formats day-of-week lists', t => {
	const result = formatCronHuman('0 9 * * 1,3,5');
	t.is(result, 'Mon, Wed, Fri at 9:00');
});

test('formatCronHuman formats day-of-week lists that contain a range', t => {
	t.is(formatCronHuman('0 9 * * 1-3,5'), 'Mon-Wed, Fri at 9:00');
	t.is(formatCronHuman('0 9 * * 1,3-5'), 'Mon, Wed-Fri at 9:00');
	t.is(formatCronHuman('0 9 * * MON-WED,FRI'), 'Mon-Wed, Fri at 9:00');
});

test('formatCronHuman formats monthly pattern', t => {
	t.is(formatCronHuman('0 9 1 * *'), 'monthly on day 1 at 9:00');
	t.is(formatCronHuman('30 18 15 * *'), 'monthly on day 15 at 18:30');
});

test('formatCronHuman returns raw expression for #, L, ? and W fields', t => {
	t.is(validateCron('0 9 * * 1#2'), null);
	t.is(validateCron('0 9 L * *'), null);
	t.is(validateCron('0 9 * * ?'), null);
	t.is(formatCronHuman('0 9 * * 1#2'), '0 9 * * 1#2');
	t.is(formatCronHuman('0 9 L * *'), '0 9 L * *');
	t.is(formatCronHuman('0 9 * * ?'), '0 9 * * ?');
	t.is(formatCronHuman('0 9 15W * *'), '0 9 15W * *');
	t.is(formatCronHuman('0 9 * * 5L'), '0 9 * * 5L');
	// Ensure WED (contains 'W') is still formatted as a weekday name
	t.is(formatCronHuman('0 9 * * WED'), 'Wed at 9:00');
});

test('formatCronHuman returns raw expression for step day-of-month, weekday and offset minute steps', t => {
	t.is(formatCronHuman('0 9 */2 * *'), '0 9 */2 * *');
	t.is(formatCronHuman('0 9 * * */2'), '0 9 * * */2');
	t.is(formatCronHuman('0 9 * * 1/2'), '0 9 * * 1/2');
	t.is(formatCronHuman('5/10 */2 * * *'), '5/10 */2 * * *');
	// A plain minute with a stepped hour is still described.
	t.is(formatCronHuman('5 */2 * * *'), 'every 2 hours at minute 5');
});

test('formatCronHuman returns raw expression for unrecognized patterns', t => {
	// Full specification with month and day-of-week
	t.is(formatCronHuman('0 9 1 6 MON'), '0 9 1 6 MON');
});

test('formatCronHuman returns raw expression for short inputs', t => {
	t.is(formatCronHuman('* *'), '* *');
	t.is(formatCronHuman('foo'), 'foo');
});
