import test from 'ava';
import {splitFences} from './fences';

test('splitFences does not read a fence of the other character inside a block', t => {
	t.deepEqual(splitFences('~~~md\n```\ninner\n```\n~~~\nafter'), [
		{kind: 'code', text: '```\ninner\n```', lang: 'md'},
		{kind: 'text', text: 'after', lang: ''},
	]);
});

test('splitFences runs an unclosed fence to the end', t => {
	t.deepEqual(splitFences('Run:\n```sh\n# install\nnpm i'), [
		{kind: 'text', text: 'Run:', lang: ''},
		{kind: 'code', text: '# install\nnpm i', lang: 'sh'},
	]);
});

test('splitFences keeps blocks in step after a fence with an info string', t => {
	t.deepEqual(
		splitFences(
			'```ts title="a.ts"\nFIRST\n```\nprose\n```\nSECOND\n```',
		).map(segment => [segment.kind, segment.text]),
		[
			['code', 'FIRST'],
			['text', 'prose'],
			['code', 'SECOND'],
		],
	);
});

test('splitFences dedents an indented fence and drops CRLF line endings', t => {
	t.deepEqual(splitFences('- item\r\n    ```js:a.js\r\n    x\r\n      y\r\n    ```'), [
		{kind: 'text', text: '- item\r', lang: ''},
		{kind: 'code', text: 'x\n  y', lang: 'js'},
	]);
});

test('splitFences leaves blockquoted fences as text', t => {
	const text = '> ```\n> x\n> ```';
	t.deepEqual(splitFences(text), [{kind: 'text', text, lang: ''}]);
});
