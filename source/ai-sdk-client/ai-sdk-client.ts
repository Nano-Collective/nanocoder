import type {LanguageModel} from 'ai';
import type {Dispatcher} from 'undici';
import {mergeCodexModels} from '@/auth/codex-models';
import {getPrivacyPreference} from '@/config/preferences';
import {
	TIMEOUT_SOCKET_DEFAULT_MS,
	TIMEOUT_SOCKET_LOCAL_DEFAULT_MS,
} from '@/constants';
import {
	canImproveContextLimit,
	resolveModelContextLimit,
} from '@/models/index.js';
import type {
	AIProviderConfig,
	AISDKCoreTool,
	LLMChatResponse,
	LLMClient,
	Message,
	ModeOverrides,
	StreamCallbacks,
} from '@/types/index';
import {getLogger} from '@/utils/logging';
import {createDispatcher} from '@/utils/proxy-dispatcher';
import {isLocalURL} from '@/utils/url-utils';
import {handleChat} from './chat/chat-handler.js';
import {PrefixTracker} from './chat/prefix-tracker.js';
import {normalizeModelIdForRequest} from './model-id.js';
import {
	createProvider,
	discoverCodexModels,
	type TaggedProvider,
} from './providers/provider-factory.js';
import {getTlsConnectOptions} from './tls-config.js';

export class AISDKClient implements LLMClient {
	// Definite-assignment: populated by the async `create()` factory before
	// the client is handed to callers. The constructor only does sync setup.
	private provider!: TaggedProvider;
	private currentModel: string;
	private availableModels: string[];
	private providerConfig: AIProviderConfig;
	private undiciAgent: Dispatcher;
	private cachedContextSize: number;
	// True while the held size came from the catalogue or nowhere, so it is
	// worth re-resolving once a response shows the server has loaded the model.
	private contextSizeCanImprove = true;
	private maxRetries: number;
	// Placeholder map for callers that do not supply their own. The TUI hands
	// in its session map; --plain, ACP, subagents and helper calls (titles,
	// compaction) do not, and used to go out unscrubbed even with scrubbing on.
	// Kept per client so a placeholder in one reply still rehydrates when the
	// model echoes it back on a later turn.
	private readonly privacySessionMapRef: {current: Record<string, string>} = {
		current: {},
	};

	// Per client, matching what a single-slot local server caches: see
	// PrefixTracker for why helper calls on this client are tracked too.
	private readonly prefixTracker = new PrefixTracker();

	constructor(providerConfig: AIProviderConfig) {
		const logger = getLogger();

		this.providerConfig = providerConfig;
		this.availableModels = providerConfig.models;
		this.currentModel = providerConfig.models[0] || '';
		this.cachedContextSize = 0;
		// Default to 2 retries (same as AI SDK default), or use configured value
		this.maxRetries = providerConfig.maxRetries ?? 2;

		logger.info('AI SDK client initializing', {
			models: this.availableModels,
			defaultModel: this.currentModel,
			provider: providerConfig.name || 'unknown',
			baseUrl: providerConfig.config.baseURL ? '[REDACTED]' : undefined,
			maxRetries: this.maxRetries,
		});

		const {connectionPool} = this.providerConfig;
		const {requestTimeout, socketTimeout} = this.providerConfig;
		const effectiveSocketTimeout = socketTimeout ?? requestTimeout;
		const isLocal =
			providerConfig.config.baseURL &&
			isLocalURL(providerConfig.config.baseURL);
		const defaultTimeout = isLocal
			? TIMEOUT_SOCKET_LOCAL_DEFAULT_MS
			: TIMEOUT_SOCKET_DEFAULT_MS;
		const resolvedSocketTimeout =
			effectiveSocketTimeout === -1
				? 0
				: (effectiveSocketTimeout ?? defaultTimeout);

		this.undiciAgent = createDispatcher({
			connect: {
				timeout: resolvedSocketTimeout,
				...getTlsConnectOptions(this.providerConfig),
			},
			bodyTimeout: resolvedSocketTimeout,
			headersTimeout: resolvedSocketTimeout,
			keepAliveTimeout: connectionPool?.idleTimeout,
			keepAliveMaxTimeout: connectionPool?.cumulativeMaxIdleTimeout,
		});

		// Fetch context size asynchronously (don't block construction)
		void this.updateContextSize();
	}

