import {renderWithTheme as render} from '@/test-utils/render-with-theme';
import test from 'ava';
import React from 'react';
import {defaultTheme, themes} from '@/config/themes';
import {ThemeContext} from '@/hooks/useTheme';
import {TitleShapeContext} from '@/hooks/useTitleShape';
import {TUNE_DEFAULTS} from '@/types/config';
import type {TuneConfig} from '@/types/config';
import {TuneSelector} from './tune-selector';

void React;

console.log('\ntune-selector.spec.tsx');

const mockTheme = {
	currentTheme: defaultTheme,
	colors: themes[defaultTheme].colors,
	setCurrentTheme: () => {},
};

const mockTitleShape = {
	currentTitleShape: 'pill' as const,
	setCurrentTitleShape: () => {},
	commitTitleShape: () => {},
};

function Wrapper({children}: {children: React.ReactNode}) {
	return (
		<ThemeContext.Provider value={mockTheme}>
			<TitleShapeContext.Provider value={mockTitleShape}>
				{children}
			</TitleShapeContext.Provider>
		</ThemeContext.Provider>
	);
}

function renderTuneSelector(
	config: TuneConfig = TUNE_DEFAULTS,
	onSelect = (_c: TuneConfig) => {},
	onCancel = () => {},
) {
	return render(
		<Wrapper>
			<TuneSelector
				currentConfig={config}
				onSelect={onSelect}
				onCancel={onCancel}
			/>
		</Wrapper>,
	);
}

const ENABLED_CONFIG: TuneConfig = {...TUNE_DEFAULTS, enabled: true};

// ============================================================================
// Rendering Tests
// ============================================================================

test('renders without crashing', t => {
	const {unmount} = renderTuneSelector();
	t.notThrows(() => unmount());
});

test('shows Tune title', t => {
	const {lastFrame} = renderTuneSelector();
	const output = lastFrame()!;
	t.true(output.includes('Tune'));
});

test('shows toggle option', t => {
	const {lastFrame} = renderTuneSelector({
		...TUNE_DEFAULTS,
		enabled: false,
	});
	const output = lastFrame()!;
	t.true(output.includes('Disabled'));
});

test('shows Apply & Close option', t => {
	const {lastFrame} = renderTuneSelector();
	const output = lastFrame()!;
	t.true(output.includes('Apply'));
});

test('shows Load Preset option', t => {
	const {lastFrame} = renderTuneSelector();
	const output = lastFrame()!;
	t.true(output.includes('Preset'));
});

// ============================================================================
// Enabled State — shows all config options
// ============================================================================

test('shows Tool Profile when enabled', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.true(output.includes('Tool Profile'));
});

test('shows Aggressive Compact when enabled', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.true(output.includes('Aggressive Compact'));
});

test('shows Native Tool Calling when enabled', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.true(output.includes('Native Tool Calling'));
});

test('shows Model Parameters when enabled', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.true(output.includes('Model Parameters'));
});

// ============================================================================
// Disabled State — hides config options
// ============================================================================

test('hides Tool Profile when disabled', t => {
	const {lastFrame} = renderTuneSelector({...TUNE_DEFAULTS, enabled: false});
	const output = lastFrame()!;
	t.false(output.includes('Tool Profile'));
});

test('hides Aggressive Compact when disabled', t => {
	const {lastFrame} = renderTuneSelector({...TUNE_DEFAULTS, enabled: false});
	const output = lastFrame()!;
	t.false(output.includes('Aggressive Compact'));
});

test('hides Native Tool Calling when disabled', t => {
	const {lastFrame} = renderTuneSelector({...TUNE_DEFAULTS, enabled: false});
	const output = lastFrame()!;
	t.false(output.includes('Native Tool Calling'));
});

test('hides Model Parameters when disabled', t => {
	const {lastFrame} = renderTuneSelector({...TUNE_DEFAULTS, enabled: false});
	const output = lastFrame()!;
	t.false(output.includes('Model Parameters'));
});

// ============================================================================
// Display Values
// ============================================================================

test('shows current tool profile name', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, toolProfile: 'minimal'};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.true(output.includes('minimal'));
});

test('shows Aggressive Compact OFF by default', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.regex(output, /Aggressive Compact.*OFF/);
});

test('shows Aggressive Compact ON when enabled', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, aggressiveCompact: true};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.regex(output, /Aggressive Compact.*ON/);
});

test('shows Native Tool Calling ON by default', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.regex(output, /Native Tool Calling.*ON/);
});

