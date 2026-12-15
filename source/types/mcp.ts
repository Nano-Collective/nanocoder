import type {JSONSchema7} from 'ai';
import type {MCPServerConfig} from '@/types/config';

export type MCPTransportType = 'stdio' | 'websocket' | 'http';

export type MCPHealthStatus = 'connected' | 'unhealthy';

export interface MCPHealthChange {
	serverName: string;
	status: MCPHealthStatus;
	error?: string;
}

// MCPServer is MCPServerConfig without the source tracking field
export type MCPServer = Omit<MCPServerConfig, 'source'>;

export type MCPToolInputSchema = JSONSchema7;

export interface MCPTool {
	name: string;
	description?: string;
	inputSchema?: MCPToolInputSchema;
	serverName: string;
	/**
	 * The server's `annotations.readOnlyHint`, when it declares one. Only an
	 * explicit `true` counts — an absent hint is treated as "may mutate" so
	 * mode policy fails safe.
	 */
	readOnly?: boolean;
}

export interface MCPToolCatalogEntry {
	name: string;
	serverName: string;
	description: string;
	readOnly: boolean;
	isLoaded: boolean;
	inputSchema?: MCPToolInputSchema;
}

export interface MCPResource {
	uri: string;
	name: string;
	description?: string;
	mimeType?: string;
	serverName: string;
}

export interface MCPResourceContent {
	uri: string;
	mimeType?: string;
	text?: string;
	blob?: string;
}

export interface MCPPrompt {
	name: string;
	description?: string;
	arguments?: Array<{
		name: string;
		description?: string;
		required?: boolean;
	}>;
	serverName: string;
}

export interface MCPPromptMessage {
	role: 'user' | 'assistant';
	content: {
		type: 'text' | 'image' | 'resource';
		text?: string;
		data?: string;
		mimeType?: string;
	};
}

export interface MCPPromptResult {
	description?: string;
	messages: MCPPromptMessage[];
}

export interface MCPFailedServer {
	name: string;
	transport: string;
	/** Why the last connection attempt failed, with URL secrets removed. */
	error: string;
}

export interface MCPInitResult {
	serverName: string;
	success: boolean;
	toolCount?: number;
	resourceCount?: number;
	promptCount?: number;
	error?: string;
	/**
	 * Tools this server offered but that were not registered, because a
	 * built-in or custom tool already has the name. Set by
	 * `ToolManager.initializeMCP`, not by the MCP client.
	 */
	skippedTools?: string[];
}
