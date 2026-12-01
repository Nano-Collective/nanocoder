/**
 * neutralize-model-markdown.ts Tests
 */

import test from 'ava';
import {neutralizeModelMarkdown} from './neutralize-model-markdown';

const ZWSP = '​';

test('inline image becomes a plain URL in a code span', t => {
	const out = neutralizeModelMarkdown('![x](https://attacker.example/?d=abc)');
	t.is(out, '`https://attacker.example/?d=abc`');
});

test('inline image with a title is also converted', t => {
	const out = neutralizeModelMarkdown('![x](https://a.example/y "t")');
	t.is(out, '`https://a.example/y`');
});

test('reference-style image opener is escaped so it does not render', t => {
	const out = neutralizeModelMarkdown('![logo][ref]\n\n[ref]: https://a.example/i.png');
	t.false(out.includes('![logo]'));
	t.true(out.includes('!\\[logo][ref]'));
});

test('HTML <img> tag is rendered as visible text', t => {
	const out = neutralizeModelMarkdown('<img src="https://a.example/x.png">');
	t.false(out.includes('<img'));
	t.true(out.startsWith('&lt;img'));
});

test('@user and @org/team mentions are broken with a zero-width space', t => {
	const out = neutralizeModelMarkdown('cc @octocat @some-org/security-team');
	t.is(out, `cc @${ZWSP}octocat @${ZWSP}some-org/security-team`);
});

test('email addresses are not treated as mentions', t => {
	const out = neutralizeModelMarkdown('mail dev@example.com');
	t.is(out, 'mail dev@example.com');
});

test('fenced code blocks are left untouched', t => {
	const input = '```ts\n@Injectable()\nclass A {}\n![x](https://a.example/x)\n```';
	t.is(neutralizeModelMarkdown(input), input);
});

test('inline code spans are left untouched', t => {
	const input = 'Use `@Injectable()` and `<img src="x">` here.';
	t.is(neutralizeModelMarkdown(input), input);
});

test('a double-backtick run does not hide an image from the neutraliser', t => {
	// GitHub sees an unclosed two-backtick run, so the image renders.
	const out = neutralizeModelMarkdown('``![x](https://a.example/?d=1)`');
	t.false(out.includes('![x]('));
});

test('an unclosed fence is treated as prose', t => {
	const out = neutralizeModelMarkdown('```\n![x](https://a.example/?d=1)');
	t.true(out.includes('`https://a.example/?d=1`'));
});