	/**
	 * Fetch and cache context size from models.dev
	 */
	private async updateContextSize(refreshServerProbe = false): Promise<void> {
		const logger = getLogger();
		const model = this.currentModel;
		try {
			const resolved = await resolveModelContextLimit(model, {
				providerConfig: this.providerConfig,
				refreshServerProbe,
			});
			// The model may have changed while the lookup was in flight.
			if (model !== this.currentModel) return;
			this.cachedContextSize = resolved.limit || 0;
			this.contextSizeCanImprove = canImproveContextLimit(resolved.source);
		} catch (error) {
			logger.debug('Failed to get model context size', {
				model: this.currentModel,
				error,
			});
			this.cachedContextSize = 0;
			this.contextSizeCanImprove = true;
		}
	}

	static async create(providerConfig: AIProviderConfig): Promise<AISDKClient> {
		const client = new AISDKClient(providerConfig);
		// Async provider creation — lazily loads only the SDK package the
		// configured `sdkProvider` actually needs.
		client.provider = await createProvider(
			client.providerConfig,
			client.undiciAgent,
		);
		if (providerConfig.sdkProvider === 'chatgpt-codex') {
			client.availableModels = mergeCodexModels(
				client.availableModels,
				await discoverCodexModels(providerConfig),
			);
			client.currentModel ||= client.availableModels[0] ?? '';
		}
		return client;
	}

	setModel(model: string): void {
		const logger = getLogger();
		const previousModel = this.currentModel;

		this.currentModel = model;

		logger.info('Model changed', {
			previousModel,
			newModel: model,
			provider: this.providerConfig.name,
		});

		// Update context size when model changes
		this.contextSizeCanImprove = true;
		void this.updateContextSize();
	}

	getCurrentModel(): string {
		return this.currentModel;
	}

	getProviderConfig(): AIProviderConfig {
		return this.providerConfig;
	}

	getContextSize(): number {
		return this.cachedContextSize;
	}

	getMaxRetries(): number {
		return this.maxRetries;
	}

	getAvailableModels(): Promise<string[]> {
		return Promise.resolve(this.availableModels);
	}

	/**
	 * Stream chat with real-time token updates
	 */
	async chat(
		messages: Message[],
		tools: Record<string, AISDKCoreTool>,
		callbacks: StreamCallbacks,
		signal?: AbortSignal,
		modeOverrides?: ModeOverrides,
	): Promise<LLMChatResponse> {
		// Get the language model instance from the tagged provider.
		// GitHub Copilot requires routing: GPT-5+ → Responses API, others → Chat Completions.
		// ChatGPT/Codex always uses the Responses API.
		const model: LanguageModel = (() => {
			switch (this.provider.kind) {
				case 'chatgpt-codex':
					return this.provider.provider.responses(this.currentModel);
				case 'github-copilot':
					return this.currentModel.includes('gpt-5')
						? this.provider.provider.responses(this.currentModel)
						: this.provider.provider.chat(this.currentModel);
				case 'openai-compatible':
					return this.provider.provider(
						normalizeModelIdForRequest(
							this.providerConfig.config.baseURL,
							this.currentModel,
						),
					) as LanguageModel;
				case 'anthropic':
				case 'google':
					return this.provider.provider(this.currentModel) as LanguageModel;
			}
		})();

		// Delegate to chat handler
		const response = await handleChat({
			model,
			currentModel: this.currentModel,
			providerConfig: this.providerConfig,
			messages,
			tools,
			callbacks,
			signal,
			maxRetries: this.maxRetries,
			modeOverrides,
			// Prompt scrubbing is a user preference, so it applies to every
			// surface, not only the one that remembered to pass it through.
			privacySessionMapRef:
				modeOverrides?.privacySessionMapRef ?? this.privacySessionMapRef,
			privacyEnabled: modeOverrides?.privacyEnabled ?? getPrivacyPreference(),
			onPrivacyEvent: callbacks.onPrivacyEvent,
			prefixTracker: this.prefixTracker,
		});

		// Ollama reports the served window only once the model is loaded, which
		// the startup lookup could not know. Now that a response has arrived,
		// look again (fire and forget; the probe never throws).
		if (this.contextSizeCanImprove) {
			void this.updateContextSize(true);
		}
		return response;
	}

	clearContext(): Promise<void> {
		const logger = getLogger();

		logger.debug('AI SDK client context cleared', {
			model: this.currentModel,
			provider: this.providerConfig.name,
		});

		// No internal state to clear
		return Promise.resolve();
	}

	getTimeout(): number | undefined {
		return (
			this.providerConfig.socketTimeout ?? this.providerConfig.requestTimeout
		);
	}
}
