import {getAppConfig} from '@/config/index';
import {validateProjectConfigSecurity} from '@/config/validation';
import {CustomCommandLoader} from '@/custom-commands/loader';
import {EventRouter} from '@/events/event-router';
import {bootSkillPipeline} from '@/skills/bootstrap';
import {getSubagentLoader} from '@/subagents/subagent-loader';
import {ToolManager} from '@/tools/tool-manager';
import {getLogger} from '@/utils/logging';

const logger = getLogger();

/**
 * The tools and slash commands of a project folder other than the one the
 * agent was started in: built-in tools, that folder's custom tools, commands
 * and skills, and the MCP servers of its `.mcp.json` (with your global ones).
 * The launch folder's are set up once at startup by `initializePlain`.
 */
export interface FolderTools {
	toolManager: ToolManager;
	customCommandLoader: CustomCommandLoader;
	/**
	 * Set when the folder's MCP servers were still connecting when it stopped
	 * waiting for them; settles, never rejecting, once they are done.
	 */
	mcpConnecting?: Promise<void>;
}

/**
 * How long opening a folder's first session waits for its MCP servers. One
 * that never answers takes a minute to fail, and a client may give up on
 * `session/new` well before that.
 */
const MCP_CONNECT_WAIT_MS = 10_000;

/**
 * Sets up a folder's tools the way `initializePlain` does for the launch
 * folder. Must run inside a session context for `root`, so the config it reads
 * (MCP servers, tune) is that folder's. Failures are logged and leave the
 * folder with what did load, as at startup. MCP servers slower than
 * `mcpWaitMs` go on connecting in the background.
 */
export async function loadFolderTools(
	root: string,
	mcpWaitMs = MCP_CONNECT_WAIT_MS,
): Promise<FolderTools> {
	const toolManager = new ToolManager();
	const customCommandLoader = new CustomCommandLoader(root);

	try {
		const result = await bootSkillPipeline({
			projectRoot: root,
			toolManager,
			commandLoader: customCommandLoader,
			subagentLoader: getSubagentLoader(root),
			// Event sources are the daemon's; nothing is dispatched here.
			eventRouter: new EventRouter({dispatch: () => {}}),
		});
		for (const error of result.loadErrors) {
			logger.warn(
				`ACP folder ${root}: skill load error (${error.filePath ?? error.bundlePath}): ${error.message}`,
			);
		}
		for (const collision of result.registration.collisions) {
			logger.warn(
				`ACP folder ${root}: skill collision (${collision.skill} ${collision.kind}:${collision.name}): ${collision.message}`,
			);
		}
	} catch (error) {
		logger.warn(`ACP folder ${root}: skill pipeline failed: ${String(error)}`);
	}

	const config = getAppConfig();
	const {mcpServers} = config;
	if (!mcpServers || mcpServers.length === 0) {
		return {toolManager, customCommandLoader};
	}

	const connect = async () => {
		try {
			validateProjectConfigSecurity(mcpServers);
			await toolManager.initializeMCP(
				mcpServers,
				result => {
					if (result.success) {
						logger.info(
							`ACP folder ${root}: MCP server connected: ${result.serverName}`,
						);
					} else {
						logger.warn(
							`ACP folder ${root}: MCP server failed: ${result.serverName} (${result.error})`,
						);
					}
				},
				undefined,
				config.tune,
			);
		} catch (error) {
			logger.warn(
				`ACP folder ${root}: MCP initialization failed: ${String(error)}`,
			);
		}
	};
	const connecting = connect();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const connected = await Promise.race([
		connecting.then(() => true),
		new Promise<false>(resolve => {
			timer = setTimeout(() => resolve(false), mcpWaitMs);
		}),
	]);
	clearTimeout(timer);
	if (connected) return {toolManager, customCommandLoader};

	logger.warn(
		`ACP folder ${root}: MCP servers are still connecting after ${mcpWaitMs}ms; sessions open without them until they are ready`,
	);
	return {toolManager, customCommandLoader, mcpConnecting: connecting};
}
