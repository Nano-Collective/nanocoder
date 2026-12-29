import {pathToFileURL} from 'node:url';
import {getAppConfig} from '@/config/index';
import {getLSPManager, type LSPInitResult} from './lsp-manager';

/** Starts the configured and auto-discovered language servers for the session. */
export async function startConfiguredLSPServers(
	onProgress?: (result: LSPInitResult) => void,
): Promise<LSPInitResult[]> {
	const config = getAppConfig();
	const autoDiscover = config.lsp?.autoDiscover !== false;
	const servers = config.lspServers?.map(server => ({
		name: server.name,
		command: server.command,
		args: server.args,
		languages: server.languages,
		env: server.env,
	}));
	const manager = await getLSPManager({
		rootUri: pathToFileURL(process.cwd()).href,
		autoDiscover,
		servers,
	});
	return manager.initialize({autoDiscover, servers, onProgress});
}
