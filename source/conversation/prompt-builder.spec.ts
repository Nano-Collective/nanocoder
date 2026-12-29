import test from 'ava';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {fileURLToPath} from 'url';
import {resetPreferencesCache} from '@/config/preferences';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {setMessageQueueSink} from '@/utils/message-queue-core';
import {
	buildSystemPrompt,
	getLastBuiltPrompt,
	resetSectionCache,
	setLastBuiltPrompt,
	shouldIncludeAgentsMd,
} from './prompt-builder.js';
import {clearAppConfig, getAppConfig} from '@/config/index';
import type {SystemPromptConfig, TuneConfig} from '@/types/config';
import {TUNE_DEFAULTS} from '@/types/config';

console.log('\nprompt-builder.spec.ts');

// Reset section cache between tests to ensure clean state
// These cover the per-mode prompt, which only exists with promptLanes off.
test.beforeEach(() => {
	resetSectionCache();
	getAppConfig().promptLanes = false;
});

test.afterEach.always(() => {
	clearAppConfig();
});

const ALL_TOOLS = [
	'read_file', 'string_replace', 'write_file', 'find_files',
	'search_file_contents', 'execute_bash', 'list_directory',
	'delete_file', 'move_file', 'copy_file', 'create_directory',
	'git_status', 'git_diff', 'git_log', 'git_add', 'git_commit',
	'git_push', 'git_pull', 'git_branch', 'git_stash', 'git_reset', 'git_pr',
	'create_task', 'list_tasks', 'update_task', 'delete_task',
	'ask_user', 'web_search', 'fetch_url', 'lsp_get_diagnostics',
];

const TUNE_MINIMAL: TuneConfig = {
	enabled: true,
	toolProfile: 'minimal',
	aggressiveCompact: false,
};

const TUNE_FULL: TuneConfig = {
	enabled: true,
	toolProfile: 'full',
	aggressiveCompact: false,
};

const TUNE_NANO: TuneConfig = {
	enabled: true,
	toolProfile: 'nano',
	aggressiveCompact: true,
};

const NANO_TOOLS = [
	'read_file',
	'string_replace',
	'write_file',
	'execute_bash',
	'search_file_contents',
];

// ============================================================================
// buildSystemPrompt — identity and core principles always present
// ============================================================================

test('buildSystemPrompt - always includes identity section', t => {
	const result = buildSystemPrompt('normal', undefined, ALL_TOOLS);
	t.true(result.includes('Nanocoder'));
	t.true(result.includes('NEVER assist with malicious'));
});

test('buildSystemPrompt - always includes core principles', t => {
	const result = buildSystemPrompt('normal', undefined, ALL_TOOLS);
	t.true(result.includes('CORE PRINCIPLES'));
	t.true(result.includes('Technical accuracy'));
});

test('buildSystemPrompt - always includes system information', t => {
	const result = buildSystemPrompt('normal', undefined, ALL_TOOLS);
	t.true(result.includes('SYSTEM INFORMATION'));
	t.true(result.includes('Operating System:'));
	t.true(result.includes('Current Date:'));
});

