import {readFileSync} from 'fs';
import {homedir, platform, release} from 'os';
import {basename, dirname, isAbsolute, join, normalize, resolve} from 'path';
import {fileURLToPath} from 'url';
import {getAppConfig} from '@/config/index';
import {getProfessionalTone} from '@/config/preferences';
import {getSubagentDescriptions} from '@/input/prompt-processor';
import {defineSessionValue} from '@/services/session-context';
import {getProjectRoot} from '@/services/session-cwd';
import type {ToolManager} from '@/tools/tool-manager';
import {isNanoProfile, isSingleToolProfile} from '@/tools/tool-profiles';
import type {SystemPromptConfig, TuneConfig} from '@/types/config';
import {TUNE_DEFAULTS} from '@/types/config';
import type {DevelopmentMode} from '@/types/core';
import {getLogger} from '@/utils/logging';
import {getStableAgentsMdSection} from './agents-md';
import {getGitContextSection} from './git-context';
import {shouldIncludeProjectInstructions} from './instruction-files.js';
import {getRepoMapSection} from './repo-map-context';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const sectionsDir = join(__dirname, '../../source/app/prompts/sections');

// Cache loaded sections to avoid re-reading files
const sectionCache = new Map<string, string>();

function getSectionFilePath(name: string): string {
	const normalizedName = normalize(name).replace(/^([/\\])+/, '');
	const safeName = basename(normalizedName);
	return join(sectionsDir, `${safeName}.md`);
}

export function loadSection(name: string): string {
	const cached = sectionCache.get(name);
	if (cached !== undefined) return cached;

	const filePath = getSectionFilePath(name);
	try {
		const content = readFileSync(filePath, 'utf-8').trim();
		sectionCache.set(name, content);
		return content;
	} catch (error) {
		const logger = getLogger();
		logger.warn(`Failed to load prompt section "${name}": ${String(error)}`);
		sectionCache.set(name, '');
		return '';
	}
}

/** Reset section cache for testing. */
export function resetSectionCache(): void {
	sectionCache.clear();
}

// Cache the last-built system prompt so token-counting callers
// (e.g. /status, /usage, /compact) can access it without needing
// developmentMode/tune/tools as arguments.
// Per session, so an ACP session never counts another session.s prompt.
const lastBuiltPrompt = defineSessionValue<string>();

/**
 * Get the last system prompt produced by buildSystemPrompt().
 * Falls back to a minimal prompt if buildSystemPrompt hasn't been called yet.
 */
export function getLastBuiltPrompt(): string {
	return (
		lastBuiltPrompt.get() ??
		'You are Nanocoder, a terminal-based AI coding agent.'
	);
}

/**
 * Update the cached prompt after post-processing (e.g. XML tool injection).
 * Ensures token-counting callers see the full prompt the model receives.
 */
export function setLastBuiltPrompt(prompt: string): void {
	lastBuiltPrompt.set(prompt);
}

/**
/**
 * Whether this session holds its prompt lanes still (`nanocoder.promptLanes`).
 *
 * Read per call rather than captured once: config is resolved per project
 * root, and an ACP session's folder is not the launch folder's.
 */
export function promptLanesEnabled(): boolean {
	return getAppConfig().promptLanes === true;
}

// Inputs that are the same all session but were sampled on every build. Under
// `promptLanes` each is taken once, so a turn cannot find a different
// AGENTS.md, a different override file or a newer date than the turn before it
// and cost the whole prefix for it (#1574).
//
// Keyed on the project root, exactly like the git snapshot: a session scoped
// to another folder deserves its own answer rather than this one's.
const cachedPromptDate = defineSessionValue<{
	root: string;
	dateStr: string;
}>();
const cachedAgentsMd = defineSessionValue<{root: string; section: string}>();
const cachedOverrideFile = defineSessionValue<{
	path: string;
	content: string | null;
}>();

/**
 * Re-read the session's frozen prompt inputs on the next build.
 *
 * Freezing AGENTS.md, a `systemPrompt` file and the date is what keeps the
 * system block byte-identical for a session, so there is deliberately no
 * periodic refresh: a mid-session edit waits for a restart. Two points are
 * different, because at both of them there is no cached prefix left to
 * protect and the old snapshot is simply wrong:
 *
 * - `/init` has just rewritten AGENTS.md, so the session's copy is stale by
 *   its own action.
 * - `/clear` drops the history the prefix was built over.
 */
