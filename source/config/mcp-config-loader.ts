import {existsSync, readFileSync} from 'fs';
import {join} from 'path';
import {readCachedConfigFile} from '@/config/cached-reader';
import {substituteEnvVars} from '@/config/env-substitution';
import {getConfigPath} from '@/config/paths';
import {getActiveProfile} from '@/config/profile';
import {getConfigRoot} from '@/services/session-context';
import type {MCPServerConfig, ProviderConfig} from '@/types/config';
import {notifyError} from '@/utils/message-queue-core';
import {stripUtf8Bom} from '@/utils/strip-utf8-bom';

/** Read and parse a JSON config file, tolerating a leading UTF-8 BOM. */
// biome-ignore lint/suspicious/noExplicitAny: parsed JSON is dynamically shaped
function readJsonFile(filePath: string): any {
	return JSON.parse(stripUtf8Bom(readFileSync(filePath, 'utf-8')));
}

// Simplified configuration source types
export type ConfigSource = 'project' | 'global' | 'env' | 'profile';

export interface MCPServerWithSource {
	server: MCPServerConfig;
	source: ConfigSource;
}

/**
 * Parse MCP servers from .mcp.json config object.
 * Only supports object format: { "mcpServers": { "serverName": { ... } } }
 */
function parseMCPServers(config: unknown): unknown[] | null {
	if (typeof config !== 'object' || config === null) {
		return null;
	}

	const configObj = config as Record<string, unknown>;

	if (
		'mcpServers' in configObj &&
		configObj.mcpServers &&
		typeof configObj.mcpServers === 'object' &&
		!Array.isArray(configObj.mcpServers)
	) {
		return Object.entries(configObj.mcpServers as Record<string, unknown>).map(
			([name, serverConfig]) => ({
				name,
				...(serverConfig as object),
			}),
		);
	}

	return null;
}

/**
 * Map a raw parsed server object to MCPServerConfig
 */
function mapServerConfig(server: unknown): MCPServerConfig {
	const typedServer = server as MCPServerConfig;
	return {
		name: typedServer.name,
		transport: typedServer.transport,
		command: typedServer.command,
		args: typedServer.args,
		env: typedServer.env,
		url: typedServer.url,
		headers: typedServer.headers,
		timeout: typedServer.timeout,
		toolTimeout: typedServer.toolTimeout,
		resetTimeoutOnProgress: typedServer.resetTimeoutOnProgress,
		healthCheckInterval: typedServer.healthCheckInterval,
		alwaysAllow: typedServer.alwaysAllow,
		description: typedServer.description,
		tags: typedServer.tags,
		enabled: typedServer.enabled,
	};
}

/**
 * Map + substitute one parsed server. Snapshots pre-substitution env/headers
 * onto rawEnv/rawHeaders so the credential scanner can distinguish `$API_KEY`
 * (correct) from a literal secret.
 */
function mapAndSubstituteServer(
	server: unknown,
	source: ConfigSource,
): MCPServerWithSource {
	const raw = mapServerConfig(server);
	const substituted = substituteEnvVars(raw);
	return {
		server: {
			...substituted,
			rawEnv: raw.env,
			rawHeaders: raw.headers,
		},
		source,
	};
}

/**
 * Load project-level MCP configuration from .mcp.json
 */
export function loadProjectMCPConfig(
	cwd: string = getConfigRoot(),
): MCPServerWithSource[] {
	const configPath = join(cwd, '.mcp.json'); // nosemgrep

	if (!existsSync(configPath)) {
		return [];
	}

	try {
		const config = readJsonFile(configPath);

		const mcpServers = parseMCPServers(config);

		if (Array.isArray(mcpServers) && mcpServers.length > 0) {
			return mcpServers.map(server =>
				mapAndSubstituteServer(server, 'project'),
			);
		}
	} catch (error) {
		notifyError(
			`Failed to load MCP config from ${configPath}: ${String(error)}`,
		);
	}

	return [];
}

/**
 * Load global MCP configuration from ~/.config/nanocoder/.mcp.json
 */
