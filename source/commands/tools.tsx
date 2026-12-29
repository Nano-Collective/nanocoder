/**
 * /tools Command
 *
 * Lists every tool currently registered, grouped by source: built-in, MCP,
 * and custom (file-based). Lets users verify which tools the model has
 * access to in the current session.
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

export function groupTools(toolManager: ToolManager): GroupedTools {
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
		// Bundle-form skill tools: tagged with `ownerSkill` via the registrar.
		// When their bundle sets `tools_visibility.default: global` they
		// belong in /tools's Custom group alongside flat-form tools.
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
			// A tool stays registered while its server is unhealthy, so that an
			// outage does not rewrite the request's tool schemas (#1574) — which
			// would otherwise list it here as though it were usable.
			mcp.push({
				name,
				server: mcpInfo.serverName,
				unavailable: toolManager.isUnavailableMcpTool(name),
			});
			continue;
		}
		builtin.push(name);
	}
	// With on-demand discovery most MCP tools sit in the catalog until the
	// model loads one, so the registry alone would show MCP as empty.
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
	return {builtin, mcp, custom};
}

function ToolsView({toolManager}: {toolManager: ToolManager | null}) {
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

	const {builtin, mcp, custom} = groupTools(toolManager);
	const total = builtin.length + mcp.length + custom.length;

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

/** The read-only part of /tools: every subcommand that only shows something. */
const toolsView: Command = {
	name: 'tools',
	description:
		'List available tools (built-in, MCP, custom). Subcommand: create <name>',
	handler: (args, _messages, _metadata) => {
		// `/tools create` runs in `toolsCommand.run`; a caller that uses this
		// view directly with `create` gets the usage rather than a list.
		if (args[0] === 'create') {
			return Promise.resolve(
				infoMsg(
					'Usage: /tools create <name>\nExample: /tools create k8s-pods\n\nThis creates a new custom tool file under .nanocoder/tools/ and starts an AI-assisted session to write its content.',
					'tools',
				),
			);
		}

		const toolManager = getToolManager();
		return Promise.resolve(
			React.createElement(ToolsView, {
				key: generateKey('tools'),
				toolManager,
			}),
		);
	},
};

/**
 * /tools. `create` write files and may start a design
 * conversation, so they run with app state; everything else is `toolsView`.
 */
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
