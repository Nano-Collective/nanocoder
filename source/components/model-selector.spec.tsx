import {mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import ModelSelector from './model-selector.js';
import {renderWithTheme} from '../test-utils/render-with-theme.js';
import test from 'ava';
import React from 'react';

console.log('\nmodel-selector.spec.tsx');

// Provider config is read from cwd, so chdir to keep a local agents.config.json from leaking in.
const testDir = join(tmpdir(), `nanocoder-model-selector-test-${Date.now()}`);
mkdirSync(testDir, {recursive: true});
process.chdir(testDir);

interface ProviderFixture {
	name: string;
	models: string[];
}

// Mutating handle shared with the loader via the NANOCODER_PROVIDERS env var.
// We can't easily mock the module (loadAllProviderConfigs) under AVA 7 +
// tsx without import.meta.mock on the aliased specifier, so the env var is
// the supported test seam — the loader reads it on every call.
const providerState: {current: ProviderFixture[]} = {current: []};

function setProviders(providers: ProviderFixture[]): void {
	providerState.current = providers;
	process.env.NANOCODER_PROVIDERS = JSON.stringify(
		providers.map(p => ({name: p.name, models: p.models})),
	);
}

test.beforeEach(() => {
	setProviders([]);
});

test.afterEach(() => {
	delete process.env.NANOCODER_PROVIDERS;
});

// ============================================================================
// Rendering
// ============================================================================

test('model-selector renders title', t => {
	setProviders([{name: 'openai', models: ['gpt-4o', 'gpt-4o-mini']}]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="gpt-4o"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Select a Model/i);
});

test('model-selector renders model list after loading', t => {
	setProviders([
		{name: 'openai', models: ['model1', 'model2', 'model3']},
	]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model1"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Select a Model/i);
	t.regex(output!, /model1/);
	t.regex(output!, /model2/);
	t.regex(output!, /model3/);
});

test('model-selector marks current model in list', t => {
	setProviders([
		{name: 'openai', models: ['model1', 'model2', 'model3']},
	]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model2"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /model2.*\(current\)/i);
});

test('model-selector shows search hint when searchable', t => {
	setProviders([{name: 'openai', models: ['model1', 'model2']}]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model1"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Type to filter · .* · Enter select · Esc cancel/i);
});

test('model-selector component renders without crashing', t => {
	setProviders([{name: 'openai', models: ['model1']}]);

	const {unmount} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model1"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	t.notThrows(() => unmount());
});

test('model-selector handles multiple models', t => {
	setProviders([
		{name: 'openai', models: Array.from({length: 10}, (_, i) => `model-${i + 1}`)},
	]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model-1"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Select a Model/i);
});

test('model-selector accepts valid props', t => {
	setProviders([{name: 'openai', models: ['model1']}]);

	t.notThrows(() => {
		renderWithTheme(
			<ModelSelector
				currentProvider="openai"
				currentModel="model1"
				onModelSelect={() => {}}
				onCancel={() => {}}
			/>,
		);
	});
});

// ============================================================================
// Error/Empty States
// ============================================================================

test('model-selector shows error when no models available', t => {
	setProviders([]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model1"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /No models available/i);
	t.regex(output!, /Make sure your providers are properly configured/i);
});

// ============================================================================
// Keyboard Interaction
// ============================================================================

test('model-selector calls onCancel when escape key is pressed', async t => {
	setProviders([{name: 'openai', models: ['model1', 'model2']}]);

	let cancelCalled = false;
	const onCancel = () => {
		cancelCalled = true;
	};

	const {stdin} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model1"
			onModelSelect={() => {}}
			onCancel={onCancel}
		/>,
	);

	stdin.write('\u001B');
	await new Promise(resolve => setTimeout(resolve, 50));

	t.true(cancelCalled);
});

test('model-selector escape key works in empty state', async t => {
	setProviders([]);

	let cancelCalled = false;
	const onCancel = () => {
		cancelCalled = true;
	};

	const {stdin} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model1"
			onModelSelect={() => {}}
			onCancel={onCancel}
		/>,
	);

	stdin.write('\u001B');
	await new Promise(resolve => setTimeout(resolve, 50));

	t.true(cancelCalled);
});

test('model-selector calls onModelSelect when model is selected via Enter key', async t => {
	setProviders([
		{name: 'openai', models: ['model1', 'model2', 'model3']},
	]);

	let selectedProvider = '';
	let selectedModel = '';
	const onModelSelect = (provider: string, model: string) => {
		selectedProvider = provider;
		selectedModel = model;
	};

	const {stdin} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model1"
			onModelSelect={onModelSelect}
			onCancel={() => {}}
		/>,
	);

	// Press Enter to select the default (first) model
	stdin.write('\r');
	await new Promise(resolve => setTimeout(resolve, 50));

	t.is(selectedProvider, 'openai');
	t.is(selectedModel, 'model1');
});

test('model-selector selection works after navigation', async t => {
	setProviders([
		{name: 'openai', models: ['model1', 'model2', 'model3']},
	]);

	let selectedProvider = '';
	let selectedModel = '';
	const onModelSelect = (provider: string, model: string) => {
		selectedProvider = provider;
		selectedModel = model;
	};

	const {stdin} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model1"
			onModelSelect={onModelSelect}
			onCancel={() => {}}
		/>,
	);

	// Navigate down once
	stdin.write('\u001B[B'); // Down arrow
	await new Promise(resolve => setTimeout(resolve, 50));

	// Press Enter to select
	stdin.write('\r');
	await new Promise(resolve => setTimeout(resolve, 50));

	t.is(selectedProvider, 'openai');
	t.is(selectedModel, 'model2');
});

test('model-selector displays correct model count', t => {
	setProviders([
		{name: 'openai', models: Array.from({length: 5}, (_, i) => `model-${i + 1}`)},
	]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model-1"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	for (let i = 1; i <= 5; i++) {
		t.regex(output!, new RegExp(`model-${i}`));
	}
});

test('model-selector formats current model label correctly', t => {
	setProviders([{name: 'openai', models: ['alpha', 'beta', 'gamma']}]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="beta"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	// Current model should be marked
	t.regex(output!, /beta.*\(current\)/i);
	// Other models should not be marked as current
	t.notRegex(output!, /alpha.*\(current\)/i);
	t.notRegex(output!, /gamma.*\(current\)/i);
});

// ============================================================================
// Searchable wiring
// ============================================================================

test('model-selector highlights current model as the preselected row', t => {
	setProviders([
		{name: 'openai', models: ['model1', 'model2', 'model3']},
	]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="model2"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const out = lastFrame()!;
	t.regex(out, /model2.*\(current\)/i);
	// search affordance present (searchable is on)
	t.regex(out, /Type to filter/);
});

test('model-selector Enter on filtered result selects correct provider/model', async t => {
	setProviders([
		{name: 'openai', models: ['gpt-4o', 'gpt-4o-mini']},
		{name: 'ollama', models: ['llama3']},
	]);

	let selProvider = '';
	let selModel = '';
	const onModelSelect = (provider: string, model: string) => {
		selProvider = provider;
		selModel = model;
	};

	const {stdin, unmount} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="gpt-4o"
			onModelSelect={onModelSelect}
			onCancel={() => {}}
		/>,
	);

	stdin.write('llama');
	await new Promise(resolve => setTimeout(resolve, 50));
	stdin.write('\r');
	await new Promise(resolve => setTimeout(resolve, 50));

	t.is(selProvider, 'ollama');
	t.is(selModel, 'llama3');
	unmount();
});

// Verifies the `else undefined` fallback in initialSelectedValue: a current
// model that isn't in the list must NOT preselect anything (index stays 0).
test('model-selector does not preselect when current model is missing', t => {
	setProviders([
		{name: 'openai', models: ['model1', 'model2', 'model3']},
	]);

	const {lastFrame} = renderWithTheme(
		<ModelSelector
			currentProvider="openai"
			currentModel="modelX"
			onModelSelect={() => {}}
			onCancel={() => {}}
		/>,
	);

	const out = lastFrame()!;
	// No entry is marked (current): the missing model produces no match.
	t.notRegex(out, /\(current\)/i);
	// Still renders the searchable list normally.
	t.regex(out, /Type to filter/);
});

test('model-selector adds models a signed-in account offers', async t => {
	setProviders([
		{name: 'codex', models: ['model1']},
		{name: 'offline', models: ['model2']},
	]);
	const {lastFrame, unmount} = renderWithTheme(
		<ModelSelector
			currentProvider="codex"
			currentModel="model1"
			onModelSelect={() => {}}
			onCancel={() => {}}
			discoverModels={async provider => {
				if (provider.name === 'offline') throw new Error('offline');
				return ['model1', 'account-model'];
			}}
		/>,
	);
	await new Promise(resolve => setTimeout(resolve, 50));
	const output = lastFrame()!;
	t.regex(output, /account-model \(codex\)/);
	t.regex(output, /model2 \(offline\)/);
	t.is(output.match(/model1 \(codex\)/g)?.length, 1);
	unmount();
});