test('shows Native Tool Calling OFF with XML fallback (legacy disableNativeTools)', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, disableNativeTools: true};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.regex(output, /Native Tool Calling.*OFF/);
	t.true(output.includes('XML fallback'));
});

test('shows Native Tool Calling OFF with XML fallback (toolMode)', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, toolMode: 'xml'};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.regex(output, /Native Tool Calling.*OFF/);
	t.true(output.includes('XML fallback'));
});

test('shows Native Tool Calling OFF with JSON fallback', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, toolMode: 'json'};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.regex(output, /Native Tool Calling.*OFF/);
	t.true(output.includes('JSON fallback'));
});

test('toolMode takes precedence over legacy disableNativeTools', t => {
	const config: TuneConfig = {
		...ENABLED_CONFIG,
		disableNativeTools: true,
		toolMode: 'json',
	};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.true(output.includes('JSON fallback'));
});

test('shows Model Parameters defaults when unconfigured', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.regex(output, /Model Parameters.*defaults/);
});

test('shows Model Parameters configured when set', t => {
	const config: TuneConfig = {
		...ENABLED_CONFIG,
		modelParameters: {temperature: 0.5},
	};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.regex(output, /Model Parameters.*configured/);
});

// ============================================================================
// Toggle labels
// ============================================================================

test('shows Tune - Disabled when disabled', t => {
	const {lastFrame} = renderTuneSelector({...TUNE_DEFAULTS, enabled: false});
	const output = lastFrame()!;
	t.true(output.includes('Tune - Disabled'));
});

test('shows Tune - Enabled when enabled', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.true(output.includes('Tune - Enabled'));
});

// ============================================================================
// Nano profile + Include AGENTS.md toggle
// ============================================================================

test('shows nano profile name when selected', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, toolProfile: 'nano'};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.true(output.includes('nano'));
});

test('shows Include AGENTS.md option when enabled', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.true(output.includes('Include AGENTS.md'));
});

test('Include AGENTS.md defaults ON for non-nano profiles', t => {
	const {lastFrame} = renderTuneSelector(ENABLED_CONFIG);
	const output = lastFrame()!;
	t.regex(output, /Include AGENTS\.md.*ON/);
});

test('Include AGENTS.md defaults OFF for nano profile', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, toolProfile: 'nano'};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.regex(output, /Include AGENTS\.md.*OFF/);
});

test('Include AGENTS.md defaults OFF when auto resolves to nano for the model', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, toolProfile: 'auto'};
	const {lastFrame} = render(
		<Wrapper>
			<TuneSelector
				currentConfig={config}
				currentModel="llama3.2:1b"
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		</Wrapper>,
	);
	t.regex(lastFrame()!, /Include AGENTS\.md.*OFF/);
});

test('Include AGENTS.md defaults ON when auto resolves to full for the model', t => {
	const config: TuneConfig = {...ENABLED_CONFIG, toolProfile: 'auto'};
	const {lastFrame} = render(
		<Wrapper>
			<TuneSelector
				currentConfig={config}
				currentModel="gpt-5"
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		</Wrapper>,
	);
	t.regex(lastFrame()!, /Include AGENTS\.md.*ON/);
});

test('Include AGENTS.md respects explicit override (false beats nano default-on)', t => {
	const config: TuneConfig = {
		...ENABLED_CONFIG,
		toolProfile: 'minimal',
		includeAgentsMd: false,
	};
	const {lastFrame} = renderTuneSelector(config);
	const output = lastFrame()!;
	t.regex(output, /Include AGENTS\.md.*OFF/);
});

const press = async (
	stdin: {write: (data: string) => void},
	...keys: string[]
) => {
	for (const key of keys) {
		stdin.write(key);
		await new Promise(resolve => setTimeout(resolve, 80));
	}
};

for (const [label, downs] of [
	['Load Preset', 1],
	['Tool Profile', 2],
] as const) {
	test(`Esc in ${label} goes back instead of closing the dialog`, async t => {
		let cancelled = 0;
		const {stdin, lastFrame, unmount} = renderTuneSelector(
			ENABLED_CONFIG,
			() => {},
			() => {
				cancelled++;
			},
		);
		await press(stdin, ...Array<string>(downs).fill('\u001B[B'), '\r');
		t.false(lastFrame()!.includes('Apply & Close'));
		await press(stdin, '\u001B');
		t.is(cancelled, 0);
		t.true(lastFrame()!.includes('Apply & Close'));
		await press(stdin, '\u001B');
		t.is(cancelled, 1);
		unmount();
	});
}
