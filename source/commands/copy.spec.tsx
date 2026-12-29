import test from 'ava';
import React from 'react';
import clipboard from 'clipboardy';
import {BASH_OUTPUT_PREFIX} from '@/constants';
import {renderWithTheme} from '@/test-utils/render-with-theme';
import type {Message} from '@/types/core';
import {appendTurnContext} from '@/utils/turn-context';
import {copyCommand} from './copy';

// In a CI/Linux sandbox clipboardy.write may not have a backing binary
// installed (it shells out to xclip/xsel/pbcopy/clip.exe). For tests we
// stub the write method directly on the default export object — this is
// the same monkey-patching approach export.spec.tsx uses for fs.writeFile.
const originalWrite = clipboard.write;
let lastWritten: string | null = null;
let writeImpl: (text: string) => Promise<void> = async text => {
	lastWritten = text;
};

test.beforeEach(() => {
	lastWritten = null;
	writeImpl = async text => {
		lastWritten = text;
	};
	(clipboard as {write: (text: string) => Promise<void>}).write = text =>
		writeImpl(text);
});

test.afterEach(() => {
	(clipboard as {write: (text: string) => Promise<void>}).write = originalWrite;
});

const testMetadata = {
	provider: 'test-provider',
	model: 'test-model',
	tokens: 0,
	getMessageTokens: (m: Message) => m.content.length,
};

const baseMessages: Message[] = [
	{role: 'user', content: 'Tell me a joke'},
	{role: 'assistant', content: 'Why did the chicken cross the road?'},
	{role: 'user', content: 'I don\'t know, why?'},
	{role: 'assistant', content: 'To get to the other side.'},
];

test('copyCommand has correct name and description', t => {
	t.is(copyCommand.name, 'copy');
	t.is(
		copyCommand.description,
		'Copy the last assistant response to the clipboard (/copy [code] for the last code block)',
	);
});

test('copyCommand writes the last assistant content to the clipboard', async t => {
	await copyCommand.handler([], baseMessages, testMetadata);

	t.is(lastWritten, 'To get to the other side.');
});

test('copyCommand returns a React success message on success', async t => {
	const result = await copyCommand.handler(
		[],
		baseMessages,
		testMetadata,
	);
	t.truthy(React.isValidElement(result));

	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Copied last response to clipboard'));
	// The success message should NOT include the copied content itself
	// (the user just ran /copy — they already know what they copied).
	t.false(output.includes('To get to the other side'));
});

test('copyCommand warns when no assistant response exists', async t => {
	const messages: Message[] = [
		{role: 'user', content: 'Hello?'},
		{role: 'system', content: 'You are a helpful assistant'},
	];

	const result = await copyCommand.handler([], messages, testMetadata);
	t.truthy(React.isValidElement(result));

	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('No assistant response to copy yet'));
	t.is(lastWritten, null);
});

test('copyCommand warns when last assistant message has empty content', async t => {
	const messages: Message[] = [
		{role: 'user', content: 'Hello?'},
		{role: 'assistant', content: ''},
	];

	const result = await copyCommand.handler([], messages, testMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('No assistant response to copy yet'));
	t.is(lastWritten, null);
});

test('copyCommand returns an error message when clipboard write fails', async t => {
	writeImpl = async () => {
		throw new Error('no clipboard tool available');
	};

	const result = await copyCommand.handler([], baseMessages, testMetadata);
	t.truthy(React.isValidElement(result));

	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Failed to copy to clipboard'));
	t.true(output.includes('no clipboard tool available'));
});

test('copyCommand ignores trailing non-assistant messages', async t => {
	// Even if there are tool/system messages after the assistant, the
	// last assistant content should still be the one copied.
	const messages: Message[] = [
		...baseMessages,
		{role: 'tool', name: 'echo', content: 'noise'},
		{role: 'system', content: 'system note'},
	];

	await copyCommand.handler([], messages, testMetadata);
	t.is(lastWritten, 'To get to the other side.');
});

