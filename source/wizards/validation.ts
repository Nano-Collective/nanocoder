import {TIMEOUT_PROVIDER_CONNECTION_MS} from '@/constants';
import {isLocalURL} from '@/utils/url-utils';
import type {ModeProviderConfig, ProviderConfig} from '../types/config';
import type {DevelopmentMode} from '../types/core';
import type {McpServerConfig} from './templates/mcp-templates';

interface ValidationResult {
	valid: boolean;
	errors: string[];
	warnings: string[];
}

interface ProviderTestResult {
	providerName: string;
	connected: boolean;
	error?: string;
}

/**
 * Validates the structure of the configuration object
 */
export function validateConfig(
	providers: ProviderConfig[],
	mcpServers: Record<string, McpServerConfig>,
): ValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];

	// Validate providers
	if (providers.length === 0) {
		warnings.push(
			'No providers configured. Nanocoder requires at least one provider to function.',
		);
	}

	for (const provider of providers) {
		if (!provider.name) {
			errors.push('Provider missing name');
		}

		if (!provider.models || provider.models.length === 0) {
			errors.push(`Provider "${provider.name}" has no models configured`);
		}

		// Validate base URL if present
		if (provider.baseUrl) {
			try {
				new URL(provider.baseUrl);
			} catch {
				errors.push(
					`Provider "${provider.name}" has invalid base URL: ${provider.baseUrl}`,
				);
			}
		}
	}

	// Validate MCP servers
	for (const [name, server] of Object.entries(mcpServers)) {
		if (!server.command) {
			errors.push(`MCP server "${name}" missing command`);
		}

		if (!server.args) {
			errors.push(`MCP server "${name}" missing args array`);
		}

		if (server.alwaysAllow && !Array.isArray(server.alwaysAllow)) {
			errors.push(
				`MCP server "${name}" has invalid alwaysAllow (must be an array of strings)`,
			);
		}

		if (Array.isArray(server.alwaysAllow)) {
			const invalidItems = server.alwaysAllow.filter(
				item => typeof item !== 'string',
			);
			if (invalidItems.length > 0) {
				errors.push(
					`MCP server "${name}" has non-string entries in alwaysAllow`,
				);
			}
		}
	}

	return {
		valid: errors.length === 0,
		errors,
		warnings,
	};
}

/**
 * Tests connectivity to a provider
 */
export async function testProviderConnection(
	provider: ProviderConfig,
	timeout = TIMEOUT_PROVIDER_CONNECTION_MS,
): Promise<ProviderTestResult> {
	// If no base URL, assume it's valid (will be validated when actually connecting)
	if (!provider.baseUrl) {
		return {
			providerName: provider.name,
			connected: true,
		};
	}

	try {
		// Only test localhost connections (don't want to spam cloud APIs)
		if (!isLocalURL(provider.baseUrl)) {
			return {
				providerName: provider.name,
				connected: true, // Assume cloud APIs are reachable
			};
		}

		// Test localhost connection with a simple fetch
		const controller = new AbortController();
		const timeoutId = setTimeout(() => {
			controller.abort();
		}, timeout);

		const response = await fetch(provider.baseUrl, {
			method: 'GET',
			signal: controller.signal,
		});

		clearTimeout(timeoutId);

		return {
			providerName: provider.name,
			connected: response.ok || response.status === 404, // 404 is ok, server is running
		};
	} catch (error) {
		return {
			providerName: provider.name,
			connected: false,
			error:
				error instanceof Error
					? error.message
					: 'Unknown error testing connection',
		};
	}
}

export interface ProviderWizardState {
	providers: ProviderConfig[];
	modeProviders?: Partial<Record<DevelopmentMode, ModeProviderConfig>>;
}

function asObject(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/**
 * Builds the agents.config.json content: `current` (the file as it is now)
 * with its providers and mode providers replaced. Every other setting, and
 * every provider field the wizard doesn't know, is kept.
 */
export function buildProviderConfigObject(
	state: ProviderWizardState,
	current?: unknown,
) {
	const root = asObject(current);
	const {modeProviders: _replaced, ...settings} = asObject(root.nanocoder);
	return {
		...root,
		nanocoder: {
			...settings,
			providers: state.providers,
			...(state.modeProviders && Object.keys(state.modeProviders).length > 0
				? {modeProviders: state.modeProviders}
				: {}),
		},
	};
}

/**
 * Builds the .mcp.json content (Claude Code format, servers as object keys):
 * `current` with its servers replaced. A server someone disabled stays
 * disabled; one the wizard adds is enabled.
 */
export function buildMcpConfigObject(
	mcpServers: Record<string, McpServerConfig>,
	current?: unknown,
) {
	return {
		...asObject(current),
		mcpServers: Object.fromEntries(
			Object.entries(mcpServers).map(([key, server]) => [
				key,
				{...server, enabled: server.enabled ?? true},
			]),
		) as Record<string, McpServerConfig>,
	};
}
