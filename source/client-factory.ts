import {existsSync, readFileSync} from 'fs';
import {join} from 'path';
import {AISDKClient} from '@/ai-sdk-client';
import {
	getCodexNoCredentialsMessage,
	loadCodexCredential,
} from '@/config/codex-credentials';
import {
	getCopilotNoCredentialsMessage,
	loadCopilotCredential,
} from '@/config/copilot-credentials';
import {getClosestConfigFile} from '@/config/index';
import {loadAllProviderConfigs} from '@/config/mcp-config-loader';
import {getConfigPath} from '@/config/paths';
import {loadPreferences} from '@/config/preferences';
import type {AIProviderConfig, LLMClient} from '@/types/index';
import {formatError} from '@/utils/error-formatter';
import {stripUtf8Bom} from '@/utils/strip-utf8-bom';
import {isLocalURL} from '@/utils/url-utils';

// Custom error class for configuration errors that need special UI handling
export class ConfigurationError extends Error {
	constructor(
		message: string,
		public configPath: string,
		public cwdPath?: string,
		public isEmptyConfig: boolean = false,
		public unreadableError?: string,
	) {
		super(message);
		this.name = 'ConfigurationError';
	}
}

export interface CreatedLLMClient {
	client: LLMClient;
	actualProvider: string;
	/**
	 * Set when nobody had chosen a provider and the first configured one could
	 * not be used: the reason it was skipped. Callers show it, and must not save
	 * `actualProvider` as the user's choice.
	 */
	skippedReason?: string;
}

export async function createLLMClient(
	provider?: string,
	model?: string,
	overrides?: Partial<
		Pick<AIProviderConfig, 'contextWindow' | 'contextWindows'>
	>,
	options: {strictProvider?: boolean} = {},
): Promise<CreatedLLMClient> {
	// Check if agents.config.json exists
	const agentsJsonPath = getClosestConfigFile('agents.config.json');
	const hasConfigFile = existsSync(agentsJsonPath);

	// Use AI SDK - it handles both tool-calling and non-tool-calling models
	return createAISDKClient(
		provider,
		model,
		hasConfigFile,
		overrides,
		options.strictProvider,
	);
}