test('copyCommand code copies the code block body only', async t => {
	const messages: Message[] = [
		{
			role: 'assistant',
			content: 'Here is a helper:\n```js\nconst x = 1;\n```\nHope that helps!',
		},
	];

	const result = await copyCommand.handler(['code'], messages, testMetadata);
	t.is(lastWritten, 'const x = 1;');

	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';
	t.true(output.includes('Copied code block to clipboard'));
	t.true(output.includes('1 line'));
	t.false(output.includes('const x = 1;'));
});

test('copyCommand code copies the last block when multiple exist', async t => {
	const messages: Message[] = [
		{
			role: 'assistant',
			content:
				'First:\n```js\nconst a = 1;\n```\nSecond:\n```py\nprint("b")\nprint("c")\n```',
		},
	];

	const result = await copyCommand.handler(['code'], messages, testMetadata);
	t.is(lastWritten, 'print("b")\nprint("c")');

	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';
	t.true(output.includes('Copied code block to clipboard'));
	t.true(output.includes('2 lines'));
});

// The fence forms a model actually emits. Only the first was recognised
// before, so a reply written with `~~~`, an info string, or a `lang:file`
// info string copied nothing at all.
for (const [name, block, expected] of [
	['a tilde fence', '~~~bash\nnpm install foo\n~~~', 'npm install foo'],
	[
		'an info string with a title',
		'```json title="config.json"\n{"a":1}\n```',
		'{"a":1}',
	],
	['a colon info string', '```python:main.py\nx = 1\n```', 'x = 1'],
	['a plain fence', '```\nplain\n```', 'plain'],
] as const) {
	test(`copyCommand code copies a block written with ${name}`, async t => {
		const messages: Message[] = [
			{role: 'assistant', content: `Here:\n\n${block}\n\nDone.`},
		];

		await copyCommand.handler(['code'], messages, testMetadata);
		t.is(lastWritten, expected);
	});
}

test('copyCommand CODE works case-insensitively', async t => {
	const messages: Message[] = [
		{role: 'assistant', content: '```js\nconst x = 1;\n```'},
	];

	await copyCommand.handler(['CODE'], messages, testMetadata);
	t.is(lastWritten, 'const x = 1;');
});

test('copyCommand warns on an unknown argument', async t => {
        const result = await copyCommand.handler(
                ['cod'],
                baseMessages,
                testMetadata,
        );

        t.truthy(React.isValidElement(result));

        const {lastFrame} = renderWithTheme(result as React.ReactElement);
        const output = lastFrame() || '';

        t.true(output.includes('Unknown option "cod"'));
        t.true(output.includes('Usage: /copy [code|prompt]'));
        t.is(lastWritten, null);
});

test('copyCommand warns when multiple arguments are provided', async t => {
        const result = await copyCommand.handler(
                ['code', 'extra'],
                baseMessages,
                testMetadata,
        );

        t.truthy(React.isValidElement(result));

        const {lastFrame} = renderWithTheme(result as React.ReactElement);
        const output = lastFrame() || '';

        t.true(output.includes('Too many arguments. Usage: /copy [code|prompt]'));
        t.is(lastWritten, null);
});

test('copyCommand code warns when no code blocks exist', async t => {
	const result = await copyCommand.handler(['code'], baseMessages, testMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('No code blocks found in the last response'));
	t.is(lastWritten, null);
});

test('copyCommand code warns when no assistant response exists', async t => {
	const messages: Message[] = [{role: 'user', content: 'Hello?'}];

	const result = await copyCommand.handler(['code'], messages, testMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('No assistant response to copy yet'));
	t.is(lastWritten, null);
});