export function loadGlobalMCPConfig(): MCPServerWithSource[] {
	const configDir = getConfigPath();
	const configPath = join(configDir, '.mcp.json');

	if (!existsSync(configPath)) {
		return [];
	}

	try {
		const config = readJsonFile(configPath);

		const mcpServers = parseMCPServers(config);

		if (Array.isArray(mcpServers) && mcpServers.length > 0) {
			return mcpServers.map(server => mapAndSubstituteServer(server, 'global'));
		}
	} catch (error) {
		notifyError(
			`Failed to load MCP config from ${configPath}: ${String(error)}`,
		);
	}

	return [];
}

/**
 * Merge project-level and global MCP configurations, plus profile and env
 * overrides. ALL servers from all locations are loaded; each unique server
 * name is preserved once. Precedence: env beats profile beats project beats
 * global, mirroring how profile providers are merged.
 */
export function mergeMCPConfigs(
	projectServers: MCPServerWithSource[],
	globalServers: MCPServerWithSource[],
	envServers: MCPServerWithSource[] = [],
	profileServers: MCPServerWithSource[] = [],
): MCPServerWithSource[] {
	const serverMap = new Map<string, MCPServerWithSource>();

	// Add env servers first (highest priority, displayed first in UI)
	for (const envServer of envServers) {
		serverMap.set(envServer.server.name, envServer);
	}

	// Add profile servers next (higher priority than project, lower than env)
	for (const profileServer of profileServers) {
		if (!serverMap.has(profileServer.server.name)) {
			serverMap.set(profileServer.server.name, profileServer);
		}
	}

	// Add project servers next
	for (const projectServer of projectServers) {
		if (!serverMap.has(projectServer.server.name)) {
			serverMap.set(projectServer.server.name, projectServer);
		}
	}

	// Add global servers (only if not already added from project or env)
	for (const globalServer of globalServers) {
		if (!serverMap.has(globalServer.server.name)) {
			serverMap.set(globalServer.server.name, globalServer);
		}
	}

	return Array.from(serverMap.values());
}

/**
 * True when the test suite asked to leave out the user's global config layer.
 * A dedicated `NANOCODER_*` flag rather than `NODE_ENV === 'test'`: `NODE_ENV`
 * is commonly set by projects and CI, and a project `.env` cannot set any
 * `NANOCODER_*` key (see `isProtectedEnvKey`), so only the real environment
 * can turn this on.
 */
function skipGlobalConfig(): boolean {
	return process.env.NANOCODER_SKIP_GLOBAL_CONFIG === '1';
}

/**
 * Load all MCP configurations with proper hierarchy and merging
 */
export function loadAllMCPConfigs(
	cwd: string = getConfigRoot(),
): MCPServerWithSource[] {
	const projectServers = loadProjectMCPConfig(cwd);
	const globalServers = skipGlobalConfig() ? [] : loadGlobalMCPConfig();
	const envServers = loadEnvMCPConfigs();

	// Profile MCP servers are merged like profile providers: higher priority
	// than project, lower than env. A missing active profile is harmless.
	// Profile `mcpServers` is an object keyed by server name (like .mcp.json),
	// not an array.
	let profileServers: MCPServerWithSource[] = [];
	try {
		const parsed = parseMCPServers(getActiveProfile(cwd));
		profileServers =
			parsed?.map(server => mapAndSubstituteServer(server, 'profile')) ?? [];
	} catch {
		// A removed or renamed active profile is silently ignored so MCP
		// config loading keeps falling back to the files instead of crashing.
	}

	return mergeMCPConfigs(
		projectServers,
		globalServers,
		envServers,
		profileServers,
	);
}

/**
 * Load MCP configuration from environment variables (highest precedence)
 */