export function resetFrozenPromptInputs(): void {
	cachedPromptDate.reset();
	cachedAgentsMd.reset();
	cachedOverrideFile.reset();
}

/**
 * The date the prompt reports, frozen for the session under `promptLanes`.
 *
 * It is a UTC date, so a session still running after UTC midnight would
 * otherwise rewrite the system block on its next rebuild - a prefix break for
 * a fact the model has no use for mid-conversation.
 */
function promptDateString(): string {
	const today = () => new Date().toISOString().split('T')[0];
	if (!promptLanesEnabled()) return today();

	const root = getProjectRoot();
	const cached = cachedPromptDate.get();
	if (cached && cached.root === root) return cached.dateStr;

	const dateStr = today();
	cachedPromptDate.set({root, dateStr});
	return dateStr;
}

/**
 * Whether AGENTS.md rules belong in the prompt at all for this tune/model.
 *
 * The conversation loops call this before injecting the nested layer so all
 * layers switch off together: the nano profile, `tune.includeAgentsMd: false`,
 * and a custom prompt that replaces (rather than appends to) the built-in one.
 * The override is resolved first. A `file` that could not be read, or an empty
 * `content`, leaves the built-in prompt (and therefore AGENTS.md) in place.
 */
export function shouldIncludeAgentsMd(
	tuneConfig: TuneConfig | undefined,
	model?: string,
	systemPromptOverride?: SystemPromptConfig,
): boolean {
	const override = systemPromptOverride
		? {
				content: resolveSystemPromptOverride(systemPromptOverride),
				mode: systemPromptOverride.mode ?? 'replace',
			}
		: undefined;
	if (
		override &&
		override.mode === 'replace' &&
		override.content !== null &&
		override.content.trim() !== ''
	) {
		return false;
	}

	const tune = tuneConfig ?? TUNE_DEFAULTS;
	return shouldIncludeProjectInstructions(tune, model);
}

function generateSystemInfo(slim = false): string {
	const dateStr = promptDateString();

	const getDefaultShell = (): string => {
		// execute_bash runs commands through ComSpec on Windows, even when SHELL
		// is set by Git Bash or MSYS2.
		if (platform() === 'win32') return process.env.ComSpec || 'cmd.exe';
		if (process.env.SHELL) return process.env.SHELL;
		if (platform() === 'darwin') return '/bin/zsh';
		return '/bin/bash';
	};

	const getOSName = (): string => {
		switch (platform()) {
			case 'darwin':
				return 'macOS';
			case 'win32':
				return 'Windows';
			case 'linux':
				return 'Linux';
			default:
				return platform();
		}
	};

	if (slim) {
		return `## SYSTEM
OS: ${getOSName()} | Shell: ${getDefaultShell()} | CWD: ${getProjectRoot()} | Date: ${dateStr}`;
	}

	return `## SYSTEM INFORMATION

Operating System: ${getOSName()}
OS Version: ${release()}
Platform: ${platform()}
Default Shell: ${getDefaultShell()}
Home Directory: ${homedir()}
Current Working Directory: ${getProjectRoot()}
Current Date: ${dateStr}`;
}

// The project root is the launch directory everywhere except inside an ACP
// session's scope, where it is the `cwd` the client named for the session.
function appendProjectInstructions(prompt: string): string {
	const section = projectInstructionsSection();
	return section ? `${prompt}${section}` : prompt;
}

/**
 * The stable project instruction section: the config-directory AGENTS.md
 * followed by the project-root file (AGENTS.md, or the first configured
 * fallback), read from disk once per session under `promptLanes`.
 *
 * Without the flag this is re-read on every build, so editing the files while a
 * session runs takes effect at whatever moment the prompt is next rebuilt. With
 * it, the session keeps the files it started with; a restart picks up the edit.
 *
 * Nested AGENTS.md files are excluded here; they travel in the turn context so
 * discovery does not invalidate the system-prompt cache prefix.
 */
function projectInstructionsSection(): string {
	const projectRoot = getProjectRoot();
	const freeze = promptLanesEnabled();
	if (freeze) {
		const cached = cachedAgentsMd.get();
		if (cached && cached.root === projectRoot) return cached.section;
	}

	const section = getStableAgentsMdSection();
	if (freeze) cachedAgentsMd.set({root: projectRoot, section});
	return section;
}

