import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	resetSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from '@/services/session-cwd';
import {toLocalDateKey} from '@/stats/date-utils';
import type {CustomCommand} from '@/types/index';
import {CustomCommandExecutor, expandCustomCommandPrompt} from './executor';

const executor = new CustomCommandExecutor();

// Helper to create test command objects
function createTestCommand(overrides?: Partial<CustomCommand>): CustomCommand {
	return {
		name: 'test',
		fullName: 'test',
		namespace: '',
		path: '/test/command.md',
		content: 'Test content',
		metadata: {},
		...overrides,
	};
}

test('execute returns prompt with command content', t => {
	const command = createTestCommand({content: 'This is a test command'});

	const result = executor.execute(command, []);
	t.true(result.includes('This is a test command'));
	t.true(result.includes('/test'));
});

test('execute substitutes cwd variable', t => {
	const command = createTestCommand({content: 'Working in {{cwd}}'});

	const result = executor.execute(command, []);
	const expectedCwd = process.cwd();
	t.true(result.includes(expectedCwd));
});

test('execute substitutes command variable', t => {
	const command = createTestCommand({content: 'Running {{command}}'});

	const result = executor.execute(command, []);
	t.true(result.includes('/test'));
});

test('execute substitutes parameter variables', t => {
	const command = createTestCommand({
		content: 'Arg1: {{arg1}}, Arg2: {{arg2}}',
		metadata: {
			parameters: ['arg1', 'arg2'],
		},
	});

	const result = executor.execute(command, ['value1', 'value2']);
	t.true(result.includes('value1'));
	t.true(result.includes('value2'));
});

test('execute handles missing parameters gracefully', t => {
	const command = createTestCommand({
		content: 'Arg1: {{arg1}}',
		metadata: {
			parameters: ['arg1', 'arg2'],
		},
	});

	const result = executor.execute(command, ['value1']);
	// Should still work, missing arg2 becomes empty string
	t.true(result.includes('value1'));
});

test('execute includes args variable with all arguments', t => {
	const command = createTestCommand({
		content: 'All args: {{args}}',
		metadata: {
			parameters: ['arg1', 'arg2'],
		},
	});

	const result = executor.execute(command, ['hello', 'world']);
	t.true(result.includes('hello world'));
});

test('execute keeps a {{date}} typed in the arguments as written', t => {
	const command = createTestCommand({content: 'Explain: {{args}}'});

	const result = executor.execute(command, ['what', 'does', '{{date}}', 'do']);
	t.true(result.includes('Explain: what does {{date}} do'));
});

test('execute keeps a {{branch}} given as a parameter value as written', t => {
	const command = createTestCommand({
		content: 'Topic: {{topic}}',
		metadata: {parameters: ['topic']},
	});

	const result = executor.execute(command, ['{{branch}}']);
	t.true(result.includes('Topic: {{branch}}'));
});

test('execute includes args variable without declared parameters', t => {
	const command = createTestCommand({
		content: 'All args: {{args}}',
	});

	const result = executor.execute(command, ['hello', 'world']);
	t.true(result.includes('All args: hello world'));
});

test('execute wraps the prompt with the command name', t => {
	const command = createTestCommand();

	const result = executor.execute(command, []);
	t.true(result.includes('Executing custom command'));
	t.true(result.includes('/test'));
});

test('execute falls back to a parameter default when the arg is omitted', t => {
	const command = createTestCommand({
		content: 'Diff against {{base}}.',
		metadata: {parameters: ['base=origin/main']},
	});

	t.true(executor.execute(command, []).includes('Diff against origin/main.'));
	t.true(
		executor.execute(command, ['feature']).includes('Diff against feature.'),
	);
});

test('execute keeps a section when its parameter is provided', t => {
	const command = createTestCommand({
		content: 'PR #{{pr}}{{# issue }} linked to #{{issue}}{{/ issue }}.',
		metadata: {parameters: ['pr', 'issue']},
	});

	const result = executor.execute(command, ['123', '45']);
	t.true(result.includes('PR #123 linked to #45.'));
});

test('execute drops a section when its parameter is omitted', t => {
	const command = createTestCommand({
		content: 'PR #{{pr}}{{# issue }} linked to #{{issue}}{{/ issue }}.',
		metadata: {parameters: ['pr', 'issue']},
	});

	const result = executor.execute(command, ['123']);
	t.true(result.includes('PR #123.'));
	t.false(result.includes('linked to'));
});

test('execute supports inverted sections for an omitted parameter', t => {
	const command = createTestCommand({
		content: '{{^ issue }}No issue linked.{{/ issue }}{{# issue }}Issue #{{issue}}.{{/ issue }}',
		metadata: {parameters: ['pr', 'issue']},
	});

	t.true(executor.execute(command, ['123']).includes('No issue linked.'));
	t.true(executor.execute(command, ['123', '45']).includes('Issue #45.'));
});