async function createAISDKClient(
	requestedProvider?: string,
	requestedModel?: string,
	hasConfigFile = true,
	overrides?: Partial<
		Pick<AIProviderConfig, 'contextWindow' | 'contextWindows'>
	>,
	strictProvider = false,
): Promise<CreatedLLMClient> {
	// Load provider configs
	const providers = loadProviderConfigs();

	const configPath = getClosestConfigFile('agents.config.json');
	const cwd = process.cwd();
	const isInCwd = configPath.startsWith(cwd);
	const cwdPath = !isInCwd ? join(cwd, 'agents.config.json') : undefined;

	if (providers.length === 0) {
		if (!hasConfigFile) {
			throw new ConfigurationError(
				'No agents.config.json found',
				configPath,
				cwdPath,
				false,
			);
		} else {
			let unreadableError: string | undefined;
			const projectFile = join(cwd, 'agents.config.json');
			const globalFile = join(getConfigPath(), 'agents.config.json');
			const filesToCheck = [projectFile, globalFile, configPath].filter(
				(file, index, self) => existsSync(file) && self.indexOf(file) === index,
			);
			for (const file of filesToCheck) {
				try {
					JSON.parse(stripUtf8Bom(readFileSync(file, 'utf-8')));
				} catch (err) {
					unreadableError = `unreadable: ${file}: ${err instanceof Error ? err.message : String(err)}`;
					break;
				}
			}
			throw new ConfigurationError(
				unreadableError || 'No providers configured in agents.config.json',
				configPath,
				cwdPath,
				!unreadableError,
				unreadableError,
			);
		}
	}

	const resolveProviderName = (providerName?: string): string | undefined => {
		if (!providerName) {
			return undefined;
		}

		const matches = providers.filter(
			provider => provider.name.toLowerCase() === providerName.toLowerCase(),
		);

		if (matches.length > 1) {
			const availableProviders = providers.map(p => p.name).join(', ');
			throw new ConfigurationError(
				`Provider '${providerName}' is ambiguous. Found multiple case-insensitive matches: ${matches.map(m => m.name).join(', ')}. Available providers: ${availableProviders}`,
				configPath,
				cwdPath,
				false,
			);
		}

		return matches[0]?.name;
	};

	// Determine which provider to try first
	let targetProvider: string;
	let isChosen = strictProvider;
	if (requestedProvider) {
		const resolvedRequestedProvider = resolveProviderName(requestedProvider);
		if (!resolvedRequestedProvider) {
			const availableProviders = providers.map(p => p.name).join(', ');
			throw new ConfigurationError(
				`Provider '${requestedProvider}' not found in agents.config.json. Available providers: ${availableProviders}`,
				configPath,
				cwdPath,
				false,
			);
		}
		targetProvider = resolvedRequestedProvider;
		isChosen = true;
	} else {
		// Use preferences or default to first available provider
		const savedProvider = resolveProviderName(loadPreferences().lastProvider);
		targetProvider = savedProvider ?? providers[0].name;
		isChosen ||= savedProvider !== undefined;
	}

	// Validate model exists in the target provider's model list if specified
	if (requestedModel) {
		const resolvedProviderConfig =
			providers.find(p => p.name === targetProvider) || providers[0];
		if (
			resolvedProviderConfig &&
			resolvedProviderConfig.sdkProvider !== 'chatgpt-codex' &&
			resolvedProviderConfig.models.length > 0 &&
			!resolvedProviderConfig.models.includes(requestedModel)
		) {
			const availableModels = resolvedProviderConfig.models.join(', ');
			throw new ConfigurationError(
				`Model '${requestedModel}' not available for provider '${resolvedProviderConfig.name}'. Available models: ${availableModels}`,
				configPath,
				cwdPath,
				false,
			);
		}
	}

	// A provider the user requested or saved must not silently send prompts to a
	// different one when it can't be used. Only the unset default, where nothing
	// was chosen, tries the other configured providers.
	const availableProviders = providers.map(p => p.name);
	const providerOrder = isChosen
		? [targetProvider]
		: [targetProvider, ...availableProviders.filter(p => p !== targetProvider)];

	const errors: string[] = [];

	for (const providerType of providerOrder) {
		try {
			const providerConfig = providers.find(p => p.name === providerType);
			if (!providerConfig) {
				continue;
			}

			const effectiveProviderConfig = overrides
				? {...providerConfig, ...overrides}
				: providerConfig;

			// Validate credentials (sync, no network calls)
			validateProviderCredentials(effectiveProviderConfig);

			const client = await AISDKClient.create(effectiveProviderConfig);

			// Set model if specified
			if (requestedModel) {
				if (
					effectiveProviderConfig.sdkProvider === 'chatgpt-codex' &&
					!effectiveProviderConfig.models.includes(requestedModel) &&
					!(await client.getAvailableModels()).includes(requestedModel)
				) {
					throw new ConfigurationError(
						`Model '${requestedModel}' not available for provider '${effectiveProviderConfig.name}'. Available models: ${(await client.getAvailableModels()).join(', ')}`,
						configPath,
						cwdPath,
						false,
					);
				}
				client.setModel(requestedModel);
			}

			return {
				client,
				actualProvider: providerType,
				...(errors.length > 0 ? {skippedReason: errors.join('; ')} : {}),
			};
		} catch (error: unknown) {
			const errorMessage = formatError(error);
			errors.push(`${providerType}: ${errorMessage}`);
		}
	}

	// If we get here, all providers failed
	if (!hasConfigFile) {
		const combinedError = `No providers available: ${
			errors[0]?.split(': ')[1] || 'Unknown error'
		}\n\nPlease create an agents.config.json file with provider configuration.`;
		throw new Error(combinedError);
	} else {
		const failureSummary = strictProvider
			? `Explicitly requested provider '${targetProvider}' failed:`
			: isChosen && providers.length > 1
				? `Provider '${targetProvider}' can't be used. Nothing was sent to another provider:`
				: 'All configured providers failed:';
		const combinedError = `${failureSummary}\n${errors
			.map(e => `• ${e}`)
			.join(
				'\n',
			)}\n\nPlease check your provider configuration in agents.config.json`;
		throw new Error(combinedError);
	}
}