function withPlatformAndEnv(
	platform: NodeJS.Platform,
	env: Record<string, string | undefined>,
	fn: () => void,
) {
	const originalPlatform = process.platform;
	const originalEnv: Record<string, string | undefined> = {};
	for (const key of Object.keys(env)) originalEnv[key] = process.env[key];
	Object.defineProperty(process, 'platform', {value: platform, configurable: true});
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		fn();
	} finally {
		Object.defineProperty(process, 'platform', {
			value: originalPlatform,
			configurable: true,
		});
		for (const [key, value] of Object.entries(originalEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test.serial('buildSystemPrompt - reports ComSpec as the shell on Windows even when SHELL is set', t => {
	withPlatformAndEnv(
		'win32',
		{SHELL: '/usr/bin/bash', ComSpec: 'C:\\Windows\\system32\\cmd.exe'},
		() => {
			const result = buildSystemPrompt('normal', undefined, ALL_TOOLS);
			t.true(result.includes('Default Shell: C:\\Windows\\system32\\cmd.exe'));
			t.false(result.includes('Default Shell: /usr/bin/bash'));
		},
	);
});

test.serial('buildSystemPrompt - falls back to cmd.exe on Windows without ComSpec', t => {
	withPlatformAndEnv(
		'win32',
		{SHELL: '/usr/bin/bash', ComSpec: undefined, COMSPEC: undefined},
		() => {
			const result = buildSystemPrompt('normal', undefined, ALL_TOOLS);
			t.true(result.includes('Default Shell: cmd.exe'));
		},
	);
});

test.serial('buildSystemPrompt - uses SHELL on non-Windows platforms', t => {
	withPlatformAndEnv('linux', {SHELL: '/usr/bin/fish'}, () => {
		const result = buildSystemPrompt('normal', undefined, ALL_TOOLS);
		t.true(result.includes('Default Shell: /usr/bin/fish'));
	});
});

// ============================================================================
// buildSystemPrompt — mode-specific task approach
// ============================================================================

test('buildSystemPrompt - normal mode includes standard task approach', t => {
	const result = buildSystemPrompt('normal', undefined, ALL_TOOLS);
	t.true(result.includes('TASK APPROACH'));
	t.true(result.includes('Simple tasks'));
	t.true(result.includes('Complex tasks'));
});

test('buildSystemPrompt - auto-accept mode includes autonomous approach', t => {
	const result = buildSystemPrompt('auto-accept', undefined, ALL_TOOLS);
	t.true(result.includes('Work autonomously'));
});

test('buildSystemPrompt - plan mode includes planning approach', t => {
	const result = buildSystemPrompt('plan', undefined, [...ALL_TOOLS, 'write_plan']);
	t.true(result.includes('PLANNING MODE'));
	t.true(result.includes('Do NOT make project changes'));
	t.true(result.includes('structured plan'));
	t.true(result.includes('write_plan'));
});

test('buildSystemPrompt - plan mode omits artifact instructions when write_plan is unavailable', t => {
	const result = buildSystemPrompt('plan', undefined, ALL_TOOLS);

	t.true(result.includes('Do NOT make changes'));
	t.false(result.includes('write_plan'));
});

test('buildSystemPrompt - scheduler mode includes scheduler approach', t => {
	const result = buildSystemPrompt('scheduler', undefined, ALL_TOOLS);
	t.true(result.includes('scheduled task autonomously'));
});

// ============================================================================
// buildSystemPrompt — tool-based section inclusion
// ============================================================================

test('buildSystemPrompt - includes file operations when edit tools available', t => {
	const result = buildSystemPrompt('normal', undefined, ['read_file', 'string_replace']);
	t.true(result.includes('FILE OPERATIONS'));
});

test('buildSystemPrompt - excludes file operations when no edit tools', t => {
	const result = buildSystemPrompt('normal', undefined, ['read_file', 'find_files']);
	t.false(result.includes('FILE OPERATIONS'));
});

test('buildSystemPrompt - includes git section when git tools available', t => {
	const result = buildSystemPrompt('normal', undefined, ['git_status', 'git_diff']);
	t.true(result.includes('GIT'));
});

test('buildSystemPrompt - excludes git section when no git tools', t => {
	const result = buildSystemPrompt('normal', undefined, ['read_file', 'execute_bash']);
	t.false(result.includes('## GIT'));
});

test('buildSystemPrompt - includes task management when write_tasks available', t => {
	const result = buildSystemPrompt('normal', undefined, ['write_tasks']);
	t.true(result.includes('TASK MANAGEMENT'));
});

test('buildSystemPrompt - requires a truthful walkthrough when the tool is available', t => {
	const result = buildSystemPrompt('normal', undefined, [
		'write_tasks',
		'write_walkthrough',
	]);

	t.true(result.includes('write_walkthrough'));
	t.true(result.includes('Only report tests you actually ran'));
});

test('buildSystemPrompt - excludes task management in plan mode', t => {
	const result = buildSystemPrompt('plan', undefined, ['write_tasks', 'read_file']);
	t.false(result.includes('TASK MANAGEMENT'));
});

test('buildSystemPrompt - includes web tools when web_search available', t => {
	const result = buildSystemPrompt('normal', undefined, ['web_search']);
	t.true(result.includes('WEB ACCESS'));
});

test('buildSystemPrompt - includes browser instructions only when the tool is available', t => {
	const withBrowser = buildSystemPrompt('normal', undefined, ['browser']);
	const without = buildSystemPrompt('normal', undefined, ['read_file']);
	t.true(withBrowser.includes('BROWSER'));
	t.false(without.includes('## BROWSER'));
});

test('buildSystemPrompt - includes diagnostics when lsp available', t => {
	const result = buildSystemPrompt('normal', undefined, ['lsp_get_diagnostics']);
	t.true(result.includes('DIAGNOSTICS'));
});

test('buildSystemPrompt - includes asking questions when ask_user available', t => {
	const result = buildSystemPrompt('normal', undefined, ['ask_user']);
	t.true(result.includes('ASKING QUESTIONS'));
});

test('buildSystemPrompt - includes native tool preference when bash + search tools', t => {
	const result = buildSystemPrompt('normal', undefined, ['execute_bash', 'find_files', 'search_file_contents']);
	t.true(result.includes('TOOL SELECTION'));
	t.true(result.includes('Anti-patterns'));
});

test('buildSystemPrompt - excludes native tool preference when no search tools', t => {
	// Only read_file as exploration tool — not enough for anti-pattern guidance
	const result = buildSystemPrompt('normal', undefined, ['execute_bash', 'read_file']);
	t.false(result.includes('Anti-patterns'));
});

// ============================================================================
// buildSystemPrompt — plan mode specifics
// ============================================================================

test('buildSystemPrompt - plan mode uses readonly git section', t => {
	const result = buildSystemPrompt('plan', undefined, ['git_status', 'git_diff', 'git_log']);
	t.true(result.includes('GIT'));
	t.true(result.includes('understand the current state'));
	t.false(result.includes('Reserve bash'));
});

test('buildSystemPrompt - plan mode uses readonly diagnostics', t => {
	const result = buildSystemPrompt('plan', undefined, ['lsp_get_diagnostics']);
	t.true(result.includes('DIAGNOSTICS'));
	t.true(result.includes('existing errors'));
	t.false(result.includes('Fix diagnostics issues you introduce'));
});

test('buildSystemPrompt - plan mode excludes coding practices', t => {
	const result = buildSystemPrompt('plan', undefined, ALL_TOOLS);
	t.false(result.includes('CODING PRACTICES'));
});

test('buildSystemPrompt - plan mode excludes constraints', t => {
	const result = buildSystemPrompt('plan', undefined, ALL_TOOLS);
	t.false(result.includes('## CONSTRAINTS'));
});

test('buildSystemPrompt - plan mode uses plan-specific asking-questions section', t => {
	const result = buildSystemPrompt('plan', undefined, ['ask_user']);
	// Plan mode section includes "Ask before you explore" instruction
	t.true(result.includes('Ask before you explore'));
	t.true(result.includes('ASKING QUESTIONS'));
});

test('buildSystemPrompt - normal mode uses standard asking-questions section', t => {
	const result = buildSystemPrompt('normal', undefined, ['ask_user']);
	t.true(result.includes('ASKING QUESTIONS'));
	// Normal mode does NOT include the plan-specific pre-flight instruction
	t.false(result.includes('Ask before you explore'));
});

// ============================================================================
// buildSystemPrompt — single-tool enforcement
// ============================================================================

test('buildSystemPrompt - minimal profile appends single-tool instruction', t => {
	const result = buildSystemPrompt('normal', TUNE_MINIMAL, ['read_file', 'write_file', 'string_replace', 'execute_bash', 'find_files', 'search_file_contents', 'list_directory']);
	t.true(result.includes('Call exactly ONE tool per response'));
});

test('buildSystemPrompt - full profile does not append single-tool instruction', t => {
	const result = buildSystemPrompt('normal', TUNE_FULL, ALL_TOOLS);
	t.false(result.includes('Call exactly ONE tool per response'));
});

test('buildSystemPrompt - disabled tune does not append single-tool instruction', t => {
	const result = buildSystemPrompt('normal', TUNE_DEFAULTS, ALL_TOOLS);
	t.false(result.includes('Call exactly ONE tool per response'));
});

// ============================================================================
// buildSystemPrompt — XML fallback
// ============================================================================

test('buildSystemPrompt - native mode uses standard tool rules', t => {
	const result = buildSystemPrompt('normal', undefined, ALL_TOOLS, false);
	t.true(result.includes('TOOL USE'));
	t.false(result.includes('does not support native tool calling'));
});

test('buildSystemPrompt - XML fallback uses XML tool rules', t => {
	const result = buildSystemPrompt('normal', undefined, ALL_TOOLS, true);
	t.true(result.includes('does not support native tool calling'));
	t.true(result.includes('<tool_name>'));
	t.true(result.includes('<param1>value1</param1>'));
});

// ============================================================================
// getLastBuiltPrompt
// ============================================================================

test('getLastBuiltPrompt - returns fallback before any build', t => {
	const result = getLastBuiltPrompt();
	t.true(result.includes('Nanocoder'));
});

test('getLastBuiltPrompt - returns last built prompt after build', t => {
	buildSystemPrompt('normal', undefined, ALL_TOOLS);
	const result = getLastBuiltPrompt();
	t.true(result.includes('CORE PRINCIPLES'));
	t.true(result.includes('TASK APPROACH'));
});

// ============================================================================
// buildSystemPrompt — prompt size varies by config
// ============================================================================

test('buildSystemPrompt - minimal profile produces smaller prompt than full', t => {
	const fullPrompt = buildSystemPrompt('normal', TUNE_FULL, ALL_TOOLS);
	const minimalPrompt = buildSystemPrompt('normal', TUNE_MINIMAL, ['read_file', 'write_file', 'string_replace', 'execute_bash', 'find_files', 'search_file_contents', 'list_directory']);
	t.true(minimalPrompt.length < fullPrompt.length);
});

test('buildSystemPrompt - plan mode excludes coding practices and constraints (reducing size vs full normal)', t => {
	// Plan mode drops CODING PRACTICES (~595B) and CONSTRAINTS (~560B)
	// compared to normal mode — verify those heavyweight sections are absent.
	const planPrompt = buildSystemPrompt('plan', undefined, ALL_TOOLS);
	t.false(planPrompt.includes('CODING PRACTICES'));
	t.false(planPrompt.includes('## CONSTRAINTS'));
	// Normal mode includes both
	const normalPrompt = buildSystemPrompt('normal', undefined, ALL_TOOLS);
	t.true(normalPrompt.includes('CODING PRACTICES'));
	t.true(normalPrompt.includes('## CONSTRAINTS'));
});

// ============================================================================
// setLastBuiltPrompt — cache override for post-processing
// ============================================================================

test('setLastBuiltPrompt - overrides the cached prompt', t => {
	buildSystemPrompt('normal', undefined, ALL_TOOLS);
	const before = getLastBuiltPrompt();

	const augmented = before + '\n\n## EXTRA TOOL DEFINITIONS\n...lots of XML...';
	setLastBuiltPrompt(augmented);

	const after = getLastBuiltPrompt();
	t.is(after, augmented);
	t.true(after.length > before.length);
});

test('buildSystemPrompt - XML fallback prompt differs from native prompt', t => {
	const nativePrompt = buildSystemPrompt('normal', undefined, ALL_TOOLS, false);
	const xmlPrompt = buildSystemPrompt('normal', undefined, ALL_TOOLS, true);

	// They should differ — XML version has different tool rules section
	t.not(nativePrompt, xmlPrompt);
	// XML version includes XML format instructions
	t.true(xmlPrompt.includes('does not support native tool calling'));
	t.false(nativePrompt.includes('does not support native tool calling'));
});

// ============================================================================
// buildSystemPrompt — nano profile
// ============================================================================

test('buildSystemPrompt - nano profile drops core principles', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.false(result.includes('CORE PRINCIPLES'));
});

test('buildSystemPrompt - nano profile drops coding practices', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.false(result.includes('CODING PRACTICES'));
});

test('buildSystemPrompt - nano profile uses slim system info', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.false(result.includes('SYSTEM INFORMATION'));
	t.true(result.includes('## SYSTEM'));
	t.true(result.includes('CWD:'));
	t.true(result.includes('Date:'));
});

