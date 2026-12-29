import test from 'ava';
import type {ProviderConfig} from '@/types/config';
import {applyFormEdits} from './edit-merge';
import {
	formatArgsField,
	MCP_TEMPLATES,
	type McpServerConfig,
} from './templates/mcp-templates';
import {PROVIDER_TEMPLATES, providerAnswers} from './templates/provider-templates';

const provider = (id: string) => PROVIDER_TEMPLATES.find(t => t.id === id)!;
const mcp = (id: string) => MCP_TEMPLATES.find(t => t.id === id)!;

const SAVED = {
	name: 'OpenAI',
	baseUrl: 'https://proxy.example.com/v1',
	apiKey: 'sk-old',
	models: ['a'],
	headers: {'X-Team': 'a'},
	contextWindow: 64_000,
	futureField: {kept: true},
} as unknown as ProviderConfig;

test('an unchanged form keeps the saved provider exactly', t => {
	const answers = providerAnswers(SAVED);
	t.deepEqual(
		applyFormEdits(provider('openai'), SAVED, answers, answers),
		SAVED,
	);
});

test('only the edited answers change, and a cleared one is removed', t => {
	const answers = providerAnswers(SAVED);
	t.deepEqual(
		applyFormEdits(provider('openai'), SAVED, answers, {
			...answers,
			apiKey: 'sk-new',
			organizationId: 'org',
		}),
		{...SAVED, apiKey: 'sk-new', organizationId: 'org'},
	);
	const cleared = applyFormEdits(provider('custom'), SAVED, answers, {
		...answers,
		apiKey: '',
	});
	t.false('apiKey' in cleared);
});

test('OpenRouter options the form does not show survive an edit', t => {
	const saved = {
		...SAVED,
		openrouter: {
			provider: {sort: 'price', only: ['x']},
			plugins: [{id: 'web'}],
		},
	} as unknown as ProviderConfig;
	const answers = providerAnswers(saved);
	t.is(answers.sortBy, 'price');
	const edited = applyFormEdits(provider('openrouter'), saved, answers, {
		...answers,
		sortBy: 'latency',
	});
	t.deepEqual(edited.openrouter as unknown, {
		provider: {sort: 'latency', only: ['x']},
		plugins: [{id: 'web'}],
	});
});

test('editing an MCP server keeps enabled, timeouts, alwaysAllow and arguments', t => {
	const saved = {
		name: 'bridge',
		transport: 'stdio',
		command: 'npx',
		args: ['mcp-remote', 'https://x/mcp', '--header', 'Authorization: Bearer x'],
		enabled: false,
		alwaysAllow: ['read'],
		toolTimeout: 5000,
		healthCheckInterval: 0,
	} as McpServerConfig;
	const answers = {
		transport: 'stdio',
		serverName: 'bridge',
		command: 'npx',
		args: formatArgsField(saved.args!),
	};
	t.deepEqual(
		applyFormEdits(mcp('custom'), saved, answers, {
			...answers,
			command: 'pnpm',
		}),
		{...saved, command: 'pnpm'},
	);
});

test('changing the transport drops the settings of the old one', t => {
	const saved: McpServerConfig = {
		name: 's',
		transport: 'stdio',
		command: 'x',
		args: ['a'],
		alwaysAllow: ['read'],
	};
	const answers = {
		transport: 'stdio',
		serverName: 's',
		command: 'x',
		args: 'a',
	};
	const edited = applyFormEdits(mcp('custom'), saved, answers, {
		...answers,
		transport: 'http',
		url: 'https://x/mcp',
	});
	t.is(edited.url, 'https://x/mcp');
	t.deepEqual(edited.alwaysAllow, ['read']);
	t.false('command' in edited || 'args' in edited);
});

test('arguments survive the one-line field', t => {
	for (const args of [
		['--header', 'Authorization: Bearer x'],
		['C:\\src\\app', 'say "hi"', "it's", '', 'C:\\a b\\'],
		['plain', '--flag=value'],
	]) {
		const built = mcp('custom').buildConfig({
			transport: 'stdio',
			serverName: 's',
			command: 'c',
			args: formatArgsField(args),
		});
		t.deepEqual(built.args, args);
	}
});