/**
 * Translate user-facing `ProviderConfig` entries (the shape stored in
 * `agents.config.json`) into the resolved `AIProviderConfig` shape consumed
 * by the AI SDK client. Exported so tests can assert the translation —
 * notably that the `openrouter` block is threaded through cleanly.
 */
export function loadProviderConfigs(): AIProviderConfig[] {
	// Use the new hierarchical provider loading system to get providers from all levels
	const allProviderConfigs = loadAllProviderConfigs();

	return allProviderConfigs.map(provider => ({
		name: provider.name,
		type: 'openai' as const,
		models: provider.models || [],
		pricing: provider.pricing,
		contextWindow: provider.contextWindow,
		contextWindows: provider.contextWindows,
		maxOutputTokens: provider.maxOutputTokens,
		// Both documented provider settings; leaving them out of this mapping
		// made `promptCaching: false` and a custom `maxRetries` silently inert.
		promptCaching: provider.promptCaching as boolean | undefined,
		maxRetries: provider.maxRetries,
		requestTimeout: provider.requestTimeout,
		socketTimeout: provider.socketTimeout,
		connectionPool: provider.connectionPool,
		// Tool configuration
		disableTools: provider.disableTools,
		disableToolModels: provider.disableToolModels,
		// SDK provider package to use
		sdkProvider: provider.sdkProvider,
		extraBody: provider.extraBody,
		supportsReasoningEffort: provider.supportsReasoningEffort,
		// OpenRouter-specific request body fields (provider routing, plugins,
		// reasoning, etc.). Always-on for the OpenRouter provider — never gated
		// by tune so users get consistent routing across sessions.
		openrouter: provider.openrouter,
		// Per-provider tune defaults, layered between top-level config and
		// preferences by resolveTune.
		tune: provider.tune,
		config: {
			baseURL: provider.baseUrl,
			// Only local servers get a placeholder key. A hosted provider without
			// one keeps it unset so validateProviderCredentials can reject it.
			apiKey:
				provider.apiKey ||
				(provider.baseUrl && isLocalURL(provider.baseUrl)
					? 'dummy-key'
					: undefined),
			caCertPath: provider.caCertPath,
			// organizationId is sugar for the OpenAI-Organization header; an
			// explicit header of the same name in `headers` wins.
			headers: {
				...(provider.organizationId
					? {'OpenAI-Organization': provider.organizationId}
					: {}),
				...provider.headers,
			},
			includeUsage:
				typeof provider.includeUsage === 'boolean'
					? provider.includeUsage
					: undefined,
		},
	}));
}

/**
 * Validate that the provider has the credentials it needs. No network
 * calls — connectivity is verified on first actual LLM request, where
 * the error handling already exists. This keeps boot fast and avoids
 * blocking on local servers (Ollama) or remote APIs that might be slow.
 */
function validateProviderCredentials(providerConfig: AIProviderConfig): void {
	// GitHub Copilot: require stored credential
	if (providerConfig.sdkProvider === 'github-copilot') {
		const credential = loadCopilotCredential(providerConfig.name);
		if (!credential?.oauthToken) {
			throw new Error(getCopilotNoCredentialsMessage(providerConfig.name));
		}
		return;
	}

	// ChatGPT/Codex: require stored credential
	if (providerConfig.sdkProvider === 'chatgpt-codex') {
		const credential = loadCodexCredential(providerConfig.name);
		if (!credential?.accessToken) {
			throw new Error(getCodexNoCredentialsMessage(providerConfig.name));
		}
		return;
	}

	// A hosted provider needs a credential: an API key or authentication headers.
	// Local servers get a pass. OpenAI-Organization picks an organization, it doesn't
	// authenticate, so it doesn't count (it is also what `organizationId` adds).
	const {apiKey, baseURL, headers} = providerConfig.config;
	const hasAuthHeaders = Object.entries(headers ?? {}).some(
		([name, value]) =>
			Boolean(value) && name.toLowerCase() !== 'openai-organization',
	);
	if (!apiKey && !hasAuthHeaders && !(baseURL && isLocalURL(baseURL))) {
		throw new Error(
			'No credentials for this hosted provider: set `apiKey` in agents.config.json ' +
				"(any non-empty value if the server doesn't check one) or authentication `headers`",
		);
	}
}