test('buildSystemPrompt - nano profile uses shortened task approach', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.true(result.includes('TASK APPROACH'));
	// Standard task approach phrasing should not appear
	t.false(result.includes('Simple tasks'));
	t.false(result.includes('Complex tasks'));
});

test('buildSystemPrompt - nano architect mode renders its heading without replacement characters', t => {
	const result = buildSystemPrompt('architect', TUNE_NANO, NANO_TOOLS);
	t.true(result.includes('## TASK APPROACH — ARCHITECT MODE'));
	t.false(result.includes('�'));
});

test('markdown read as UTF-8 - prompt sections and built-in subagents are valid UTF-8', t => {
	const decoder = new TextDecoder('utf-8', {fatal: true});
	const directories = [
		['prompts/sections', '../app/prompts/sections/'],
		['subagents/built-in', '../subagents/built-in/'],
	] as const;
	for (const [label, relativePath] of directories) {
		const directory = fileURLToPath(new URL(relativePath, import.meta.url));
		const files = readdirSync(directory).filter(name => name.endsWith('.md'));
		t.true(files.length > 0, `${label} has no markdown files`);
		for (const name of files) {
			t.notThrows(
				() => decoder.decode(readFileSync(join(directory, name))),
				`${label}/${name} contains an invalid UTF-8 byte sequence`,
			);
		}
	}
});

