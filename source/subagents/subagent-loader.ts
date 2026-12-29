/**
 * Subagent Loader
 *
 * Handles loading and discovery of subagent definitions from various sources:
 * - Built-in definitions (explore, plan)
 * - User-level configuration (<config dir>/agents/, see getConfigPath)
 * - Project-level configuration (.nanocoder/agents/)
 */

import {existsSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import {getConfigPath} from '@/config/paths';
import {getActiveSessionContext} from '@/services/session-context';
import {formatError} from '@/utils/error-formatter';
import {notifyError, notifyWarning} from '@/utils/message-queue-core';
import type {SubagentConfigWithSource, SubagentLoadPriority} from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Choose between the compiled-adjacent and the source built-in agents dir.
 */
export function resolveBuiltInAgentsDir(
	localDir: string,
	sourceDir: string,
): string {
	// .md files are not compiled and ship from source/, so a dist install only
	// has them one layout step away.
	return existsSync(localDir) ? localDir : sourceDir;
}

function getBuiltInAgentsDir(): string {
	// In source: source/subagents/built-in/
	// In dist: dist/subagents/built-in/ -- but .md files are in source/
	// Since .md files are not compiled, always reference from source
	const sourceDir = path.resolve(__dirname, '../../source/subagents/built-in');
	const localDir = path.resolve(__dirname, './built-in');
	// Prefer the local dir (works in source), fall back to source dir (works from dist)
	return resolveBuiltInAgentsDir(localDir, sourceDir);
}

/**
 * SubagentLoader manages loading subagent definitions from multiple sources.
 * Sources are loaded in priority order (project > user > built-in).
 */
export interface SubagentLoadError {
	filePath: string;
	message: string;
}

export class SubagentLoader {
	/** Cache of loaded subagent configs */
	private cache: Map<string, SubagentConfigWithSource> = new Map();

	/** Whether the cache has been initialized */
	private initialized = false;

	private initializing: Promise<void> | null = null;

	/**
	 * Built-in definitions only, loaded independently of `cache` so no
	 * user/project file or external registration can shadow them. See
	 * {@link getBuiltInSubagent}.
	 */
	private builtInCache: Map<string, SubagentConfigWithSource> | null = null;

	/**
	 * Per-file parse / load errors collected during initialize(). Drained by
	 * bootstrap so the daemon can surface them in its log (the message-queue
	 * `notifyError` path only reaches the TUI's chat queue).
	 */
	private loadErrors: SubagentLoadError[] = [];

	/** Project root directory */
	private projectRoot: string;

	/**
	 * Create a new SubagentLoader.
	 * @param projectRoot - The project root directory
	 */
	constructor(projectRoot: string = process.cwd()) {
		this.projectRoot = projectRoot;
	}

	/**
	 * Initialize the loader by loading all available subagents.
	 */
	async initialize(): Promise<void> {
		// Several callers ask for the list during startup. Sharing one load stops
		// a second pass from reporting every agent as an override of itself.
		if (this.initializing) return this.initializing;
		if (this.initialized) return;
		this.initializing = this.loadAll().finally(() => {
			this.initializing = null;
		});
		return this.initializing;
	}

	private async loadAll(): Promise<void> {
		// Load built-in subagents first (lowest priority)
		const builtInDir = getBuiltInAgentsDir();
		const builtInAgents = await this.loadFromDirectory(builtInDir, 0);
		for (const config of builtInAgents) {
			config.source.isBuiltIn = true;
			this.cache.set(config.name, config);
		}

		// Load user-level agents
		const userAgentsPath = this.getUserAgentsPath();
		const userAgents = await this.loadFromDirectory(
			userAgentsPath,
			1, // User priority
		);
		for (const config of userAgents) {
			const existing = this.cache.get(config.name);
			if (existing?.source.isBuiltIn) {
				notifyWarning(`User agent '${config.name}' overrides built-in agent`);
			}
			this.cache.set(config.name, config);
		}

		// Load project-level agents (highest priority, overrides others)
		const projectAgentsPath = this.getProjectAgentsPath();
		const projectAgents = await this.loadFromDirectory(
			projectAgentsPath,
			2, // Project priority
		);
		for (const config of projectAgents) {
			const existing = this.cache.get(config.name);
			if (existing) {
				const source = existing.source.isBuiltIn ? 'built-in' : 'user';
				notifyWarning(
					`Project agent '${config.name}' overrides ${source} agent`,
				);
			}
			this.cache.set(config.name, config);
		}

		this.initialized = true;
	}

	/**
	 * Register a subagent config produced outside this loader (e.g. by the
	 * skill registrar). Returns true on success, false if the name is
	 * already cached - the caller treats that as a hard collision.
	 */
	registerExternal(config: SubagentConfigWithSource): boolean {
		if (this.cache.has(config.name)) return false;
		this.cache.set(config.name, config);
		this.initialized = true;
		return true;
	}

	/**
	 * Remove a previously-registered subagent by name. Returns true if found.
	 */
	unregisterExternal(name: string): boolean {
		return this.cache.delete(name);
	}

	/**
	 * Get a specific subagent by name.
	 * @param name - The subagent name
	 * @returns The subagent config or null if not found
	 */
	async getSubagent(name: string): Promise<SubagentConfigWithSource | null> {
		if (!this.initialized) {
			await this.initialize();
		}

		return this.cache.get(name) || null;
	}

	/**
	 * Get a built-in subagent by name, ignoring any user-level, project-level
	 * or externally registered definition with the same name. Trust-gated
	 * runs (`verify-pr-review`, `verify-ci-investigator`) resolve through
	 * here: they read attacker-controlled input from the very checkout that
	 * would otherwise supply the override, so a PR adding
	 * `.nanocoder/agents/verify-pr-review.md` could replace its own reviewer.
	 * @param name - The subagent name
	 * @returns The built-in config or null if there is no such built-in
	 */
	async getBuiltInSubagent(
		name: string,
	): Promise<SubagentConfigWithSource | null> {
		if (!this.builtInCache) {
			const builtIns = await this.loadFromDirectory(getBuiltInAgentsDir(), 0);
			const cache = new Map<string, SubagentConfigWithSource>();
			for (const config of builtIns) {
				config.source.isBuiltIn = true;
				cache.set(config.name, config);
			}
			this.builtInCache = cache;
		}
		return this.builtInCache.get(name) || null;
	}

	/**
	 * List all available subagents.
	 * @returns Array of all available subagent configs
	 */
	async listSubagents(): Promise<SubagentConfigWithSource[]> {
		if (!this.initialized) {
			await this.initialize();
		}

		return Array.from(this.cache.values());
	}

	/**
	 * Check if a subagent exists.
	 * @param name - The subagent name
	 * @returns True if the subagent exists
	 */
	async hasSubagent(name: string): Promise<boolean> {
		if (!this.initialized) {
			await this.initialize();
		}

		return this.cache.has(name);
	}

	/**
	 * Reload all subagent definitions.
	 * Useful for picking up changes to custom agents.
	 */
	async reload(): Promise<void> {
		await this.initializing?.catch(() => {});
		this.cache.clear();
		this.builtInCache = null;
		this.initialized = false;
		this.loadErrors = [];
		await this.initialize();
	}

	/**
	 * Drain per-file load errors accumulated during initialize(). The caller
	 * (typically the boot pipeline) surfaces them through its own error
	 * channel. Subsequent calls return an empty array until reload().
	 */
	drainLoadErrors(): SubagentLoadError[] {
		const errors = this.loadErrors;
		this.loadErrors = [];
		return errors;
	}

	/**
	 * Get the user-level agents directory path.
	 */
	private getUserAgentsPath(): string {
		// Same base as personal commands, tools and bundles, so
		// NANOCODER_CONFIG_DIR and XDG_CONFIG_HOME are honoured here too.
		return path.join(getConfigPath(), 'agents');
	}

	/**
	 * Get the project-level agents directory path.
	 */
	private getProjectAgentsPath(): string {
		return path.join(this.projectRoot, '.nanocoder', 'agents');
	}

	/**
	 * Get the project root directory.
	 * @returns The project root path
	 */
	getProjectRoot(): string {
		return this.projectRoot;
	}

	/**
	 * Load subagent definitions from a directory.
	 * @param dirPath - Directory path to load from
	 * @param priority - Priority level for loaded configs
	 * @returns Array of subagent configs with source info
	 */
	private async loadFromDirectory(
		dirPath: string,
		priority: SubagentLoadPriority,
	): Promise<SubagentConfigWithSource[]> {
		try {
			await fs.access(dirPath);
		} catch {
			// Directory doesn't exist, return empty array
			return [];
		}

		const agents: SubagentConfigWithSource[] = [];
		const entries = await fs.readdir(dirPath, {withFileTypes: true});

		// Import the parser once, before the loop, to avoid repeated async overhead
		const {parseSubagentMarkdown} = await import('./markdown-parser.js');

		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith('.md')) {
				continue;
			}

			const filePath = path.join(dirPath, entry.name);
			try {
				const parsed = await parseSubagentMarkdown(filePath);
				agents.push({
					...parsed.config,
					source: {
						priority,
						filePath,
						isBuiltIn: false,
					},
					subscribe: parsed.subscribe,
				});
			} catch (error) {
				const message = formatError(error);
				this.loadErrors.push({filePath, message});
				notifyError(`Failed to load agent from ${filePath}: ${message}`);
			}
		}

		return agents;
	}
}

/**
 * Singleton instance for easy access.
 * Will be initialized with the current working directory.
 */
let globalLoader: SubagentLoader | null = null;

/**
 * Loaders of every project root asked for, so one process serving sessions in
 * several folders (ACP) keeps each folder's loader, with the skill-bundle
 * subagents registered into it, instead of replacing it on every switch.
 */
const loadersByRoot = new Map<string, SubagentLoader>();

/**
 * Get the SubagentLoader of a project root.
 * @param projectRoot - Optional project root. Without one: the active
 *   session's folder inside a session context, else the loader last asked for
 *   (created on the cwd if there is none yet).
 * @returns The loader for that root, the same instance on every call
 */
export function getSubagentLoader(projectRoot?: string): SubagentLoader {
	const root = projectRoot ?? getActiveSessionContext()?.projectRoot;
	if (!root) {
		globalLoader ??= remember(new SubagentLoader());
		return globalLoader;
	}
	globalLoader = loadersByRoot.get(root) ?? remember(new SubagentLoader(root));
	return globalLoader;
}

function remember(loader: SubagentLoader): SubagentLoader {
	loadersByRoot.set(loader.getProjectRoot(), loader);
	return loader;
}
