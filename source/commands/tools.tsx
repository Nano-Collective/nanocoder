/**
 * /tools Command
 *
 * Lists registered tools grouped by source and supports searching
 * by tool name, MCP server name, or owning skill.
 */

import {Box, Text} from 'ink';
import React from 'react';
import {createToolFile} from '@/commands/create-scaffold';
import {infoMsg} from '@/components/message-factory';
import {TitledBoxWithPreferences} from '@/components/ui/titled-box';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {getToolManager} from '@/message-handler';
import {findSkill} from '@/skills/skill-registry';
import type {ToolManager} from '@/tools/tool-manager';
import type {Command, StatefulCommand} from '@/types/index';
import {generateKey} from '@/utils/key-generator';

export interface GroupedTools {
	builtin: string[];
	mcp: Array<{
		name: string;
		server?: string;
		unavailable?: boolean;
		onDemand?: boolean;
	}>;
	custom: Array<{
		name: string;
		source: 'personal' | 'project' | 'built-in';
		ownerSkill?: string;
	}>;
}

export function groupTools(toolManager: ToolManager, query = ''): GroupedTools {
	const all = toolManager.getToolNames().sort();
	const builtin: string[] = [];
	const mcp: GroupedTools['mcp'] = [];
	const custom: GroupedTools['custom'] = [];

	for (const name of all) {
		if (toolManager.isCustomTool(name)) {
			const info = toolManager.getCustomToolInfo(name);
			custom.push({name, source: info?.source ?? 'project'});
			continue;
		}

		// Bundle-form skill tools belong in the Custom group.
		const ownerSkill = toolManager.getOwnerSkill(name);

		if (ownerSkill) {
			const skill = findSkill(ownerSkill);

			custom.push({
				name,
				source: skill?.source.priority ?? 'project',
				ownerSkill,
			});

			continue;
		}

		const mcpInfo = toolManager.getMCPToolInfo(name);

		if (mcpInfo.isMCPTool) {
			// Keep unavailable tools visible during server outages.
			mcp.push({
				name,
				server: mcpInfo.serverName,
				unavailable: toolManager.isUnavailableMcpTool(name),
			});

			continue;
		}

		builtin.push(name);
	}

	// Include visible on-demand tools without loading their schemas.
	const listed = new Set(mcp.map(t => t.name));

	for (const entry of toolManager.getMcpCatalog().getVisibleUnloaded()) {
		if (listed.has(entry.name)) continue;

		mcp.push({
			name: entry.name,
			server: entry.serverName,
			unavailable: toolManager.isUnavailableMcpTool(entry.name),
			onDemand: true,
		});
	}

	mcp.sort((a, b) => a.name.localeCompare(b.name));

	const term = query.trim().toLowerCase();

	if (!term) {
		return {builtin, mcp, custom};
	}

	const matches = (value?: string) =>
		value?.toLowerCase().includes(term) ?? false;

	return {
		builtin: builtin.filter(matches),
		mcp: mcp.filter(t => matches(t.name) || matches(t.server)),
		custom: custom.filter(t => matches(t.name) || matches(t.ownerSkill)),
	};
}

function ToolsView({
	toolManager,
	query,
}: {
	toolManager: ToolManager | null;
	query: string;
}) {
	const boxWidth = useTerminalWidth();
	const {colors} = useTheme();

	if (!toolManager) {
		return (
			<TitledBoxWithPreferences
				title="Tools"
				width={boxWidth}
				borderColor={colors.primary}
				paddingX={2}
				paddingY={1}
				flexDirection="column"
				marginBottom={1}
			>
				<Text color={colors.text}>Tool manager not yet initialized.</Text>
			</TitledBoxWithPreferences>
		);
	}

	const {builtin, mcp, custom} = groupTools(toolManager, query);
	const total = builtin.length + mcp.length + custom.length;

	if (query && total === 0) {
		return <Text color={colors.secondary}>No matching tools.</Text>;
	}

	return (
		<TitledBoxWithPreferences
			title={`Tools (${total})`}
			width={boxWidth}
			borderColor={colors.primary}
			paddingX={2}
			paddingY={1}
			flexDirection="column"
			marginBottom={1}
		>
			<Box marginBottom={1}>
				<Text color={colors.primary} bold>
					Built-in ({builtin.length})
				</Text>
			</Box>

			{builtin.length === 0 ? (
				<Text color={colors.secondary}>(none)</Text>
			) : (
				<Text color={colors.text}>{builtin.join(', ')}</Text>
			)}

			<Box marginTop={1} marginBottom={1}>
				<Text color={colors.primary} bold>
					MCP ({mcp.length})
				</Text>
			</Box>

			{mcp.length === 0 ? (
				<Text color={colors.secondary}>(none)</Text>
			) : (
				mcp.map(t => (
					<Text key={t.name} color={colors.text}>
						› {t.name}
						{t.server ? (
							<Text color={colors.secondary}> ({t.server})</Text>
						) : null}
						{t.onDemand ? (
							<Text color={colors.secondary}> • loads on demand</Text>
						) : null}
						{t.unavailable ? (
							<Text color={colors.warning}> • server unreachable</Text>
						) : null}
					</Text>
				))
			)}

			<Box marginTop={1} marginBottom={1}>
				<Text color={colors.primary} bold>
					Custom ({custom.length})
				</Text>
			</Box>

			{custom.length === 0 ? (
				<Text color={colors.secondary}>(none)</Text>
			) : (
				custom.map(t => (
					<Text key={t.name} color={colors.text}>
						› {t.name}{' '}
						<Text color={colors.secondary}>
							({t.ownerSkill ? `skill:${t.ownerSkill}, ` : ''}
							{t.source})
						</Text>
					</Text>
				))
			)}
		</TitledBoxWithPreferences>
	);
}

/** Read-only operations for the tools command. */
const toolsView: Command = {
	name: 'tools',
	description:
		'List available tools (built-in, MCP, custom). Subcommands: search <text>, create <name>',
	handler: (args, _messages, _metadata) => {
		if (args[0] === 'create') {
			return Promise.resolve(
				infoMsg(
					'Usage: /tools create <name>\nExample: /tools create k8s-pods\n\nThis creates a new custom tool file under .nanocoder/tools/ and starts an AI-assisted session to write its content.',
					'tools',
				),
			);
		}

		const search = args[0] === 'search';
		const query = search ? args.slice(1).join(' ').trim() : '';

		if (search && !query) {
			return Promise.resolve(infoMsg('Usage: /tools search <text>', 'tools'));
		}

		const toolManager = getToolManager();

		return Promise.resolve(
			React.createElement(ToolsView, {
				key: generateKey('tools'),
				toolManager,
				query,
			}),
		);
	},
};

/** File creation requires app state. Listing and searching are read-only. */
export const toolsCommand: StatefulCommand = {
	name: toolsView.name,
	description: toolsView.description,
	run: async context => {
		const [sub, name] = context.rawArgs;

		if (sub === 'create') {
			return createToolFile(name, context);
		}

		return {
			show: await toolsView.handler(
				context.rawArgs,
				context.messages,
				context.handlerMetadata(),
			),
		};
	},
};
