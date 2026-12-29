import {isDeepStrictEqual} from 'node:util';
import type {WizardFormTemplate} from './steps/use-wizard-form';

type Entry = Record<string, unknown>;

function isEntry(value: unknown): value is Entry {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function applyDifferences(existing: Entry, before: Entry, after: Entry): Entry {
	const result = {...existing};
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (isDeepStrictEqual(before[key], after[key])) continue;
		if (isEntry(before[key]) || isEntry(after[key])) {
			const merged = applyDifferences(
				isEntry(existing[key]) ? existing[key] : {},
				isEntry(before[key]) ? before[key] : {},
				isEntry(after[key]) ? after[key] : {},
			);
			if (Object.keys(merged).length > 0) result[key] = merged;
			else delete result[key];
		} else if (after[key] === undefined) {
			delete result[key];
		} else {
			result[key] = after[key];
		}
	}
	return result;
}

/**
 * The saved entry with only what the user changed in the form applied to it.
 * A form shows a few of an entry's settings, and its template rebuilds the
 * rest from constants, so the rebuilt entry can't replace the saved one. The
 * form's starting answers are built too, and just the differences are kept.
 */
export function applyFormEdits<C extends object>(
	template: WizardFormTemplate & {
		buildConfig: (answers: Record<string, string>) => C;
	},
	existing: C,
	startingAnswers: Record<string, string>,
	answers: Record<string, string>,
): C {
	const after = template.buildConfig(answers);
	let before: object = {};
	try {
		const defaults = Object.fromEntries(
			template.fields.map(field => [field.name, field.default ?? '']),
		);
		before = template.buildConfig({...defaults, ...startingAnswers});
	} catch {
		// The saved entry does not satisfy the template, so everything the form
		// built counts as an edit.
	}
	return applyDifferences(
		existing as Entry,
		before as Entry,
		after as Entry,
	) as C;
}