test('buildSystemPrompt - nano profile uses shortened file editing', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.true(result.includes('FILE OPERATIONS'));
	// Long-form file-editing.md content should be absent
	t.false(result.includes('Edit workflow'));
});

test('buildSystemPrompt - nano profile uses shortened constraints', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.true(result.includes('CONSTRAINTS'));
	// Long-form constraints content should be absent
	t.false(result.includes('Account for auto-formatting'));
});

test('buildSystemPrompt - nano profile enforces single-tool', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.true(result.includes('Call exactly ONE tool per response'));
});

test('buildSystemPrompt - nano profile produces smaller prompt than minimal', t => {
	const minimalPrompt = buildSystemPrompt(
		'normal',
		TUNE_MINIMAL,
		[
			'read_file',
			'write_file',
			'string_replace',
			'execute_bash',
			'find_files',
			'search_file_contents',
			'list_directory',
		],
	);
	const nanoPrompt = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.true(nanoPrompt.length < minimalPrompt.length);
});

test('buildSystemPrompt - nano profile excludes native-tool-preference', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.false(result.includes('Anti-patterns'));
});

// ============================================================================
// buildSystemPrompt — includeAgentsMd flag
// ============================================================================

test('buildSystemPrompt - nano omits AGENTS.md by default', t => {
	const result = buildSystemPrompt('normal', TUNE_NANO, NANO_TOOLS);
	t.false(result.includes('Additional Context'));
});