function loadEnvMCPConfigs(): MCPServerWithSource[] {
	let rawData = process.env.NANOCODER_MCPSERVERS;

	if (!rawData && process.env.NANOCODER_MCPSERVERS_FILE) {
		if (existsSync(process.env.NANOCODER_MCPSERVERS_FILE)) {
			try {
				rawData = readFileSync(process.env.NANOCODER_MCPSERVERS_FILE, 'utf-8');
			} catch (error) {
				notifyError(
					`Failed to read NANOCODER_MCPSERVERS_FILE at ${process.env.NANOCODER_MCPSERVERS_FILE}: ${String(error)}`,
				);
			}
		}
	}

	if (!rawData) {
		return [];
	}

	try {
		const config = JSON.parse(stripUtf8Bom(rawData));

		// Accept direct array format (env vars) or standard .mcp.json wrapper format
		let servers: unknown[] | null = null;

		if (Array.isArray(config)) {
			servers = config;
		} else {
			servers = parseMCPServers(config);
		}

		if (Array.isArray(servers) && servers.length > 0) {
			return servers.map(server => mapAndSubstituteServer(server, 'env'));
		}
	} catch (error) {
		notifyError(
			`Failed to parse MCP configs from environment: ${String(error)}`,
		);
	}

	return [];
}

/**
 * Reason a raw provider entry is unusable, or null when the entry is valid.
 * A provider entry must be an object with a non-empty string `name`, and
 * `models` must be an array when present.
 */
function getInvalidProviderReason(entry: unknown): string | null {
	if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
		return 'is not an object';
	}
	const provider = entry as Partial<ProviderConfig>;
	if (typeof provider.name !== 'string' || provider.name.trim() === '') {
		return 'has no "name"';
	}
	if (provider.models !== undefined && !Array.isArray(provider.models)) {
		return 'has a "models" value that is not an array';
	}
	return null;
}

// Provider configs are loaded several times per start, so each rejected entry
// is reported once per process, not on every load.
const invalidProviderWarnings = new Set<string>();

/** Every invalid provider entry reported so far, for output without a chat queue. */
export function getInvalidProviderWarnings(): string[] {
	return [...invalidProviderWarnings];
}

/**
 * Drop invalid provider entries, reporting each rejected entry once so a
 * single bad entry cannot crash startup (see #2249). Valid entries load
 * unchanged. `source` names where the entries came from (a file path or an
 * environment variable) so the message points at the broken config.
 */
function filterValidProviders(
	providers: unknown[],
	source: string,
): ProviderConfig[] {
	const valid: ProviderConfig[] = [];
	providers.forEach((entry, index) => {
		const reason = getInvalidProviderReason(entry);
		if (reason) {
			const message = `providers[${index}] in ${source} ${reason}`;
			if (!invalidProviderWarnings.has(message)) {
				invalidProviderWarnings.add(message);
				notifyError(message);
			}
			return;
		}
		valid.push(entry as ProviderConfig);
	});
	return valid;
}

const temporaryProviders = new Map<string, ProviderConfig[]>();
export function addTemporaryProvider(root: string, provider: ProviderConfig) {
	const list = temporaryProviders.get(root) ?? [];
	if (list.length >= 32) throw new Error('Too many temporary providers');
	temporaryProviders.set(root, [...list, provider]);
}

/**
 * Load provider configurations from all available levels (project and global)
 * This mirrors the approach used for MCP servers to support hierarchical loading
 */
export function loadAllProviderConfigs(
	cwd: string = getConfigRoot(),
): ProviderConfig[] {
	const projectProviders = loadProjectProviderConfigs(cwd);
	const globalProviders = skipGlobalConfig() ? [] : loadGlobalProviderConfigs();
	const envProviders = loadEnvProviderConfigs();

	// Merge providers with env providers taking highest precedence
	const providerMap = new Map<string, ProviderConfig>();

	// Add global providers first (lowest priority)
	for (const provider of globalProviders) {
		providerMap.set(provider.name, provider);
	}

	// Add project providers (medium priority) - overrides global ones
	for (const provider of projectProviders) {
		providerMap.set(provider.name, provider);
	}

	// Add profile providers (higher priority than project, lower than env)
	try {
		const activeProfile = getActiveProfile(cwd);
		if (activeProfile?.providers && Array.isArray(activeProfile.providers)) {
			const processed = filterValidProviders(
				substituteEnvVars(activeProfile.providers),
				'the active profile',
			);
			for (const provider of processed) {
				providerMap.set(provider.name, provider);
			}
		}
	} catch {
		// Ignore if active profile resolution throws here
	}

	// Add env providers last (highest priority) - overrides all
	for (const provider of envProviders) {
		providerMap.set(provider.name, provider);
	}

	for (const provider of temporaryProviders.get(cwd) ?? []) {
		if (!providerMap.has(provider.name))
			providerMap.set(provider.name, provider);
	}
	return Array.from(providerMap.values());
}