test('formatHelp shows defaulted parameters as optional', t => {
	const command = createTestCommand({
		metadata: {parameters: ['pr_number', 'base=origin/main']},
	});

	const result = executor.formatHelp(command);
	t.true(result.includes('<pr_number>'));
	t.true(result.includes('[base=origin/main]'));
});

test('formatHelp returns command name', t => {
	const command = createTestCommand();

	const result = executor.formatHelp(command);
	t.true(result.includes('/test'));
});

test('formatHelp includes parameters', t => {
	const command = createTestCommand({
		metadata: {
			parameters: ['arg1', 'arg2'],
		},
	});

	const result = executor.formatHelp(command);
	t.true(result.includes('<arg1>'));
	t.true(result.includes('<arg2>'));
});

test('formatHelp includes description', t => {
	const command = createTestCommand({
		metadata: {
			description: 'This is a test command',
		},
	});

	const result = executor.formatHelp(command);
	t.true(result.includes('This is a test command'));
});

test('formatHelp includes aliases', t => {
	const command = createTestCommand({
		fullName: 'namespace:test',
		namespace: 'namespace',
		metadata: {
			aliases: ['t', 'testy'],
		},
	});

	const result = executor.formatHelp(command);
	t.true(result.includes('namespace:t'));
	t.true(result.includes('namespace:testy'));
});

test('formatHelp includes aliases without namespace', t => {
	const command = createTestCommand({
		metadata: {
			aliases: ['t', 'testy'],
		},
	});

	const result = executor.formatHelp(command);
	t.true(result.includes('t, testy'));
});

test('expandCustomCommandPrompt fills {{args}} from the typed line', t => {
	const command = createTestCommand({
		name: 'review',
		fullName: 'review',
		content: 'Review {{args}} now.',
	});

	const result = expandCustomCommandPrompt(command, '/review main', executor);
	t.true(result.includes('Review main now.'));
	t.false(result.includes('{{args}}'));
});

test('expandCustomCommandPrompt keeps quotes in {{args}} and parsed tokens in parameters', t => {
	const command = createTestCommand({
		name: 'review',
		fullName: 'review',
		content: 'File {{file}}. Raw {{args}}.',
		metadata: {parameters: ['file']},
	});

	const result = expandCustomCommandPrompt(
		command,
		`/review "src/app.ts" don't`,
		executor,
	);
	t.true(result.includes('File src/app.ts.'));
	t.true(result.includes(`Raw "src/app.ts" don't.`));
});

test('args variable keeps the raw text: apostrophes, quotes and $ patterns', t => {
	const command = createTestCommand({
		content: 'All args: {{args}} END',
	});
	const raw = `don't touch $' $\` $& $$ 'q' "dq"  two`;

	const result = executor.execute(command, ['ignored'], raw);
	t.true(result.includes(`All args: ${raw} END`));
});

// A project folder whose .git/HEAD says `head`, used as both the project root
// and the session directory.
function withProject(head: string | null, run: (root: string) => void): void {
	const parent = mkdtempSync(join(tmpdir(), 'nanocoder-cmd-'));
	const root = join(parent, 'my-project');
	mkdirSync(root);
	if (head !== null) {
		mkdirSync(join(root, '.git'));
		writeFileSync(join(root, '.git', 'HEAD'), `${head}\n`);
	}
	setProjectRoot(root);
	setSessionCwd(root);
	try {
		run(root);
	} finally {
		resetSessionCwd();
		rmSync(parent, {recursive: true, force: true});
	}
}

test.serial('execute substitutes date, branch and project variables', t => {
	withProject('ref: refs/heads/feature/login', () => {
		const command = createTestCommand({
			content: 'On {{date}}, {{project}} is on {{branch}}.',
		});

		const result = executor.execute(command, []);
		t.true(
			result.includes(
				`On ${toLocalDateKey()}, my-project is on feature/login.`,
			),
		);
	});
});

test.serial('execute leaves branch empty on a detached HEAD', t => {
	withProject('3f2c1a9b7e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b', () => {
		const command = createTestCommand({
			content: 'Review{{# branch }} the changes on {{branch}}{{/ branch }}.',
		});

		const result = executor.execute(command, []);
		t.true(result.includes('Review.'));
	});
});

test.serial('execute leaves branch empty outside a git repository', t => {
	withProject(null, () => {
		const command = createTestCommand({content: 'Branch: [{{branch}}]'});

		const result = executor.execute(command, []);
		t.true(result.includes('Branch: []'));
	});
});

test.serial('a declared parameter keeps priority over a built-in variable', t => {
	withProject('ref: refs/heads/main', () => {
		const command = createTestCommand({
			content: 'Notes for {{date}} on {{branch}}',
			metadata: {parameters: ['date', 'branch']},
		});

		const result = executor.execute(command, ['v2.1', 'release']);
		t.true(result.includes('Notes for v2.1 on release'));
	});
});
