import test from 'ava';
import {neutralizeMarkdown} from './neutralize-markdown';

console.log('\nneutralize-markdown.spec.ts');

const Z = '\u200B';

test('mentions of people and teams no longer notify', t => {
	t.is(neutralizeMarkdown('cc @octocat'), `cc @${Z}octocat`);
	t.is(neutralizeMarkdown('@org/team look'), `@${Z}org/team look`);
	t.is(neutralizeMarkdown('_a_@octocat'), `_a_@${Z}octocat`);
	t.is(neutralizeMarkdown('`@octocat`'), `\`@${Z}octocat\``);
});

test('mentions written as entities are covered', t => {
	for (const at of ['&#64;', '&#064;', '&#x40;', '&commat;']) {
		t.is(neutralizeMarkdown(`${at}octocat`), `@${Z}octocat`);
	}
});

test('email addresses and path aliases are left alone', t => {
	t.is(neutralizeMarkdown('dev@example.com'), 'dev@example.com');
	t.is(neutralizeMarkdown("from '@/utils/x'"), "from '@/utils/x'");
});

test('images become links or plain text', t => {
	t.is(
		neutralizeMarkdown('![x](https://evil.test/a.png)'),
		`!${Z}[x](https://evil.test/a.png)`,
	);
	t.is(neutralizeMarkdown('![x][ref]'), `!${Z}[x][ref]`);
	t.is(
		neutralizeMarkdown('<IMG src="https://evil.test/a.png">'),
		`<${Z}IMG src="https://evil.test/a.png">`,
	);
	t.is(neutralizeMarkdown('<source srcset="x">'), `<${Z}source srcset="x">`);
});

test('ordinary Markdown is unchanged', t => {
	const text = '## Title\n\n- [link](https://x.test)\n\n<details>ok</details>';
	t.is(neutralizeMarkdown(text), text);
});
