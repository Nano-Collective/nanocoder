/**
 * Model replies, thoughts and user prompts are untrusted text rendered through
 * marked into innerHTML. These run the real marked and highlight.js bundles in
 * the panel so the markup asserted is the markup the webview would parse.
 */
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import test from 'ava';
import {createPanel, type StubElement} from './chat-panel-harness';

const fence = '```';

const HOSTILE = [
	'<img src="https://example.com/t.png" onerror="alert(1)">',
	'<div style="position:fixed;inset:0">cover</div>',
	'<script>alert(2)</script>',
	'<iframe src="https://example.com"></iframe>',
	'<style>body{display:none}</style>',
	'inline <img src=https://example.com/p.png> and <a href="https://example.com" onclick="x()">x</a>',
].join('\n\n');

/** Any of these as a real tag means raw HTML reached the DOM. */
const LIVE_TAG = /<(img|div|script|iframe|style|form|svg|object|embed)\b/i;

const markdownBodies = (panel: ReturnType<typeof createPanel>, role: string) =>
	panel.container.children
		.filter((child: StubElement) => child.dataset.role === role)
		.flatMap((child: StubElement) => child.querySelectorAll('.markdown-body'));

const agentHtml = (panel: ReturnType<typeof createPanel>) =>
	markdownBodies(panel, 'agent')
		.map((el: StubElement) => el.innerHTML)
		.join('');

const assertInert = (t: {false: Function; true: Function}, html: string) => {
	t.false(LIVE_TAG.test(html), `raw HTML rendered live: ${html}`);
	t.false(/<a [^>]*onclick/i.test(html), 'event handler attribute survived');
	t.true(html.includes('&lt;img'), 'the raw tag is still shown as text');
};

test('raw HTML in an assistant reply is shown as text, not rendered', t => {
	const panel = createPanel({realMarkdown: true});
	panel.text(HOSTILE);

	assertInert(t, agentHtml(panel));
});

test('raw HTML streamed in a later chunk is shown as text too', t => {
	const panel = createPanel({realMarkdown: true});
	panel.text('Here you go:\n\n');
	panel.text(HOSTILE);
	panel.runTimers();

	assertInert(t, agentHtml(panel));
});

test('raw HTML in a user message is shown as text, not rendered', t => {
	const panel = createPanel({realMarkdown: true});
	panel.userMessage(HOSTILE);

	const html = markdownBodies(panel, 'user')
		.map((el: StubElement) => el.innerHTML)
		.join('');
	t.not(html, '');
	assertInert(t, html);
});

test('raw HTML in a thought is shown as text, not rendered', t => {
	const panel = createPanel({realMarkdown: true});
	panel.thought(HOSTILE);
	panel.runTimers();

	assertInert(t, panel.thoughts()[0].children[1].innerHTML);
});

test('text after an inline pre or script tag cannot smuggle markup through', t => {
	// marked emits text after these tags verbatim, so a tag its own HTML
	// tokenizer does not recognise would otherwise reach the DOM as-is.
	const panel = createPanel({realMarkdown: true});
	panel.text('a <pre> <img/src=x onerror=alert(1)> b <script> <svg/onload=alert(2)>');

	const html = agentHtml(panel);
	t.false(LIVE_TAG.test(html), html);
	t.true(html.includes('&lt;img/src=x'));
});

test('a markdown image is not loaded; it becomes a link to the image', t => {
	const panel = createPanel({realMarkdown: true});
	panel.text(
		'![pixel](https://example.com/t.png "tracker") ![](https://example.com/u.png) [![badge](https://example.com/b.svg)](https://example.com/ci)',
	);

	const html = agentHtml(panel);
	t.false(/<img\b/i.test(html), html);
	t.true(
		html.includes('<a href="https://example.com/t.png" title="tracker">pixel</a>'),
		html,
	);
	t.true(
		html.includes('<a href="https://example.com/u.png">https://example.com/u.png</a>'),
		html,
	);
	t.true(
		html.includes('<a href="https://example.com/ci">badge</a>'),
		'an image inside a link becomes that link\'s text, not a nested link',
	);
});

test('links keep working, but scripting schemes are not linked', t => {
	const panel = createPanel({realMarkdown: true});
	panel.text(
		'[docs](https://example.com/docs?a=1&b=2) <https://example.com/auto> [mail](mailto:a@example.com) [rel](./README.md) [bad](javascript:alert(1)) [tab](java&#9;script:alert(1)) [data](data:text/html,x) [ent](javascript&#58;alert(3)) [ws](<java\tscript:alert(4)>)',
	);

	const html = agentHtml(panel);
	t.true(
		html.includes('<a href="https://example.com/docs?a=1&amp;b=2">docs</a>'),
		html,
	);
	t.true(html.includes('<a href="https://example.com/auto">https://example.com/auto</a>'));
	t.true(html.includes('<a href="mailto:a@example.com">mail</a>'));
	t.true(html.includes('<a href="./README.md">rel</a>'));
	t.false(/href="[^"]*script:/i.test(html), html);
	t.false(html.includes('href="data:'), html);
	t.false(html.includes('&#58;'), 'an entity in an href must not decode to a scheme');
	t.true(html.includes('href="javascript&amp;#58;alert(3)"'), html);
	for (const label of ['bad', 'tab', 'data', 'ws']) {
		t.true(html.includes(label), `the "${label}" link text is kept`);
	}
});

test('ordinary markdown still renders, with highlighted code', t => {
	const panel = createPanel({realMarkdown: true});
	panel.text(
		`**bold** and \`inline <b>\`\n\n${fence}ts\nconst a = 1 < 2;\n${fence}\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |`,
	);

	const html = agentHtml(panel);
	t.true(html.includes('<strong>bold</strong>'));
	t.true(html.includes('<code>inline &lt;b&gt;</code>'));
	t.true(html.includes('<pre><code class="language-ts">'));
	t.true(html.includes('<span class="hljs-keyword">const</span>'));
	t.true(html.includes('&lt;'));
	t.true(html.includes('<li>one</li>'));
	t.true(html.includes('<table>'));
});

test('the webview CSP does not let remote images load', t => {
	const html = readFileSync(
		fileURLToPath(new URL('../media/chat-panel.html', import.meta.url)),
		'utf8',
	);
	const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/);
	t.truthy(csp, 'the CSP meta tag is still there');
	const imgSrc = csp![1]
		.split(';')
		.map(directive => directive.trim())
		.find(directive => directive.startsWith('img-src '));
	t.truthy(imgSrc, 'img-src is set explicitly');
	const sources = imgSrc!.split(/\s+/).slice(1);

	t.false(sources.includes('https:'), imgSrc);
	t.false(sources.includes('http:'), imgSrc);
	t.false(sources.includes('*'), imgSrc);
	t.true(sources.includes('data:'), 'pasted images are data: URLs');
	t.true(sources.includes('{{cspSource}}'), 'extension resources still load');
});