// read_file alone doesn't count — the model needs search tools for the advice to be meaningful
const NATIVE_SEARCH_TOOLS = new Set([
	'find_files',
	'search_file_contents',
	'list_directory',
]);

function hasNativeSearchTools(toolSet: Set<string>): boolean {
	for (const tool of NATIVE_SEARCH_TOOLS) {
		if (toolSet.has(tool)) return true;
	}
	return false;
}

function hasAnyGitTool(toolSet: Set<string>): boolean {
	for (const name of toolSet) {
		if (name.startsWith('git_')) return true;
	}
	return false;
}

/**
 * Resolve the override content from a SystemPromptConfig: inline content wins
 * over file. Returns the prompt string, or null if neither is usable.
 */
function resolveSystemPromptOverride(
	override: SystemPromptConfig,
): string | null {
	if (override.content !== undefined) {
		if (override.file !== undefined) {
			getLogger().warn(
				'systemPrompt: both `content` and `file` set — using `content`.',
			);
		}
		return override.content;
	}

	if (override.file !== undefined) {
		// Path comes from the user's own agents.config.json (trusted config), same model as source/config/index.ts
		const filePath = isAbsolute(override.file)
			? override.file
			: resolve(process.cwd(), override.file); // nosemgrep
		// Read once per session under `promptLanes`: this content is the whole
		// system prompt in `replace` mode, so re-reading it mid-session is the
		// largest prefix break available (#1574). A failure is cached too —
		// retrying it every turn only repeats the warning.
		const freeze = promptLanesEnabled();
		if (freeze) {
			const cached = cachedOverrideFile.get();
			if (cached && cached.path === filePath) return cached.content;
		}
		const content = readOverrideFile(filePath);
		if (freeze) cachedOverrideFile.set({path: filePath, content});
		return content;
	}

	return null;
}

function readOverrideFile(filePath: string): string | null {
	try {
		return readFileSync(filePath, 'utf-8');
	} catch (error) {
		getLogger().warn(
			`systemPrompt: failed to read file "${filePath}": ${String(error)}`,
		);
		return null;
	}
}

/**
 * The active mode's guidance, for the per-turn context block at the end of the
 * user's message.
 *
 * Empty string unless `promptLanes` is on: without the flag the mode lives in
 * the system prompt, where it always has. With it, the system prompt is
 * mode-neutral and this rides in the turn lane instead — append-only, so
 * switching mode adds to the cached prefix rather than invalidating it
 * (#1574). It is the same `task-approach-*` section `buildSystemPrompt` would
 * otherwise have used, so the model is told no less than before.
 *
 * `availableToolNames` is the mode's own list, not the offered one: it only
 * selects the read-only fallback for a client or profile without `write_plan`.
 */
export function modeTurnContext(
	developmentMode: DevelopmentMode,
	tuneConfig?: TuneConfig,
	availableToolNames: readonly string[] = [],
	model?: string,
): string {
	if (!promptLanesEnabled()) return '';

	const tune = tuneConfig ?? TUNE_DEFAULTS;
	const nano = tune.enabled && isNanoProfile(tune.toolProfile, model);
	const planSuffix =
		developmentMode === 'plan' && !availableToolNames.includes('write_plan')
			? '-plan-readonly'
			: `-${developmentMode}`;
	const guidance = loadSection(
		`task-approach${nano ? '-nano' : ''}${planSuffix}`,
	);

	const lines = [
		`## CURRENT MODE: ${developmentMode}`,
		'',
		// The tool list is deliberately the same in every mode now, so say so:
		// otherwise a model that sees `write_file` offered in plan mode has no
		// way to know the call will come back refused.
		'The tool list does not change with the mode. Tools this mode does not permit are still listed, and calling one is refused — follow the guidance below rather than the list.',
	];
	if (guidance) lines.push('', guidance);
	return lines.join('\n');
}

/**
 * Build a system prompt dynamically based on development mode, tune config, and available tools.
 *
 * Sections are full quality — the prompt gets smaller only because sections for
 * unavailable tools are excluded entirely, not because content is truncated.
 *
 * When `systemPromptOverride` is provided, the user's custom prompt either replaces
 * the built-in prompt entirely (mode="replace", the default) or is appended to it
 * (mode="append").
 */
