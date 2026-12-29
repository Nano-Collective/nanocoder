import type {CustomCommandLoader} from '@/custom-commands/loader';
import type {ToolManager} from '@/tools/tool-manager';
import type {DevelopmentMode, LLMClient} from '@/types/index';

export interface AcpInitContext {
	client: LLMClient;
	toolManager: ToolManager;
	customCommandLoader: CustomCommandLoader;
	provider: string;
	model: string;
	/**
	 * Starting mode of every session (`--mode`). When unset, a session starts
	 * in its folder's `nanocoder.defaultMode`, then `auto-accept`.
	 */
	initialMode?: DevelopmentMode;
	/**
	 * The directory the server was started in, after its own trust check
	 * passed (`--trust-directory` included). When set, a session in any other
	 * directory is refused unless that directory is trusted too.
	 */
	launchDirectory?: string;
	/** Bypass trust checks for additional working directories for this run. */
	trustDirectory?: boolean;
}

/**
 * A server waiting for folder trust or its first provider. A trusted folder
 * with no providers returns undefined from start until setup succeeds.
 */
export interface AcpPendingStart {
	needsProvider?: boolean;
	trustDirectory?: boolean;
	launchDirectory: string;
	start: () => Promise<AcpInitContext | undefined>;
}