test('buildSystemPrompt - nano with includeAgentsMd=true appends AGENTS.md when present', t => {
	// This test only meaningfully runs from a directory containing AGENTS.md
	// (the project root does). When AGENTS.md is absent it becomes a no-op
	// and the assertion is skipped.
	const hasAgents = existsSync(join(process.cwd(), 'AGENTS.md'));
	const tune: TuneConfig = {...TUNE_NANO, includeAgentsMd: true};
	const result = buildSystemPrompt('normal', tune, NANO_TOOLS);
	if (hasAgents) {
		t.true(result.includes('Additional Context'));
	} else {
		t.pass('AGENTS.md not present in cwd; skipped append assertion');
	}
});

test('buildSystemPrompt - non-nano with includeAgentsMd=false omits AGENTS.md', t => {
	const tune: TuneConfig = {
		enabled: true,
		toolProfile: 'minimal',
		aggressiveCompact: false,
		includeAgentsMd: false,
	};
	const result = buildSystemPrompt('normal', tune, NANO_TOOLS);
	t.false(result.includes('Additional Context'));
});

// ============================================================================
// shouldIncludeAgentsMd: gating shared with every conversation frontend
// ============================================================================

test('shouldIncludeAgentsMd - includeAgentsMd=false disables every layer', t => {
	t.false(
		shouldIncludeAgentsMd({...TUNE_DEFAULTS, includeAgentsMd: false}, 'gpt-4o'),
	);
});

test('shouldIncludeAgentsMd - nano profile is off by default', t => {
	t.false(shouldIncludeAgentsMd(TUNE_NANO, 'gpt-4o'));
});

test('shouldIncludeAgentsMd - auto resolves to nano and is off', t => {
	t.false(
		shouldIncludeAgentsMd(
			{...TUNE_DEFAULTS, toolProfile: 'auto'},
			'llama3.2:1b',
		),
	);
});

test('shouldIncludeAgentsMd - auto resolving to full keeps AGENTS.md', t => {
	t.true(
		shouldIncludeAgentsMd({...TUNE_DEFAULTS, toolProfile: 'auto'}, 'gpt-4o'),
	);
});

test('shouldIncludeAgentsMd - a resolved replace override disables AGENTS.md', t => {
	t.false(
		shouldIncludeAgentsMd(TUNE_DEFAULTS, 'gpt-4o', {
			mode: 'replace',
			content: 'custom prompt',
		}),
	);
});

test('shouldIncludeAgentsMd - append override keeps AGENTS.md', t => {
	t.true(
		shouldIncludeAgentsMd(TUNE_DEFAULTS, 'gpt-4o', {
			mode: 'append',
			content: 'custom prompt',
		}),
	);
});

test('shouldIncludeAgentsMd - an unreadable replace file falls back to AGENTS.md', t => {
	t.true(
		shouldIncludeAgentsMd(TUNE_DEFAULTS, 'gpt-4o', {
			mode: 'replace',
			file: join(tmpdir(), 'nanocoder-missing-system-prompt.md'),
		}),
	);
});

test('shouldIncludeAgentsMd - an empty replace content falls back to AGENTS.md', t => {
	t.true(
		shouldIncludeAgentsMd(TUNE_DEFAULTS, 'gpt-4o', {
			mode: 'replace',
			content: '',
		}),
	);
});

// ============================================================================
// buildSystemPrompt — ACP session working directory (#1707)
// ============================================================================

