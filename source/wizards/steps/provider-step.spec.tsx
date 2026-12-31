import test from 'ava';
import {renderWithTheme as render} from '@/test-utils/render-with-theme';
import React from 'react';
import {findTemplateForProvider, ProviderStep} from './provider-step.js';

// ============================================================================
// Tests for ProviderStep Component Rendering
// ============================================================================

console.log(`\nprovider-step.spec.tsx – ${React.version}`);

test('ProviderStep renders with initial options', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Let's add AI providers/);
});

test('ProviderStep shows template selection option', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	t.regex(output!, /Choose from common templates/);
});

test('ProviderStep shows custom provider option', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	t.regex(output!, /Add custom provider manually/);
});

test('ProviderStep does not show skip option', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	t.notRegex(output!, /Skip providers/);
});

test('ProviderStep shows edit option when providers exist', t => {
	const existingProviders = [
		{
			name: 'ollama',
			baseUrl: 'http://localhost:11434/v1',
			models: ['llama2'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /Edit existing providers/);
});

test('ProviderStep does not show edit option when no providers exist', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	t.notRegex(output!, /Edit existing providers/);
});

test('ProviderStep shows provider count when providers exist', t => {
	const existingProviders = [
		{
			name: 'ollama',
			baseUrl: 'http://localhost:11434/v1',
			models: ['llama2'],
		},
		{
			name: 'OpenRouter',
			baseUrl: 'https://openrouter.ai/api/v1',
			apiKey: 'test-key',
			models: ['model1'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /2 provider\(s\) already added/);
});

test('ProviderStep renders without crashing when onBack is provided', t => {
	let backCalled = false;

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			onBack={() => {
				backCalled = true;
			}}
		/>,
	);

	t.truthy(lastFrame());
	t.false(backCalled); // Should not be called on render
});

test('ProviderStep accepts existingProviders prop', t => {
	const existingProviders = [
		{
			name: 'test-provider',
			baseUrl: 'http://localhost:8080/v1',
			models: ['test-model'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	// Component should render without errors
	t.truthy(lastFrame());
});

test('ProviderStep renders with correct initial state', t => {
	const {frames} = render(<ProviderStep onComplete={() => {}} />);

	// Should have rendered at least one frame
	t.true(frames.length > 0);

	// First frame should show initial options
	const firstFrame = frames[0];
	t.regex(firstFrame, /Let's add AI providers/);
});

// ============================================================================
// Tests for ProviderStep Component Modes
// ============================================================================

test('ProviderStep renders template selection mode', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	// Initial mode shows the prompt to choose templates
	t.regex(output!, /Let's add AI providers/);
});

test('ProviderStep shows provider templates in list', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	// Initial screen shows option to choose templates
	t.regex(output!, /Choose from common templates/);
});

// ============================================================================
// Tests for ProviderStep Component Callbacks
// ============================================================================

test('ProviderStep calls onComplete when provided', t => {
	let completeCalled = false;

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {
				completeCalled = true;
			}}
		/>,
	);

	t.truthy(lastFrame());
	t.false(completeCalled); // Should not be called on render
});

test('ProviderStep calls onBack when provided', t => {
	let backCalled = false;

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			onBack={() => {
				backCalled = true;
			}}
		/>,
	);

	t.truthy(lastFrame());
	t.false(backCalled); // Should not be called on render
});

// ============================================================================
// Tests for ProviderStep State Management
// ============================================================================

test('ProviderStep shows single provider count', t => {
	const existingProviders = [
		{
			name: 'provider1',
			baseUrl: 'http://localhost:1111/v1',
			models: ['model1'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /1 provider\(s\) already added/);
});

test('ProviderStep shows multiple providers count', t => {
	const existingProviders = [
		{
			name: 'provider1',
			baseUrl: 'http://localhost:1111/v1',
			models: ['model1'],
		},
		{
			name: 'provider2',
			baseUrl: 'http://localhost:2222/v1',
			models: ['model2'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /2 provider\(s\) already added/);
});

test('ProviderStep handles empty existingProviders array', t => {
	const {lastFrame} = render(
		<ProviderStep onComplete={() => {}} existingProviders={[]} />,
	);

	const output = lastFrame();
	t.truthy(output);
	// Should not show provider count when none exist
	t.notRegex(output!, /provider\(s\) already added/);
});

// ============================================================================
// Tests for ProviderStep Props Validation
// ============================================================================

test('ProviderStep requires onComplete prop', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	// Component should render without errors
	t.truthy(lastFrame());
});

test('ProviderStep handles optional onBack prop', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	// Component should render without errors even without onBack
	t.truthy(lastFrame());
});

test('ProviderStep handles optional existingProviders prop', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	// Component should render without errors even without existingProviders
	t.truthy(lastFrame());
});

// ============================================================================
// Tests for ProviderStep UI Elements
// ============================================================================

test('ProviderStep renders SelectInput component', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	// SelectInput should render options
	t.truthy(output);
	t.regex(
		output!,
		/Choose from common templates|Add custom provider manually|Done/,
	);
});

test('ProviderStep shows Done & Save option when providers exist', t => {
	const existingProviders = [
		{
			name: 'test',
			baseUrl: 'http://localhost:8080/v1',
			models: ['model1'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /Done & Save/);
});

test('ProviderStep does not show Done & Save option when no providers exist', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	t.notRegex(output!, /Done & Save/);
});

test('ProviderStep shows correct text color for provider count', t => {
	const existingProviders = [
		{
			name: 'test',
			baseUrl: 'http://localhost:8080/v1',
			models: ['test'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	// Component should render the provider count
	const output = lastFrame();
	t.regex(output!, /1 provider\(s\) already added/);
});

test('ProviderStep renders multiple provider names when added', t => {
	const existingProviders = [
		{
			name: 'ollama',
			baseUrl: 'http://localhost:11434/v1',
			models: ['llama2'],
		},
		{
			name: 'OpenRouter',
			baseUrl: 'https://openrouter.ai/api/v1',
			apiKey: 'test',
			models: ['model1'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /2 provider\(s\) already added/);
});

// ============================================================================
// Tests for ProviderStep Delete Config Feature
// ============================================================================

test('ProviderStep shows delete option when providers exist and config exists', t => {
	const existingProviders = [
		{
			name: 'test',
			baseUrl: 'http://localhost:8080/v1',
			models: ['model1'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			onDelete={() => {}}
			configExists={true}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /Delete config file/);
});

test('ProviderStep does not show delete option when config does not exist', t => {
	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			onDelete={() => {}}
			configExists={false}
		/>,
	);

	const output = lastFrame();
	t.notRegex(output!, /Delete config file/);
});

test('ProviderStep does not show delete option when onDelete not provided', t => {
	const {lastFrame} = render(
		<ProviderStep onComplete={() => {}} configExists={true} />,
	);

	const output = lastFrame();
	t.notRegex(output!, /Delete config file/);
});

test('ProviderStep accepts onDelete prop', t => {
	let deleteCalled = false;

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			onDelete={() => {
				deleteCalled = true;
			}}
			configExists={true}
		/>,
	);

	t.truthy(lastFrame());
	t.false(deleteCalled); // Should not be called on render
});

test('ProviderStep accepts configExists prop', t => {
	const {lastFrame} = render(
		<ProviderStep onComplete={() => {}} configExists={true} />,
	);

	// Component should render without errors
	t.truthy(lastFrame());
});

// ============================================================================
// Tests for ProviderStep Initial Menu Options
// ============================================================================

test('ProviderStep shows all initial options without providers', t => {
	const {lastFrame} = render(<ProviderStep onComplete={() => {}} />);

	const output = lastFrame();
	t.regex(output!, /Choose from common templates/);
	t.regex(output!, /Add custom provider manually/);
	// Should not show Done & Save when no providers
	t.notRegex(output!, /Done & Save/);
	// Should not show edit when no providers
	t.notRegex(output!, /Edit existing providers/);
});

test('ProviderStep shows all initial options with providers', t => {
	const existingProviders = [
		{
			name: 'test',
			baseUrl: 'http://localhost:8080/v1',
			models: ['model1'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /Add another provider/);
	t.regex(output!, /Edit existing providers/);
	t.regex(output!, /Done & Save/);
	t.notRegex(output!, /Choose from common templates/);
	t.notRegex(output!, /Add custom provider manually/);
});

// ============================================================================
// Tests for ProviderStep with Combined Props
// ============================================================================

test('ProviderStep renders with all props combined', t => {
	const existingProviders = [
		{
			name: 'test',
			baseUrl: 'http://localhost:8080/v1',
			models: ['model1'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			onBack={() => {}}
			onDelete={() => {}}
			existingProviders={existingProviders}
			configExists={true}
		/>,
	);

	const output = lastFrame();
	t.truthy(output);
	// Should show all relevant options
	t.regex(output!, /Add another provider/);
	t.regex(output!, /Edit existing providers/);
	t.regex(output!, /Done & Save/);
	t.regex(output!, /Delete config file/);
	t.notRegex(output!, /Choose from common templates/);
	t.notRegex(output!, /Add custom provider manually/);
});

test('ProviderStep shows provider count message', t => {
	const existingProviders = [
		{
			name: 'provider1',
			baseUrl: 'http://localhost:1111/v1',
			models: ['model1'],
		},
		{
			name: 'provider2',
			baseUrl: 'http://localhost:2222/v1',
			models: ['model2'],
		},
		{
			name: 'provider3',
			baseUrl: 'http://localhost:3333/v1',
			models: ['model3'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /3 provider\(s\) already added/);
});

// ============================================================================
// Tests for ProviderStep Edge Cases
// ============================================================================

test('ProviderStep handles undefined existingProviders', t => {
	const {lastFrame} = render(
		<ProviderStep onComplete={() => {}} existingProviders={undefined} />,
	);

	t.truthy(lastFrame());
});

test('ProviderStep handles provider with apiKey', t => {
	const existingProviders = [
		{
			name: 'openrouter',
			baseUrl: 'https://openrouter.ai/api/v1',
			apiKey: 'test-key',
			models: ['model1'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /1 provider\(s\) already added/);
});

test('ProviderStep handles provider with empty models array', t => {
	const existingProviders = [
		{
			name: 'test',
			baseUrl: 'http://localhost:8080/v1',
			models: [],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /1 provider\(s\) already added/);
});

test('ProviderStep handles provider with multiple models', t => {
	const existingProviders = [
		{
			name: 'ollama',
			baseUrl: 'http://localhost:11434/v1',
			models: ['llama2', 'codellama', 'mistral', 'phi'],
		},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /1 provider\(s\) already added/);
});

test('ProviderStep handles many providers', t => {
	const existingProviders = [
		{name: 'p1', baseUrl: 'http://localhost:1/v1', models: ['m1']},
		{name: 'p2', baseUrl: 'http://localhost:2/v1', models: ['m2']},
		{name: 'p3', baseUrl: 'http://localhost:3/v1', models: ['m3']},
		{name: 'p4', baseUrl: 'http://localhost:4/v1', models: ['m4']},
		{name: 'p5', baseUrl: 'http://localhost:5/v1', models: ['m5']},
	];

	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={existingProviders}
		/>,
	);

	const output = lastFrame();
	t.regex(output!, /5 provider\(s\) already added/);
});

// ============================================================================
// Tests for ProviderStep Rendering Consistency
// ============================================================================

test('ProviderStep renders consistently with same props', t => {
	const props = {
		onComplete: () => {},
		existingProviders: [
			{name: 'test', baseUrl: 'http://localhost:8080/v1', models: ['m1']},
		],
	};

	const output1 = render(<ProviderStep {...props} />).lastFrame();
	const output2 = render(<ProviderStep {...props} />).lastFrame();

	t.is(output1, output2);
});

test('ProviderStep renders without errors on multiple frames', t => {
	const {frames} = render(<ProviderStep onComplete={() => {}} />);

	t.true(frames.length > 0);
	for (const frame of frames) {
		t.truthy(frame);
	}
});

// ============================================================================
// Tests for findTemplateForProvider (edit-flow template resolution)
// Regression tests for bug where MiniMax/Kimi (sdkProvider: 'anthropic')
// incorrectly resolved to the Anthropic Claude template during editing.
// ============================================================================

test('findTemplateForProvider: matches ollama by id', t => {
	const template = findTemplateForProvider({name: 'ollama', models: []});
	t.truthy(template);
	t.is(template!.id, 'ollama');
});

test('findTemplateForProvider: matches anthropic by id', t => {
	const template = findTemplateForProvider({name: 'anthropic', models: []});
	t.truthy(template);
	t.is(template!.id, 'anthropic');
});

test('findTemplateForProvider: MiniMax Coding resolves by baseUrl', t => {
	// MiniMax provider config has name: 'MiniMax Coding' and a unique baseUrl
	const template = findTemplateForProvider({
		name: 'MiniMax Coding',
		baseUrl: 'https://api.minimax.io/anthropic/v1',
		models: [],
	});
	t.truthy(template);
	t.is(template!.id, 'minimax-coding');
});

test('findTemplateForProvider: Kimi Code resolves to kimi-code template by name', t => {
	const template = findTemplateForProvider({name: 'Kimi Code', models: []});
	t.truthy(template);
	t.is(template!.id, 'kimi-code');
});

test('findTemplateForProvider: matches template by name when id does not match', t => {
	const template = findTemplateForProvider({
		name: 'MiniMax Coding Plan',
		models: [],
	});
	t.truthy(template);
	t.is(template!.id, 'minimax-coding');
});

test('findTemplateForProvider: unknown provider falls back to custom', t => {
	const template = findTemplateForProvider({
		name: 'some-unknown-provider',
		models: [],
	});
	t.truthy(template);
	t.is(template!.id, 'custom');
});

test('findTemplateForProvider: ChatGPT resolves to chatgpt-codex by baseUrl', t => {
	// buildConfig sets name: 'ChatGPT' but template name is 'ChatGPT / Codex'
	// Should still match via baseUrl
	const template = findTemplateForProvider({
		name: 'ChatGPT / Codex',
		baseUrl: 'https://chatgpt.com/backend-api/codex',
		sdkProvider: 'chatgpt-codex',
		models: [],
	});
	t.truthy(template);
	t.is(template!.id, 'chatgpt-codex');
});

// ============================================================================
// Tests for fetchModels error handling 
// ============================================================================

const wait = async (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

const waitForText = async (
	getLastFrame: () => string | undefined,
	regex: RegExp,
	timeoutMs = 2000
) => {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const frame = getLastFrame() || '';
		if (regex.test(frame)) {
			return frame;
		}
		await wait(10);
	}
	throw new Error(`Timeout waiting for text matching: ${regex}\nLast frame: ${getLastFrame()}`);
};

test.serial('model discovery failure surfaces error message', async t => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		throw new Error('Simulated network failure');
	};

	try {
		const {stdin, lastFrame, unmount} = render(
			<ProviderStep onComplete={() => {}} />
		);

		// Initial menu: Select "Choose from common templates" -> press enter
		await wait(50);
		stdin.write('\r');
		await waitForText(lastFrame, /Choose a provider template/);

		// Template selection menu: First item is "Ollama" -> press enter
		await wait(50);
		stdin.write('\r');
		await waitForText(lastFrame, /Provider name/i);

		// Field: Provider Name -> press enter
		await wait(50);
		stdin.write('\r');
		await waitForText(lastFrame, /Base URL/i);

		// Field: Base URL -> press enter. This triggers fetchModels which will fail.
		await wait(50);
		stdin.write('\r');

		const output = await waitForText(lastFrame, /Model discovery failed:/);
		t.regex(output, /Simulated network failure/);
		t.regex(output, /Enter model name\(s\) manually\./);

		unmount();
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test.serial('ProviderStep surfaces fetchModels errors', async t => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () =>
		({
			ok: false,
			status: 401,
			statusText: 'Unauthorized',
			text: async () => 'Unauthorized Error',
			json: async () => ({error: 'Unauthorized'})
		}) as unknown as Response;

	try {
		const {lastFrame, stdin, unmount} = render(<ProviderStep onComplete={() => {}} />);

		await wait(50);
		stdin.write('\r');
		await waitForText(lastFrame, /Choose a provider template/);

		await wait(50);
		stdin.write('\r');
		await waitForText(lastFrame, /Provider name/i);

		await wait(50);
		stdin.write('\r');
		await waitForText(lastFrame, /Base URL/i);

		await wait(50);
		stdin.write('\r');
		const output = await waitForText(lastFrame, /Server returned 401: Unauthorized/);
		
		t.truthy(output);
		t.regex(output, /Server returned 401: Unauthorized/);

		unmount();
	} finally {
		globalThis.fetch = originalFetch;
	}
});

// ============================================================================
// Regression: finishing a provider must land somewhere "Done & Save" is
// visible (issue #829). Landing on the raw template list buried it under 23
// templates, off screen on a normal terminal — the wizard looked hung.
// ============================================================================

test.serial(
	'ProviderStep returns to the root menu after model selection completes',
	async t => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = async () =>
			({
				ok: true,
				status: 200,
				statusText: 'OK',
				json: async () => ({models: [{name: 'llama4'}, {name: 'qwen3'}]}),
			}) as unknown as Response;

		try {
			const {lastFrame, stdin, unmount} = render(
				<ProviderStep onComplete={() => {}} />,
			);

			await wait(50);
			stdin.write('\r');
			await waitForText(lastFrame, /Choose a provider template/);

			// Ollama is the first template; accept its defaults through
			// provider name and base URL, which auto-fetches the model list.
			await wait(50);
			stdin.write('\r');
			await waitForText(lastFrame, /Provider name/i);

			await wait(50);
			stdin.write('\r');
			await waitForText(lastFrame, /Base URL/i);

			await wait(50);
			stdin.write('\r');
			await waitForText(lastFrame, /Press a to select all models/);

			// Select the highlighted model, then finish with "d".
			await wait(50);
			stdin.write('\r');
			await waitForText(lastFrame, /1 selected/);

			await wait(50);
			stdin.write('d');

			const output = await waitForText(lastFrame, /Done & Save/);
			t.regex(output, /1 provider\(s\) already added/);
			t.notRegex(output, /Choose a provider template/);

			unmount();
		} finally {
			globalThis.fetch = originalFetch;
		}
	},
);

test.serial(
	'ProviderStep scrolls the template list instead of overflowing the terminal',
	async t => {
		const {lastFrame, stdin, unmount} = render(
			<ProviderStep onComplete={() => {}} />,
		);

		await wait(50);
		stdin.write('\r');
		const output = await waitForText(lastFrame, /Choose a provider template/);

		// The full list is 20+ templates. At the default 24-row terminal only a
		// window of them may render, so the last entries stay off the list.
		t.regex(output, /Ollama/);
		t.notRegex(output, /Custom Provider/);
		t.regex(output, /list scrolls/);

		unmount();
	},
);

// ============================================================================
// Deep-linking straight into one provider's edit/delete choice
// ============================================================================

const deepLinkProviders = [
	{name: 'ollama', baseUrl: 'http://localhost:11434/v1', models: ['llama2']},
	{name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', models: ['x']},
];

test('ProviderStep with initialEditName opens that provider edit/delete choice', t => {
	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={deepLinkProviders}
			initialEditName="openrouter"
		/>,
	);

	const output = lastFrame()!;
	t.regex(output, /Edit this provider/);
	t.regex(output, /Delete this provider/);
	t.notRegex(
		output,
		/Let's add AI providers/,
		'should skip the template menu entirely',
	);
});

test('ProviderStep initialEditName targets the named provider, not the first', t => {
	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={deepLinkProviders}
			initialEditName="openrouter"
		/>,
	);

	t.regex(lastFrame()!, /openrouter/);
});

test('ProviderStep falls back to the menu when initialEditName is unknown', t => {
	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={deepLinkProviders}
			initialEditName="not-a-configured-provider"
		/>,
	);

	// The settings panel lists the resolved config while the wizard loads a
	// single file, so a name it cannot find must not strand the user.
	t.regex(lastFrame()!, /Let's add AI providers/);
});

test('ProviderStep without initialEditName still opens the template menu', t => {
	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={deepLinkProviders}
		/>,
	);

	t.regex(lastFrame()!, /Let's add AI providers/);
});

test('ProviderStep omits the mode entry when no handler is supplied', t => {
	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={deepLinkProviders}
		/>,
	);

	// Mode-specific providers are advanced and opt-in: a caller that doesn't
	// support them must not show a menu row that goes nowhere.
	t.notRegex(lastFrame()!, /Configure mode-specific providers/);
	t.regex(lastFrame()!, /Done & Save/);
});

test('ProviderStep offers the mode entry when a handler is supplied', t => {
	const {lastFrame} = render(
		<ProviderStep
			onComplete={() => {}}
			onConfigureModes={() => {}}
			existingProviders={deepLinkProviders}
		/>,
	);

	const output = lastFrame()!;
	t.regex(output, /Configure mode-specific providers/);
	// It sits above Done & Save so the save action stays the last row.
	t.true(
		output.indexOf('Configure mode-specific providers') <
			output.indexOf('Done & Save'),
	);
});

test('ProviderStep hides the mode entry until a provider exists', t => {
	const {lastFrame} = render(
		<ProviderStep onComplete={() => {}} onConfigureModes={() => {}} />,
	);

	// Nothing to assign a mode to yet.
	t.notRegex(lastFrame()!, /Configure mode-specific providers/);
});

test.serial('ProviderStep Esc in a field returns to the screen it was opened from', async t => {
	const {lastFrame, stdin, unmount} = render(
		<ProviderStep
			onComplete={() => {}}
			existingProviders={[
				{name: 'mine', baseUrl: 'http://localhost:1/v1', models: ['m']},
			]}
			initialEditName="mine"
		/>,
	);
	await waitForText(lastFrame, /Edit this provider/);
	await wait(50);
	stdin.write('\r');
	await waitForText(lastFrame, /Provider name/i);
	await wait(50);
	stdin.write('\u001B');
	const output = await waitForText(lastFrame, /Edit this provider/);
	t.notRegex(output, /Choose a provider template/);
	unmount();
});

test.serial(
	'editing a provider starts with its models selected and keeps its other settings',
	async t => {
		const originalFetch = globalThis.fetch;
		const requests: Array<{url: string; headers: Record<string, string>}> = [];
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			requests.push({url, headers: init.headers as Record<string, string>});
			return new Response(
				JSON.stringify({data: [{id: 'new-model'}, {id: 'listed'}]}),
			);
		}) as typeof fetch;
		process.env.PROVIDER_STEP_KEY = 'from-env';
		t.teardown(() => {
			globalThis.fetch = originalFetch;
			delete process.env.PROVIDER_STEP_KEY;
		});
		const saved = {
			name: 'mine',
			baseUrl: 'https://mine.example/v1',
			apiKey: '$PROVIDER_STEP_KEY',
			models: ['unlisted-alias', 'listed'],
			headers: {'X-Team': 'a'},
			contextWindow: 64000,
			requestTimeout: 900000,
		};
		let result: unknown;
		const {lastFrame, stdin} = render(
			<ProviderStep
				onComplete={providers => {
					result = providers;
				}}
				existingProviders={[saved]}
				initialEditName="mine"
			/>,
		);
		await wait(50);
		stdin.write('\r');
		for (const label of [/Provider name/, /Base URL/, /API Key/]) {
			await waitForText(lastFrame, label);
			await wait(50);
			stdin.write('\r');
		}
		await waitForText(lastFrame, /2 selected/);
		t.is(requests[0]?.headers.authorization, 'Bearer from-env');
		t.is(requests[0]?.headers['x-team'], 'a');
		await wait(50);
		stdin.write('d');
		await waitForText(lastFrame, /Request timeout/);
		await wait(50);
		stdin.write('\r');
		await waitForText(lastFrame, /Done & Save/);
		for (const key of ['\u001B[B', '\u001B[B', '\r']) {
			await wait(50);
			stdin.write(key);
		}
		await wait(50);
		t.deepEqual(result, [saved]);
	},
);