function extractProvidersFromConfig(
	config: unknown,
	source: string,
): ProviderConfig[] {
	if (config && typeof config === 'object') {
		const typed = config as Record<string, unknown>;
		const nanocoder = typed.nanocoder as Record<string, unknown> | undefined;
		if (nanocoder && Array.isArray(nanocoder.providers)) {
			return filterValidProviders(
				substituteEnvVars(nanocoder.providers as ProviderConfig[]),
				source,
			);
		}
		if (Array.isArray(typed.providers)) {
			return filterValidProviders(
				substituteEnvVars(typed.providers as ProviderConfig[]),
				source,
			);
		}
	}
	return [];
}

/**
 * Load provider configurations from project-level files
 */
function loadProjectProviderConfigs(cwd: string): ProviderConfig[] {
	// Try to find provider configs in project-level config files
	const configPath = join(cwd, 'agents.config.json'); // nosemgrep

	if (existsSync(configPath)) {
		return extractProvidersFromConfig(
			readCachedConfigFile(configPath),
			configPath,
		);
	}

	return [];
}

/**
 * Load provider configurations from global config files using the same path resolution as the original system
 */
function loadGlobalProviderConfigs(): ProviderConfig[] {
	// Use the same path resolution logic as getClosestConfigFile
	const configDir = getConfigPath();

	// Look for a user level config.
	const configPath = join(configDir, 'agents.config.json');
	if (existsSync(configPath)) {
		return loadProviderConfigFromFile(configPath);
	}

	// Note: We don't check CWD here as that's handled by project-level loading
	return [];
}

// Helper function to load provider config from a specific file
function loadProviderConfigFromFile(filePath: string): ProviderConfig[] {
	if (existsSync(filePath)) {
		return extractProvidersFromConfig(readCachedConfigFile(filePath), filePath);
	}

	return [];
}

/**
 * Load provider configurations from environment variables
 */
function loadEnvProviderConfigs(): ProviderConfig[] {
	let rawData = process.env.NANOCODER_PROVIDERS;

	if (!rawData && process.env.NANOCODER_PROVIDERS_FILE) {
		if (existsSync(process.env.NANOCODER_PROVIDERS_FILE)) {
			try {
				rawData = readFileSync(process.env.NANOCODER_PROVIDERS_FILE, 'utf-8');
			} catch (error) {
				notifyError(
					`Failed to read NANOCODER_PROVIDERS_FILE at ${process.env.NANOCODER_PROVIDERS_FILE}: ${String(error)}`,
				);
			}
		}
	}

	if (!rawData) {
		return [];
	}

	const source =
		!process.env.NANOCODER_PROVIDERS && process.env.NANOCODER_PROVIDERS_FILE
			? process.env.NANOCODER_PROVIDERS_FILE
			: 'environment variable NANOCODER_PROVIDERS';

	try {
		const config = JSON.parse(stripUtf8Bom(rawData));

		// Accept direct array format or standard agents.config.json wrapper format
		if (Array.isArray(config)) {
			return filterValidProviders(substituteEnvVars(config), source);
		} else if (config.nanocoder && Array.isArray(config.nanocoder.providers)) {
			return filterValidProviders(
				substituteEnvVars(config.nanocoder.providers),
				source,
			);
		} else if (Array.isArray(config.providers)) {
			return filterValidProviders(substituteEnvVars(config.providers), source);
		}
	} catch (error) {
		notifyError(
			`Failed to parse provider configs from environment: ${String(error)}`,
		);
	}

	return [];
}
