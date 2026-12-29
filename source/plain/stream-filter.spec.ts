import test from 'ava';
import {createPlainStreamFilter} from './stream-filter.js';

const run = (
	tokens: string[],
	toolNames: string[] = [],
	textToolCalls = true,
) => {
	const filter = createPlainStreamFilter(toolNames);
	return (
		tokens.map(token => filter.push(token)).join('') +
		filter.flush({textToolCalls})
	);
};

test('passes plain text through as it streams', t => {
	const filter = createPlainStreamFilter([]);
	t.is(filter.push('Hello '), 'Hello ');
	t.is(filter.push('world'), 'world');
	t.is(filter.flush({textToolCalls: true}), '');
});

test('hides a think block, even when its tags are split across tokens', t => {
	t.is(
		run(['<thi', 'nk>secret ', 'reasoning</th', 'ink>', 'The answer.']),
		'The answer.',
	);
});

test('hides an unclosed think block to the end of the reply', t => {
	t.is(run(['Before ', '<think>never closed']), 'Before ');
});

test('hides a text-form tool call for a known tool but keeps the text around it', t => {
	t.is(
		run(
			['Reading it now.\n<read_', 'file>\n<path>README.md</path>\n</read_file>', '\nDone'],
			['read_file'],
		),
		'Reading it now.\n\nDone',
	);
});

test('hides function-tag and tool_call forms', t => {
	t.is(run(['A<function=read_file><parameter=path>x</parameter></function>B']), 'AB');
	t.is(run(['A<tool_call>{"name":"x"}</tool_call>B']), 'AB');
});

test('keeps unrelated angle brackets and tags', t => {
	t.is(run(['a < b and ', '<div>', 'x</div>']), 'a < b and <div>x</div>');
});

test('prints a held-back trailing fragment once the reply ends', t => {
	const filter = createPlainStreamFilter([]);
	t.is(filter.push('x <'), 'x ');
	t.is(filter.flush({textToolCalls: true}), '<');
});

test('prints call markup in full when the reply is not parsed for calls', t => {
	const reply =
		'The page said `<execute_bash><command>x</command></execute_bash>`.\nI refuse. Also <function=a>{}</function>.';
	t.is(run([...reply], ['execute_bash'], false), reply);
});

test('a mention of the think tag does not swallow the reply', t => {
	for (const reply of [
		'Wrap it in a <think> tag.\n\nThat is all.',
		'Wrap it in a `<think>` tag, closed by `</think>`.\n\nThat is all.',
		'Like:\n```\n<think>\nx\n</think>\n```\nThat is all.',
	]) {
		t.is(run([...reply]), reply);
		t.is(run(['<think>\nplan', '</think>', ...reply]), reply);
	}
});