export function buildSystemPrompt(
	developmentMode: DevelopmentMode,
	tuneConfig: TuneConfig | undefined,
	availableToolNames: string[],
	toolsDisabled = false,
	systemPromptOverride?: SystemPromptConfig,
	model?: string,
	professionalTone: boolean = getProfessionalTone(),
	toolManager?: ToolManager,
): string {
	const overrideContent = systemPromptOverride
		? resolveSystemPromptOverride(systemPromptOverride)
		: null;
	const overrideMode = systemPromptOverride?.mode ?? 'replace';

	if (overrideContent !== null && overrideMode === 'replace') {
		lastBuiltPrompt.set(overrideContent);
		return overrideContent;
	}

	const tune = tuneConfig ?? TUNE_DEFAULTS;
	const singleTool =
		tune.enabled && isSingleToolProfile(tune.toolProfile, model);
	const nano = tune.enabled && isNanoProfile(tune.toolProfile, model);
	const toolSet = new Set(availableToolNames);
	const sections: string[] = [];

	// Under `promptLanes` nothing here may depend on the mode: the task-approach
	// section is the third of some twenty, so switching mode rewrote the prompt
	// near its top and invalidated the system block, every tool schema and all
	// of history for a few hundred bytes of wording (#1574). The mode and its
	// guidance travel with each message instead (`modeTurnContext`), and the
	// sections below take their mode-neutral form. Without the flag this is
	// `developmentMode`, exactly as before.
	const lanes = promptLanesEnabled();
	const sectionMode = lanes ? undefined : developmentMode;

	// Always included
	sections.push(loadSection('identity'));
	// External content — whenever a tool can put text from outside this machine
	// in front of the model: the built-in web tools, any MCP tool, or the
	// discovery catalog that offers MCP tools not yet hydrated. The section
	// explains the `<external_content>` frame those results carry (see
	// @/tools/runtime/external-content).
	const managerReportsMcpTool = (name: string): boolean => {
		// Callers and tests pass managers that answer only some of the interface;
		// a missing method must not take the whole prompt build down.
		if (!toolManager) return false;
		if (typeof toolManager.getMCPToolInfo !== 'function') return false;
		return toolManager.getMCPToolInfo(name)?.isMCPTool === true;
	};
	const hasExternalSourceTools =
		toolSet.has('fetch_url') ||
		toolSet.has('web_search') ||
		toolSet.has('browser') ||
		toolSet.has('load_tool_schema') ||
		availableToolNames.some(managerReportsMcpTool);
	if (hasExternalSourceTools) {
		sections.push(loadSection('external-content'));
	}

	// Core principles — dropped under nano (identity + tool rules cover the essentials)
	if (!nano) {
		sections.push(loadSection('core-principles'));
	}

	// Mode-specific task approach (nano variant when active). Retain a read-only
	// fallback for clients or tool profiles where write_plan is unavailable.
	if (!lanes) {
		const planSuffix =
			developmentMode === 'plan' && !toolSet.has('write_plan')
				? '-plan-readonly'
				: `-${developmentMode}`;
		sections.push(
			loadSection(`task-approach${nano ? '-nano' : ''}${planSuffix}`),
		);
	}

	// Tool rules — XML variant when native tool calling is disabled
	let toolRules = loadSection(toolsDisabled ? 'tool-rules-xml' : 'tool-rules');
	if (singleTool) {
		toolRules +=
			'\n- **IMPORTANT**: Call exactly ONE tool per response. Wait for the result before calling the next tool.';
	}
	sections.push(toolRules);

	// File operations — only if any file mutation tools are available
	if (
		toolSet.has('string_replace') ||
		toolSet.has('write_file') ||
		toolSet.has('file_op')
	) {
		sections.push(loadSection(nano ? 'file-editing-nano' : 'file-editing'));
	}

	// Native tool preference — only if bash AND search/discovery tools are both available.
	// Skipped under nano: nano profile has no native search/discovery tools by design.
	if (!nano && toolSet.has('execute_bash') && hasNativeSearchTools(toolSet)) {
		sections.push(loadSection('native-tool-preference'));
	}

	// Git tools — only if any git tools are available
	if (hasAnyGitTool(toolSet)) {
		// Plan mode only has read-only git tools — use plan-specific section
		sections.push(
			loadSection(sectionMode === 'plan' ? 'git-tools-readonly' : 'git-tools'),
		);
	}

	// Task management — only if write_tasks is available AND not in plan mode
	if (toolSet.has('write_tasks') && sectionMode !== 'plan') {
		sections.push(loadSection('task-management'));
	}

	// Persistent DAG instructions. Plan mode creates graphs with write_plan;
	// execution modes update them with update_plan_node and read them with
	// get_plan. Gate on either so slim profiles that only expose one still get
	// the guidance.
	if (toolSet.has('write_plan') || toolSet.has('get_plan')) {
		sections.push(loadSection('plan-graph'));
	}

	if (toolSet.has('write_walkthrough') && sectionMode !== 'plan') {
		sections.push(loadSection('walkthrough'));
	}

	// Web tools — only if web_search or fetch_url are available
	if (toolSet.has('web_search') || toolSet.has('fetch_url')) {
		sections.push(loadSection('web-tools'));
	}

	if (toolSet.has('browser')) {
		sections.push(loadSection('browser'));
	}

	// Diagnostics — only if lsp_get_diagnostics is available
	if (toolSet.has('lsp_get_diagnostics')) {
		// Plan mode: check for existing issues, not "fix what you introduce"
		sections.push(
			loadSection(
				sectionMode === 'plan' ? 'diagnostics-readonly' : 'diagnostics',
			),
		);
	}

	// Asking questions — only if ask_user is available
	if (toolSet.has('ask_user')) {
		// Plan mode gets stronger upfront-questioning guidance
		sections.push(
			loadSection(
				sectionMode === 'plan' ? 'asking-questions-plan' : 'asking-questions',
			),
		);
	}

	// Coding practices and constraints — not needed in plan mode
	// (plan task approach already covers the relevant guidance).
	// Under nano, drop coding-practices and use the shortened constraints.
	if (sectionMode !== 'plan') {
		if (!nano) {
			sections.push(loadSection('coding-practices'));
		}
		sections.push(loadSection(nano ? 'constraints-nano' : 'constraints'));
	}

	// Subagents — only if the agent tool is available
	if (toolSet.has('agent')) {
		const subagentSection = loadSection('subagents');
		const subagentInfo = `${subagentSection}

### Available subagents:

${getSubagentDescriptions()}`;
		sections.push(subagentInfo);
	}

	// On-demand MCP Tool Catalog — only when load_tool_schema is available and catalog has unloaded tools
	if (toolSet.has('load_tool_schema') && toolManager) {
		const mcpCatalogSection = toolManager
			.getMcpCatalog()
			.formatCatalogSection();
		if (mcpCatalogSection) {
			sections.push(mcpCatalogSection);
		}
	}

	// Professional ("boring") tone — user preference, opt-in. Placed last among
	// the static sections so it overrides the register of anything above it.
	// Nano gets the shortened variant, like every other section under nano.
	if (professionalTone) {
		sections.push(
			loadSection(nano ? 'professional-tone-nano' : 'professional-tone'),
		);
	}

	// System info (dynamic) — slim variant under nano
	sections.push(generateSystemInfo(nano));

	// Git snapshot (dynamic, taken once per session) — skipped under nano to
	// keep its prompt small, and when `nanocoder.gitContext` is false
	if (!nano && getAppConfig().gitContext !== false) {
		sections.push(getGitContextSection());
	}

	// Ranked repository map (opt in with `nanocoder.repoMap`), scanned at
	// session start and frozen for it — skipped under nano like the snapshot
	if (!nano) {
		sections.push(getRepoMapSection());
	}

	// Compose and (optionally) append the stable project instruction layers: the
	// config-directory file followed by the project-root file. Nested files are
	// added at request time through the user message so this prompt stays
	// cacheable.
	let prompt = sections.filter(Boolean).join('\n\n');
	if (shouldIncludeAgentsMd(tune, model, systemPromptOverride)) {
		prompt = appendProjectInstructions(prompt);
	}

	// Append-mode user override (replace mode is handled at the top of the function).
	if (overrideContent !== null && overrideMode === 'append') {
		prompt = `${prompt}\n\n${overrideContent}`;
	}

	// Cache for token-counting callers that don't have access to the inputs
	lastBuiltPrompt.set(prompt);

	return prompt;
}
