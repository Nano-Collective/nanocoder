import {ConfigurationError, createLLMClient} from '@/client-factory';
import {commandRegistry} from '@/commands';
import {lazyCommands} from '@/commands/lazy-registry';
import {getAppConfig} from '@/config/index';
import {loadAllProviderConfigs} from '@/config/mcp-config-loader';
import {
	getLastUsedModel,
	loadPreferences,
	updateLastUsed,
} from '@/config/preferences';
import {getActiveProfile} from '@/config/profile';
import {validateProjectConfigSecurity} from '@/config/validation';
import {CustomCommandLoader} from '@/custom-commands/loader';
import {resolveStartupProvider} from '@/hooks/startup-provider';
import {setAvailableSubagents} from '@/input/prompt-processor';
import {startConfiguredLSPServers} from '@/lsp/start-configured';
import {
	setCommandLoaderGetter,
	setToolManagerGetter,
	setToolRegistryGetter,
} from '@/message-handler';
import {writeStatus} from '@/plain/writer';
import {setAutoCommitClient} from '@/services/auto-commit';
import {
	recordSubagentApiCallForStats,
	SubagentExecutor,
} from '@/subagents/subagent-executor';
import {getSubagentLoader} from '@/subagents/subagent-loader';
import {setAgentToolExecutor, setAvailableAgentNames} from '@/tools/agent-tool';
import {describeSkippedMCPTools, ToolManager} from '@/tools/tool-manager';
import type {DevelopmentMode, LLMClient, MCPInitResult} from '@/types/index';

export class MissingProviderError extends Error {}

export interface PlainInitResult {
	client: LLMClient;
	toolManager: ToolManager;
	customCommandLoader: CustomCommandLoader;
	provider: string;
	model: string;
}

export interface PlainInitOptions {
	cliProvider?: string;
	cliModel?: string;
	/** The run's mode, so its subagents are offered what the main agent is. */
	developmentMode?: DevelopmentMode;
	/** Avoid changing the user's last-provider/model preference for a scoped run. */
	persistSelection?: boolean;
	/** Start language servers so the LSP tools work; only `run` / `--plain` ask. */
	startLanguageServers?: boolean;
}

/**
 * Framework-agnostic equivalent of useAppInitialization for the plain
 * non-interactive runtime. Replaces React state setters with stderr status
 * lines and throws on configuration failures (no interactive recovery
 * surface in plain mode).
 */
