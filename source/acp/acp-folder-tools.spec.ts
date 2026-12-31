import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {loadFolderTools} from '@/acp/acp-folder-tools';
import {createSessionContext, runInSessionContext} from '@/services/session-context';

console.log('\nacp-folder-tools.spec.ts');

test.serial('loadFolderTools - does not wait for an MCP server that never answers', async t => {
	const root = mkdtempSync(join(tmpdir(), 'nanocoder-folder-tools-'));
	try {
		// Reads its input and never replies; the handshake gives up after 1.5 s.
		writeFileSync(
			join(root, '.mcp.json'),
			JSON.stringify({
				mcpServers: {
					silent: {
						transport: 'stdio',
						command: process.execPath,
						args: ['-e', 'process.stdin.resume()'],
						timeout: 1500,
					},
				},
			}),
		);
		await runInSessionContext(createSessionContext(root), async () => {
			const tools = await loadFolderTools(root, 50);
			t.truthy(tools.mcpConnecting, 'returned while it was still connecting');
			t.true(tools.toolManager.hasTool('read_file'));
			await t.notThrowsAsync(tools.mcpConnecting!);
			await tools.toolManager.disconnectMCP();
		});
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

test.serial('loadFolderTools - a folder without MCP servers has nothing left connecting', async t => {
	const root = mkdtempSync(join(tmpdir(), 'nanocoder-folder-tools-'));
	try {
		const tools = await runInSessionContext(createSessionContext(root), () =>
			loadFolderTools(root),
		);
		t.is(tools.mcpConnecting, undefined);
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});
