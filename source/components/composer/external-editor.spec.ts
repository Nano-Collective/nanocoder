import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import test from 'ava';
import {type InputState, PlaceholderType} from '@/types/hooks';
import {EditorExitError} from '@/utils/editor';
import {
	editTextInEditor,
	promptTextForEditor,
	stateAfterEdit,
} from './external-editor';

console.log('\nexternal-editor.spec.ts');

const draft: InputState = {
	displayValue: 'fix [Paste #1: 2 lines] in [@src/app.ts]',
	placeholderContent: {
		paste1: {
			type: PlaceholderType.PASTE,
			displayText: '[Paste #1: 2 lines]',
			content: 'line one\nline two',
			originalSize: 17,
		},
		file1: {
			type: PlaceholderType.FILE,
			displayText: '[@src/app.ts]',
			filePath: 'src/app.ts',
			content: 'export const app = 1;',
		},
	},
};

/** An editor stand-in that saves `saved` over the file it was given. */
function saves(saved: string) {
	const seen: {path?: string; text?: string} = {};
	const launch = (filePath: string) => {
		seen.path = filePath;
		seen.text = readFileSync(filePath, 'utf-8');
		writeFileSync(filePath, saved);
	};
	return {launch, seen};
}

test('promptTextForEditor expands pastes and keeps file mentions', t => {
	t.is(
		promptTextForEditor(draft),
		'fix line one\nline two in [@src/app.ts]',
	);
});

test('stateAfterEdit keeps file mentions and drops paste entries', t => {
	const next = stateAfterEdit(draft, 'refactor [@src/app.ts]');
	t.is(next.displayValue, 'refactor [@src/app.ts]');
	t.deepEqual(Object.keys(next.placeholderContent), ['file1']);
});

test('editTextInEditor returns the saved text without one trailing newline', t => {
	const {launch, seen} = saves('a longer prompt\r\nover two lines\n\n');
	t.is(editTextInEditor('short prompt', launch), 'a longer prompt\nover two lines\n');
	t.is(seen.text, 'short prompt');
	t.false(existsSync(dirname(seen.path ?? '')), 'temp dir is removed');
});

test('editTextInEditor keeps the draft when the file is unchanged or empty', t => {
	t.is(editTextInEditor('same', saves('same\n').launch), null);
	t.is(editTextInEditor('draft', saves(' \n\n').launch), null);
	t.is(editTextInEditor('draft', () => {}), null, 'quit without saving');
});

test('editTextInEditor rethrows an editor failure and still cleans up', t => {
	let path = '';
	const error = t.throws(
		() =>
			editTextInEditor('draft', filePath => {
				path = filePath;
				throw new EditorExitError('Editor exited with status 1');
			}),
		{instanceOf: EditorExitError},
	);
	t.is(error?.message, 'Editor exited with status 1');
	t.false(existsSync(dirname(path)));
});