test('copyCommand code returns an error when clipboard write fails', async t => {
	writeImpl = async () => {
		throw new Error('no clipboard tool available');
	};
	const messages: Message[] = [
		{role: 'assistant', content: '```js\nconst x = 1;\n```'},
	];

	const result = await copyCommand.handler(['code'], messages, testMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Failed to copy to clipboard'));
});

test('copyCommand code ignores blockquote fenced code', async t => {
	const messages: Message[] = [
		{
			role: 'assistant',
			content: '> ```js\n> const x = 1;\n> ```\nNo real blocks here.',
		},
	];

	const result = await copyCommand.handler(['code'], messages, testMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('No code blocks found in the last response'));
	t.is(lastWritten, null);
});

test('copyCommand code handles indented fences inside lists', async t => {
	const messages: Message[] = [
		{
			role: 'assistant',
			content: '- item\n  ```js\n  const x = 1;\n  ```',
		},
	];

	await copyCommand.handler(['code'], messages, testMetadata);
	t.is(lastWritten, 'const x = 1;');
});

// OSC 52 route: the system write fails (no xclip over SSH, in a container) and
// the terminal is a TTY, so the text goes to stdout as an escape sequence.
async function withTerminalStdout<T>(
	run: (writes: string[]) => Promise<T>,
): Promise<T> {
	const writes: string[] = [];
	const originalIsTTY = process.stdout.isTTY;
	const originalStdoutWrite = process.stdout.write;
	process.stdout.isTTY = true;
	process.stdout.write = ((data: string) => {
		writes.push(String(data));
		return true;
	}) as typeof process.stdout.write;
	try {
		return await run(writes);
	} finally {
		process.stdout.isTTY = originalIsTTY;
		process.stdout.write = originalStdoutWrite;
	}
}

test.serial('copyCommand falls back to OSC 52 when the system clipboard fails', async t => {
	writeImpl = async () => {
		throw new Error('xclip not found');
	};

	const {result, writes} = await withTerminalStdout(async writes => ({
		result: await copyCommand.handler([], baseMessages, testMetadata),
		writes,
	}));

	const expected = Buffer.from('To get to the other side.').toString('base64');
	t.is(writes.length, 1);
	t.true(writes[0]?.includes(`]52;c;${expected}`));

	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';
	t.true(output.includes('Sent last response to the terminal clipboard via OSC 52'));
	t.false(output.includes('Failed to copy'));
});

test.serial('copyCommand code reports the OSC 52 route for the code block', async t => {
	writeImpl = async () => {
		throw new Error('xclip not found');
	};
	const messages: Message[] = [
		{role: 'assistant', content: '```js\nconst x = 1;\n```'},
	];

	const {result, writes} = await withTerminalStdout(async writes => ({
		result: await copyCommand.handler(['code'], messages, testMetadata),
		writes,
	}));

	t.true(writes[0]?.includes(`]52;c;${Buffer.from('const x = 1;').toString('base64')}`));
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	t.true((lastFrame() || '').includes('Sent code block to the terminal clipboard via OSC 52 (1 line'));
});

test.serial('copyCommand still reports the system error when stdout is not a terminal', async t => {
	writeImpl = async () => {
		throw new Error('xclip not found');
	};

	const result = await copyCommand.handler([], baseMessages, testMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	t.true((lastFrame() || '').includes('Failed to copy to clipboard: xclip not found'));
});

test.serial('copyCommand says when only the remote machine clipboard was set', async t => {
	writeImpl = async () => {};
	const original = process.env.SSH_CLIENT;
	process.env.SSH_CLIENT = '1.2.3.4 1 22';
	try {
		// stdout is not a terminal in the test run, so OSC 52 is not possible.
		const result = await copyCommand.handler([], baseMessages, testMetadata);
		const {lastFrame} = renderWithTheme(result as React.ReactElement);
		t.true((lastFrame() || '').includes('clipboard of the remote machine'));
	} finally {
		if (original === undefined) {
			delete process.env.SSH_CLIENT;
		} else {
			process.env.SSH_CLIENT = original;
		}
	}
});

const multilinePrompt = 'Why does this fail?\n\n  npm test\n\nIt passes on CI.';

async function copyPrompt(
	messages: Message[],
	args: string[] = ['prompt'],
): Promise<string> {
	const result = await copyCommand.handler(args, messages, testMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	return lastFrame() || '';
}

test('copyCommand prompt copies a multiline prompt and skips a later synthetic turn', async t => {
	const output = await copyPrompt([
		{role: 'user', content: 'An older prompt'},
		{role: 'assistant', content: 'An older answer'},
		{
			role: 'user',
			content: appendTurnContext(multilinePrompt, ['## Project Context\n\n- npm']),
		},
		{role: 'assistant', content: 'Looking into it.'},
		{role: 'user', content: 'Please continue.', synthetic: true},
		{role: 'assistant', content: 'The lockfile is stale.'},
	]);

	t.is(lastWritten, multilinePrompt);
	t.true(output.includes('Copied last prompt to clipboard'));
	t.true(output.includes(`${multilinePrompt.length} characters`));
	t.false(output.includes('Why does this fail?'));
});

test('copyCommand PROMPT works case-insensitively', async t => {
	await copyPrompt(baseMessages, ['PROMPT']);
	t.is(lastWritten, "I don't know, why?");
});

for (const [kind, message] of [
	['a compaction summary', {content: 'Earlier work.', compactionSummary: true}],
	['a display-only entry', {content: '/status', displayOnly: true}],
	[
		'a plan approval',
		{content: 'The plan above is approved. Proceed with implementing it now.'},
	],
	['shell output', {content: `${BASH_OUTPUT_PREFIX}\n\`\`\`\n$ ls\nREADME.md\n\`\`\``}],
] as const) {
	test(`copyCommand prompt skips ${kind}`, async t => {
		await copyPrompt([...baseMessages, {role: 'user', ...message}]);
		t.is(lastWritten, "I don't know, why?");
	});

	test(`copyCommand prompt warns when only ${kind} is left`, async t => {
		const output = await copyPrompt([{role: 'user', ...message}]);
		t.true(output.includes('No prompt to copy yet'));
		t.is(lastWritten, null);
	});
}

test('copyCommand prompt warns on an empty history', async t => {
	const output = await copyPrompt([]);

	t.true(output.includes('No prompt to copy yet'));
	t.is(lastWritten, null);
});

test('copyCommand prompt does not fall back to an older prompt when the last one is only an image', async t => {
	const output = await copyPrompt([
		...baseMessages,
		{
			role: 'user',
			content: '',
			images: [{data: 'aGk=', mediaType: 'image/png'}],
		},
	]);

	t.true(output.includes('The last prompt has no text to copy'));
	t.is(lastWritten, null);
});

test('copyCommand prompt returns an error when clipboard write fails', async t => {
	writeImpl = async () => {
		throw new Error('no clipboard tool available');
	};

	const output = await copyPrompt(baseMessages);

	t.true(output.includes('Failed to copy to clipboard'));
	t.true(output.includes('no clipboard tool available'));
});

test.serial('copyCommand prompt reports the OSC 52 route', async t => {
	writeImpl = async () => {
		throw new Error('xclip not found');
	};

	const {output, writes} = await withTerminalStdout(async writes => ({
		output: await copyPrompt(baseMessages),
		writes,
	}));

	const expected = Buffer.from("I don't know, why?").toString('base64');
	t.true(writes[0]?.includes(`]52;c;${expected}`));
	t.true(output.includes('Sent last prompt to the terminal clipboard via OSC 52'));
});

// A backtick fence may not carry a backtick in its info string, so a line that
// merely mentions inline triple backticks must not open a block here either.
test.serial('copyCommand code ignores a line that starts with inline backticks', async t => {
	const messages: Message[] = [
		{
			role: 'assistant',
			content:
				'```npm test``` runs the suite.\n\nThen:\n\n```sh\nnpm test\n```',
		},
	];

	await copyCommand.handler(['code'], messages, testMetadata);
	t.is(lastWritten, 'npm test');
});

// The two fence characters are matched by separate patterns, so the blocks
// have to be put back in reading order before "last block" or an index means
// anything.
test.serial('copyCommand code keeps reading order across fence characters', async t => {
	const messages: Message[] = [
		{
			role: 'assistant',
			content: '~~~bash\nTILDE\n~~~\n\n```js\nBACKTICK\n```',
		},
	];

	await copyCommand.handler(['code'], messages, testMetadata);
	t.is(lastWritten, 'BACKTICK');
});

test.serial('copyCommand code closes a tilde block with a longer tilde run', async t => {
	const messages: Message[] = [
		{role: 'assistant', content: '~~~sh\nls\n~~~~\nafter'},
	];

	await copyCommand.handler(['code'], messages, testMetadata);
	t.is(lastWritten, 'ls');
});