export async function initializePlain(
	options: PlainInitOptions = {},
): Promise<PlainInitResult> {
	const toolManager = new ToolManager();
	const customCommandLoader = new CustomCommandLoader();
	const preferences = loadPreferences();

	setToolRegistryGetter(() => toolManager.getToolRegistry());
	setToolManagerGetter(() => toolManager);
	setCommandLoaderGetter(() => customCommandLoader);
	commandRegistry.registerLazy(lazyCommands);

	const activeProfile = getActiveProfile();
	// Same rule as the TUI: a saved provider that has since been renamed or
	// removed falls back to the first configured one instead of failing the
	// run; an explicit --provider stays strict.
	const {provider: preferredProvider, staleName} = resolveStartupProvider(
		options.cliProvider,
		undefined,
		preferences.lastProvider,
		loadAllProviderConfigs().map(p => p.name),
		activeProfile?.provider,
	);
	if (staleName) {
		writeStatus(
			`Saved provider '${staleName}' is not in agents.config.json — falling back to the first configured provider.`,
		);
	}
	const preferredModel = options.cliModel || activeProfile?.model;

	let client: LLMClient;
	let actualProvider: string;
	let skippedReason: string | undefined;
	try {
		const result = await createLLMClient(
			preferredProvider,
			preferredModel,
			undefined,
			{strictProvider: Boolean(options.cliProvider)},
		);
		client = result.client;
		actualProvider = result.actualProvider;
		skippedReason = result.skippedReason;
	} catch (error) {
		if (error instanceof ConfigurationError) {
			if (error.unreadableError) {
				throw new Error(error.unreadableError);
			}
			if (
				error.isEmptyConfig ||
				error.message.includes('No providers configured')
			)
				throw new MissingProviderError(
					'No providers configured. Run nanocoder interactively to set them up.',
				);
			throw new Error(error.message);
		}
		throw new Error(`Failed to initialize provider: ${String(error)}`);
	}

	if (skippedReason) {
		writeStatus(
			`Using provider '${actualProvider}' because an earlier one can't be used (${skippedReason}).`,
		);
	}

	let finalModel: string;
	if (preferredModel) {
		finalModel = client.getCurrentModel();
	} else {
		const lastUsedModel = getLastUsedModel(actualProvider);
		if (lastUsedModel) {
			const availableModels = await client.getAvailableModels();
			if (availableModels.includes(lastUsedModel)) {
				client.setModel(lastUsedModel);
				finalModel = lastUsedModel;
			} else {
				finalModel = client.getCurrentModel();
			}
		} else {
			finalModel = client.getCurrentModel();
		}
	}

	// A fallback is not the user's choice, so it never becomes the saved provider.
	if (options.persistSelection !== false && !staleName && !skippedReason) {
		updateLastUsed(actualProvider, finalModel);
	}
	setAutoCommitClient(client);

	const subagentExecutor = new SubagentExecutor(
		toolManager,
		client,
		// No fixed root: an ACP session's subagents load from its own folder.
		undefined,
		options.developmentMode ?? 'normal',
		recordSubagentApiCallForStats,
	);
	setAgentToolExecutor(subagentExecutor);

	const subagentLoader = getSubagentLoader();

	// Unified skill boot: drives the legacy loaders (commands / subagents /
	// custom tools) and the bundle loader through a single pipeline. Event
	// sources are not started in plain mode (the daemon owns those).
	try {
		const {EventRouter} = await import('@/events/event-router');
		const {bootSkillPipeline} = await import('@/skills/bootstrap');
		const router = new EventRouter({dispatch: () => {}});
		const result = await bootSkillPipeline({
			projectRoot: process.cwd(),
			toolManager,
			commandLoader: customCommandLoader,
			subagentLoader,
			eventRouter: router,
		});
		for (const err of result.loadErrors) {
			if (err.reported) continue;
			const where = err.filePath ?? err.bundlePath;
			writeStatus(`Skill load error (${where}): ${err.message}`);
		}
		for (const c of result.registration.collisions) {
			writeStatus(
				`Skill collision (${c.skill} ${c.kind}:${c.name}): ${c.message}`,
			);
		}
		for (const warning of result.deprecations) {
			writeStatus(warning);
		}
	} catch (error) {
		writeStatus(`Failed to boot skill pipeline: ${String(error)}`);
	}

	const availableAgents = await subagentLoader.listSubagents();
	const agentSummaries = availableAgents.map(a => ({
		name: a.name,
		description: a.description,
	}));
	setAvailableSubagents(agentSummaries);
	setAvailableAgentNames(agentSummaries);

	await Promise.all([
		initializeMCP(toolManager),
		options.startLanguageServers ? initializeLSP() : undefined,
	]);

	return {
		client,
		toolManager,
		customCommandLoader,
		provider: actualProvider,
		model: finalModel,
	};
}

// Awaited rather than left in the background as the TUI does: a run can
// call the LSP tools on its first step, before startup would finish.
async function initializeLSP(): Promise<void> {
	const configured = new Set(
		getAppConfig().lspServers?.map(server => server.name) ?? [],
	);
	try {
		await startConfiguredLSPServers(result => {
			if (result.success) {
				writeStatus(`LSP server connected: ${result.serverName}`);
			} else if (configured.has(result.serverName)) {
				writeStatus(
					`LSP server failed: ${result.serverName} (${result.error})`,
				);
			}
		});
	} catch (error) {
		writeStatus(`LSP initialization error: ${String(error)}`);
	}
}

async function initializeMCP(toolManager: ToolManager): Promise<void> {
	const config = getAppConfig();
	if (!config.mcpServers || config.mcpServers.length === 0) return;

	validateProjectConfigSecurity(config.mcpServers);

	const onProgress = (result: MCPInitResult) => {
		if (result.success) {
			writeStatus(`MCP server connected: ${result.serverName}`);
		} else {
			writeStatus(`MCP server failed: ${result.serverName} (${result.error})`);
		}
	};

	try {
		const results = await toolManager.initializeMCP(
			config.mcpServers,
			onProgress,
			undefined,
			config.tune,
		);
		for (const result of results) {
			const warning = describeSkippedMCPTools(result);
			if (warning) writeStatus(warning);
		}
	} catch (error) {
		writeStatus(`MCP initialization error: ${String(error)}`);
	}
}