test('buildSystemPrompt - reports the session cwd inside a session scope', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-prompt-cwd-'));
	try {
		const result = runInSessionContext(createSessionContext(dir), () =>
			buildSystemPrompt('normal', TUNE_DEFAULTS, NANO_TOOLS),
		);
		t.true(result.includes(`Current Working Directory: ${dir}`));
		t.false(result.includes(`Current Working Directory: ${process.cwd()}`));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('buildSystemPrompt - appends the session project AGENTS.md inside a session scope', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-prompt-agents-'));
	try {
		writeFileSync(join(dir, 'AGENTS.md'), 'SESSION PROJECT GUIDANCE');
		const tune: TuneConfig = {...TUNE_NANO, includeAgentsMd: true};
		const result = runInSessionContext(createSessionContext(dir), () =>
			buildSystemPrompt('normal', tune, NANO_TOOLS),
		);
		t.true(result.includes('SESSION PROJECT GUIDANCE'));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

// ============================================================================
// buildSystemPrompt — @path imports in project instruction files
// ============================================================================

test('buildSystemPrompt - inlines @path imports from AGENTS.md', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-prompt-imports-'));
	try {
		mkdirSync(join(dir, 'docs'), {recursive: true});
		writeFileSync(join(dir, 'docs', 'testing.md'), 'IMPORTED GUIDANCE');
		writeFileSync(join(dir, 'AGENTS.md'), '# Rules\n@docs/testing.md');
		const tune: TuneConfig = {...TUNE_NANO, includeAgentsMd: true};
		const result = runInSessionContext(createSessionContext(dir), () =>
			buildSystemPrompt('normal', tune, NANO_TOOLS),
		);
		t.true(result.includes('IMPORTED GUIDANCE'));
		t.false(result.includes('@docs/testing.md'));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

// ============================================================================
// buildSystemPrompt — project instruction file fallbacks (#2265)
// ============================================================================

test('buildSystemPrompt - falls back to CLAUDE.md when AGENTS.md is absent', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-prompt-fallback-'));
	try {
		writeFileSync(join(dir, 'CLAUDE.md'), 'CLAUDE PROJECT RULES');
		const result = runInSessionContext(createSessionContext(dir), () =>
			buildSystemPrompt('normal', {...TUNE_NANO, includeAgentsMd: true}, NANO_TOOLS),
		);
		t.true(result.includes('CLAUDE PROJECT RULES'));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial(
	'buildSystemPrompt - reports an unresolved AGENTS.md import once',
	t => {
		const dir = mkdtempSync(join(tmpdir(), 'nc-prompt-imports-'));
		const warnings: string[] = [];
		setMessageQueueSink((type, message) => {
			if (type === 'warning') warnings.push(message);
		});
		try {
			writeFileSync(join(dir, 'AGENTS.md'), '# Rules\n@docs/missing.md');
			const tune: TuneConfig = {...TUNE_NANO, includeAgentsMd: true};
			runInSessionContext(createSessionContext(dir), () => {
				buildSystemPrompt('normal', tune, NANO_TOOLS);
				buildSystemPrompt('normal', tune, NANO_TOOLS);
			});
			t.is(warnings.length, 1);
			t.true(warnings[0]?.includes('@docs/missing.md') ?? false);
		} finally {
			setMessageQueueSink(null);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test('buildSystemPrompt - AGENTS.md still wins over fallback files', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-prompt-precedence-'));
	try {
		writeFileSync(join(dir, 'AGENTS.md'), 'AGENTS PROJECT RULES');
		writeFileSync(join(dir, 'CLAUDE.md'), 'CLAUDE PROJECT RULES');
		const result = runInSessionContext(createSessionContext(dir), () =>
			buildSystemPrompt('normal', {...TUNE_NANO, includeAgentsMd: true}, NANO_TOOLS),
		);
		t.true(result.includes('AGENTS PROJECT RULES'));
		t.false(result.includes('CLAUDE PROJECT RULES'));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('buildSystemPrompt - includeAgentsMd=false disables fallback files too', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-prompt-disabled-'));
	try {
		writeFileSync(join(dir, 'CLAUDE.md'), 'CLAUDE PROJECT RULES');
		const result = runInSessionContext(createSessionContext(dir), () =>
			buildSystemPrompt('normal', {...TUNE_NANO, includeAgentsMd: false}, NANO_TOOLS),
		);
		t.false(result.includes('CLAUDE PROJECT RULES'));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('buildSystemPrompt - inlines @path imports from a fallback file', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-prompt-fallback-imports-'));
	try {
		mkdirSync(join(dir, 'docs'), {recursive: true});
		writeFileSync(join(dir, 'docs', 'testing.md'), 'FALLBACK IMPORTED GUIDANCE');
		writeFileSync(join(dir, 'CLAUDE.md'), '# Rules\n@docs/testing.md');
		const result = runInSessionContext(createSessionContext(dir), () =>
			buildSystemPrompt(
				'normal',
				{...TUNE_NANO, includeAgentsMd: true},
				NANO_TOOLS,
			),
		);
		t.true(result.includes('FALLBACK IMPORTED GUIDANCE'));
		t.false(result.includes('@docs/testing.md'));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

// ============================================================================
// buildSystemPrompt — systemPrompt override (replace / append, content / file)
// ============================================================================

test('buildSystemPrompt - systemPrompt replace with content drops built-in sections', t => {
	const override: SystemPromptConfig = {
		mode: 'replace',
		content: 'You are a tiny CPU-bound model. Be concise.',
	};
	const result = buildSystemPrompt(
		'normal',
		undefined,
		ALL_TOOLS,
		false,
		override,
	);
	t.is(result, 'You are a tiny CPU-bound model. Be concise.');
	t.false(result.includes('CORE PRINCIPLES'));
	t.false(result.includes('TASK APPROACH'));
});

test('buildSystemPrompt - systemPrompt defaults to replace mode when mode omitted', t => {
	const override: SystemPromptConfig = {
		content: 'Custom prompt only.',
	};
	const result = buildSystemPrompt(
		'normal',
		undefined,
		ALL_TOOLS,
		false,
		override,
	);
	t.is(result, 'Custom prompt only.');
});

test('buildSystemPrompt - systemPrompt append keeps built-in prompt and adds override', t => {
	const override: SystemPromptConfig = {
		mode: 'append',
		content: '## EXTRA RULES\nAlways respond in haiku.',
	};
	const result = buildSystemPrompt(
		'normal',
		undefined,
		ALL_TOOLS,
		false,
		override,
	);
	t.true(result.includes('CORE PRINCIPLES'));
	t.true(result.endsWith('## EXTRA RULES\nAlways respond in haiku.'));
});

test('buildSystemPrompt - systemPrompt loads content from a file path', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-prompt-'));
	const filePath = join(dir, 'prompt.md');
	const expected = 'Prompt loaded from disk.';
	writeFileSync(filePath, expected, 'utf-8');

	try {
		const override: SystemPromptConfig = {mode: 'replace', file: filePath};
		const result = buildSystemPrompt(
			'normal',
			undefined,
			ALL_TOOLS,
			false,
			override,
		);
		t.is(result.trim(), expected);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('buildSystemPrompt - systemPrompt content wins when both content and file given', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-prompt-'));
	const filePath = join(dir, 'prompt.md');
	writeFileSync(filePath, 'from file', 'utf-8');

	try {
		const override: SystemPromptConfig = {
			mode: 'replace',
			content: 'from content',
			file: filePath,
		};
		const result = buildSystemPrompt(
			'normal',
			undefined,
			ALL_TOOLS,
			false,
			override,
		);
		t.is(result, 'from content');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('buildSystemPrompt - missing systemPrompt file falls back to built-in prompt', t => {
	const override: SystemPromptConfig = {
		mode: 'replace',
		file: join(tmpdir(), 'nanocoder-this-file-does-not-exist.md'),
	};
	const result = buildSystemPrompt(
		'normal',
		undefined,
		ALL_TOOLS,
		false,
		override,
	);
	t.true(result.includes('CORE PRINCIPLES'));
});

test('buildSystemPrompt - empty systemPrompt override (no content/file) is ignored', t => {
	const override: SystemPromptConfig = {mode: 'replace'};
	const result = buildSystemPrompt(
		'normal',
		undefined,
		ALL_TOOLS,
		false,
		override,
	);
	t.true(result.includes('CORE PRINCIPLES'));
});

test('buildSystemPrompt - replace systemPrompt updates getLastBuiltPrompt cache', t => {
	const override: SystemPromptConfig = {
		mode: 'replace',
		content: 'cached override prompt',
	};
	buildSystemPrompt('normal', undefined, ALL_TOOLS, false, override);
	t.is(getLastBuiltPrompt(), 'cached override prompt');
});

// ============================================================================
// Professional tone
// ============================================================================

test('professional tone section is omitted when the flag is off', t => {
	const result = buildSystemPrompt(
		'normal',
		undefined,
		ALL_TOOLS,
		false,
		undefined,
		undefined,
		false,
	);
	t.false(result.includes('## TONE'));
});

test('professional tone section is included when the flag is on', t => {
	const result = buildSystemPrompt(
		'normal',
		undefined,
		ALL_TOOLS,
		false,
		undefined,
		undefined,
		true,
	);
	t.true(result.includes('## TONE'));
	t.true(result.includes('professional tone'));
	// Placed before the system info block so it stays close to the end.
	t.true(result.indexOf('## TONE') < result.indexOf('SYSTEM INFORMATION'));
});

/**
 * Build a prompt with `professionalTone` left to its default by pointing the
 * preferences loader at a throwaway config dir. Covers the fallback used by
 * every caller that doesn't pass the flag explicitly (plain shell, ACP,
 * headless runs).
 */
function buildWithProfessionalTone(enabled: boolean): string {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-tone-'));
	const previousDir = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = dir;
	resetPreferencesCache();
	writeFileSync(
		join(dir, 'nanocoder-preferences.json'),
		JSON.stringify({professionalTone: enabled}),
		'utf-8',
	);
	try {
		return buildSystemPrompt('normal', undefined, ALL_TOOLS);
	} finally {
		if (previousDir === undefined) {
			delete process.env.NANOCODER_CONFIG_DIR;
		} else {
			process.env.NANOCODER_CONFIG_DIR = previousDir;
		}
		resetPreferencesCache();
		rmSync(dir, {recursive: true, force: true});
	}
}

test('nano profile uses the shortened professional tone section', t => {
	const result = buildSystemPrompt(
		'normal',
		TUNE_NANO,
		NANO_TOOLS,
		false,
		undefined,
		undefined,
		true,
	);
	t.true(result.includes('## TONE'));
	// Long-form professional-tone.md content should be absent
	t.false(result.includes('Neutral register'));
});

test('nano professional tone section is smaller than the full one', t => {
	const build = (tune: TuneConfig, tools: string[]) =>
		buildSystemPrompt('normal', tune, tools, false, undefined, undefined, true)
			.length -
		buildSystemPrompt('normal', tune, tools, false, undefined, undefined, false)
			.length;

	t.true(build(TUNE_NANO, NANO_TOOLS) < build(TUNE_FULL, ALL_TOOLS));
});

test.serial('professional tone defaults to the preference when unset', t => {
	t.false(buildWithProfessionalTone(false).includes('## TONE'));
	t.true(buildWithProfessionalTone(true).includes('## TONE'));
});

test('buildSystemPrompt - includes MCP catalog section when load_tool_schema is active and toolManager provided', t => {
	const mockManager = {
		getMcpCatalog: () => ({
			formatCatalogSection: () => '### Available On-Demand MCP Tools (Catalog)\n- `db_query`',
		}),
	} as any;

	const withManager = buildSystemPrompt(
		'normal',
		undefined,
		[...ALL_TOOLS, 'load_tool_schema'],
		false,
		undefined,
		undefined,
		false,
		mockManager,
	);
	t.true(withManager.includes('### Available On-Demand MCP Tools (Catalog)'));

	const withoutManager = buildSystemPrompt(
		'normal',
		undefined,
		[...ALL_TOOLS, 'load_tool_schema'],
		false,
		undefined,
		undefined,
		false,
	);
	t.false(withoutManager.includes('### Available On-Demand MCP Tools (Catalog)'));
});

// ============================================================================
// External content
// ============================================================================

test('buildSystemPrompt - explains the external content frame when a web tool is available', t => {
	const result = buildSystemPrompt('normal', undefined, ['web_search']);
	t.true(result.includes('EXTERNAL CONTENT'));
	t.true(result.includes('<external_content'));
});

test('buildSystemPrompt - explains the frame for MCP tools too', t => {
	const mockManager = {
		getMCPToolInfo: (name: string) => ({isMCPTool: name === 'list_issues'}),
	} as any;

	const result = buildSystemPrompt(
		'normal',
		undefined,
		['read_file', 'list_issues'],
		false,
		undefined,
		undefined,
		false,
		mockManager,
	);

	t.true(result.includes('EXTERNAL CONTENT'));
});

test('buildSystemPrompt - omits the frame when every tool stays on this machine', t => {
	const result = buildSystemPrompt('normal', undefined, [
		'read_file',
		'execute_bash',
		'string_replace',
	]);

	t.false(result.includes('EXTERNAL CONTENT'));
});

test('buildSystemPrompt - a manager that answers only part of the interface does not break the prompt', t => {
	// Regression: an unguarded getMCPToolInfo() call threw here and took the
	// whole prompt build down for callers that pass a partial stub.
	const stub = {
		getMcpCatalog: () => ({formatCatalogSection: () => ''}),
	} as any;

	const result = buildSystemPrompt(
		'normal',
		undefined,
		['read_file'],
		false,
		undefined,
		undefined,
		false,
		stub,
	);

	t.false(result.includes('EXTERNAL CONTENT'));
});

test('buildSystemPrompt - the MCP discovery catalog counts as an external source', t => {
	// In discovery mode no MCP tool is hydrated yet, so the catalog tool is the
	// only sign that MCP output will reach the model.
	const result = buildSystemPrompt('normal', undefined, [
		'read_file',
		'load_tool_schema',
	]);

	t.true(result.includes('EXTERNAL CONTENT'));
});

test('buildSystemPrompt - reports the local calendar date, not the UTC one', t => {
	const RealDate = globalThis.Date;
	const originalTz = process.env.TZ;
	process.env.TZ = 'America/Los_Angeles';
	// 02:00 UTC on the 15th is still the evening of the 14th in Los Angeles
	globalThis.Date = class extends RealDate {
		constructor() {
			super('2026-03-15T02:00:00Z');
		}
	} as DateConstructor;

	try {
		const result = buildSystemPrompt('normal', undefined, ALL_TOOLS);
		t.true(result.includes('2026-03-14'));
		t.false(result.includes('2026-03-15'));
	} finally {
		globalThis.Date = RealDate;
		if (originalTz === undefined) delete process.env.TZ;
		else process.env.TZ = originalTz;
	}
});

test('file lookups favour direct reads while retaining independent exploration', t => {
	const prompt = buildSystemPrompt('normal', undefined, ['read_file', 'agent']);
	t.regex(prompt, /read known files directly/i);
	t.regex(prompt, /independent .*in one response/i);
	t.notRegex(
		buildSystemPrompt('normal', undefined, ['read_file']),
		/## SUBAGENTS/,
	);
});
