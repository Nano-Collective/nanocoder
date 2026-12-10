import {getToolJsonSchema} from '@/tools/runtime/schema-validate';
import {withValidation} from '@/tools/runtime/tool-validation';
import type {
	AISDKCoreTool,
	NanocoderToolExport,
	StreamingFormatter,
	ToolEntry,
	ToolExecutionContext,
	ToolFormatter,
	ToolHandler,
	ToolSource,
	ToolValidator,
} from '@/types/index';

/**
 * Group order for the tools a request offers. Built-ins come first and keep
 * the order they were authored in, so the prompt and the schema array look the
 * way they always have; the groups that load unpredictably follow, each sorted
 * by name. See `ToolSource`.
 */
const SOURCE_RANK: Record<ToolSource, number> = {
	builtin: 0,
	custom: 1,
	skill: 2,
	mcp: 3,
};

/**
 * Code-unit comparison, not `localeCompare`: the order has to be the same on
 * every machine that runs this, and `localeCompare` is locale-dependent — the
 * one thing a deterministic order cannot afford.
 */
function compare(a: string, b: string): number {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}

/**
 * The visible entries in a stable order: groups by `SOURCE_RANK`, built-ins
 * left in the order they registered, and everything else sorted — skill tools
 * grouped by the skill that owns them, the rest by name.
 *
 * Returns the map unchanged when nothing but built-ins is registered, which is
 * the common case and already in its final order.
 */
function orderBySource(
	entries: Map<string, ToolEntry>,
): Map<string, ToolEntry> {
	let needsOrdering = false;
	for (const entry of entries.values()) {
		if (entry.source && entry.source !== 'builtin') {
			needsOrdering = true;
			break;
		}
	}
	if (!needsOrdering) return entries;

	const indexed = [...entries].map(([name, entry], index) => ({
		name,
		entry,
		index,
		rank: SOURCE_RANK[entry.source ?? 'builtin'],
	}));

	// `sort` is stable, so built-ins — which compare equal below — keep their
	// registration order without needing the index as a tiebreak.
	indexed.sort((a, b) => {
		if (a.rank !== b.rank) return a.rank - b.rank;
		if (a.rank === SOURCE_RANK.builtin) return a.index - b.index;
		if (a.rank === SOURCE_RANK.skill) {
			const owner = compare(a.entry.ownerSkill ?? '', b.entry.ownerSkill ?? '');
			if (owner !== 0) return owner;
		}
		return compare(a.name, b.name);
	});

	return new Map(indexed.map(item => [item.name, item.entry]));
}

/**
 * Helper class to encapsulate tool registry management
 *
 * This class provides structured access to tool metadata and eliminates
 * the need to manage multiple separate registries manually.
 *
 * Benefits:
 * - Single source of truth for all tool metadata
 * - Type-safe access to tool components
 * - Cleaner API for tool registration and lookup
 * - Easier to extend with future metadata
 */
export class ToolRegistry {
	private tools: Map<string, ToolEntry> = new Map();

	/**
	 * A registry layered over another one: it reads what the parent has, live,
	 * plus its own tools, and its own tools win. Registering and unregistering
	 * only ever touch this layer, never the parent.
	 */
	constructor(private readonly parent?: ToolRegistry) {}

	private lookup(name: string): ToolEntry | undefined {
		return this.tools.get(name) ?? this.parent?.lookup(name);
	}

	/**
	 * Every entry visible here: the parent's, then this layer's on top, in the
	 * stable order described on `ToolSource`.
	 *
	 * Ordering lives here because every accessor that hands tools to a model
	 * reads it: `getNativeTools` (the schema array), `getToolNames` (the names
	 * the system prompt lists) and `getAllEntries`. Sorting at those call sites
	 * instead would leave whichever one was missed free to reorder the request
	 * and cost the whole prefill.
	 */
	private visible(): Map<string, ToolEntry> {
		const merged = this.parent
			? new Map([...this.parent.visible(), ...this.tools])
			: this.tools;
		return orderBySource(merged);
	}

	/**
	 * Register a complete tool entry
	 * @param entry - The ToolEntry containing all tool metadata
	 */
	register(entry: ToolEntry): void {
		this.tools.set(entry.name, entry);
	}

	/**
	 * Register multiple tool entries at once
	 * @param entries - Array of ToolEntry objects
	 */
	registerMany(entries: ToolEntry[]): void {
		for (const entry of entries) {
			this.register(entry);
		}
	}

	/**
	 * Unregister a tool by name
	 * @param name - The tool name
	 */
	unregister(name: string): void {
		this.tools.delete(name);
	}

	/**
	 * Unregister multiple tools by name
	 * @param names - Array of tool names
	 */
	unregisterMany(names: string[]): void {
		for (const name of names) {
			this.unregister(name);
		}
	}

	/**
	 * Get a complete tool entry by name
	 * @param name - The tool name
	 * @returns The ToolEntry or undefined if not found
	 */
	getEntry(name: string): ToolEntry | undefined {
		return this.lookup(name);
	}

	/**
	 * Get a tool handler by name
	 * @param name - The tool name
	 * @returns The ToolHandler or undefined if not found
	 */
	getHandler(name: string): ToolHandler | undefined {
		return this.lookup(name)?.handler;
	}

	/**
	 * Get a tool formatter by name
	 * @param name - The tool name
	 * @returns The ToolFormatter or undefined if not found
	 */
	getFormatter(name: string): ToolFormatter | undefined {
		return this.lookup(name)?.formatter;
	}

	/**
	 * Get a tool validator by name
	 * @param name - The tool name
	 * @returns The ToolValidator or undefined if not found
	 */
	getValidator(name: string): ToolValidator | undefined {
		return this.lookup(name)?.validator;
	}

	/**
	 * Get a streaming formatter by name
	 * @param name - The tool name
	 * @returns The StreamingFormatter or undefined if not found
	 */
	getStreamingFormatter(name: string): StreamingFormatter | undefined {
		return this.lookup(name)?.streamingFormatter;
	}

	/**
	 * Get the native AI SDK tool by name
	 * @param name - The tool name
	 * @returns The AISDKCoreTool or undefined if not found
	 */
	getTool(name: string): AISDKCoreTool | undefined {
		return this.lookup(name)?.tool;
	}

	/**
	 * Get all handler entries as a record (compatible with old API)
	 * @returns Record mapping tool names to handlers
	 */
	getHandlers(): Record<string, ToolHandler> {
		const handlers: Record<string, ToolHandler> = {};
		for (const [name, entry] of this.visible()) {
			handlers[name] = entry.handler;
		}
		return handlers;
	}

	/**
	 * Get all native AI SDK tools (schemas + descriptions for the model) with
	 * their execute functions removed. The SDK never auto-executes: tool calls
	 * are returned for us to handle (approval, parallel execution, etc.) and
	 * execution always runs through the registry handler (which validates).
	 * @returns Record mapping tool names to AISDKCoreTool objects without execute
	 */
	getNativeTools(): Record<string, AISDKCoreTool> {
		const nativeTools: Record<string, AISDKCoreTool> = {};
		for (const [name, entry] of this.visible()) {
			const {execute: _, ...toolWithoutExecute} = entry.tool;
			nativeTools[name] = toolWithoutExecute as AISDKCoreTool;
		}
		return nativeTools;
	}

	/**
	 * Get all tool entries
	 * @returns Array of all ToolEntry objects
	 */
	getAllEntries(): ToolEntry[] {
		return Array.from(this.visible().values());
	}

	/**
	 * Get all tool names
	 * @returns Array of all registered tool names
	 */
	getToolNames(): string[] {
		return Array.from(this.visible().keys());
	}

	/**
	 * Check if a tool is registered
	 * @param name - The tool name
	 * @returns True if the tool exists, false otherwise
	 */
	hasTool(name: string): boolean {
		return this.lookup(name) !== undefined;
	}

	/**
	 * Get the number of registered tools
	 * @returns The count of registered tools
	 */
	getToolCount(): number {
		return this.visible().size;
	}

	/**
	 * Clear all registered tools
	 */
	clear(): void {
		this.tools.clear();
	}

	/**
	 * Create a new registry from static registries (backward compatibility helper)
	 * @param handlers - Record of tool handlers
	 * @param tools - Record of native AI SDK tools
	 * @param formatters - Optional record of tool formatters
	 * @param validators - Optional record of tool validators
	 * @param streamingFormatters - Optional record of streaming formatters
	 * @returns New ToolRegistry instance
	 */
	static fromRegistries(
		handlers: Record<string, ToolHandler>,
		tools: Record<string, AISDKCoreTool>,
		formatters?: Record<string, ToolFormatter>,
		validators?: Record<string, ToolValidator>,
		streamingFormatters?: Record<string, StreamingFormatter>,
		readOnlyFlags?: Record<string, boolean>,
	): ToolRegistry {
		const registry = new ToolRegistry();

		for (const [name, handler] of Object.entries(handlers)) {
			const tool = tools[name];
			if (tool) {
				registry.register({
					name,
					handler: withValidation(handler, validators?.[name]),
					tool,
					formatter: formatters?.[name],
					validator: validators?.[name],
					streamingFormatter: streamingFormatters?.[name],
					readOnly: readOnlyFlags?.[name],
				});
			}
		}

		return registry;
	}

	/**
	 * Register a complete tool entry directly from a NanocoderToolExport.
	 */
	registerToolExport(t: NanocoderToolExport): void {
		const rawHandler = async (
			// biome-ignore lint/suspicious/noExplicitAny: Dynamic typing required
			args: any,
			options?: ToolExecutionContext,
		) =>
			// biome-ignore lint/suspicious/noExplicitAny: Dynamic typing required
			await (t.tool as any).execute(args, {
				toolCallId: 'manual',
				messages: [],
				...options,
			});
		this.register({
			name: t.name,
			handler: withValidation(
				rawHandler,
				t.validator,
				getToolJsonSchema(t.tool),
			),
			tool: t.tool,
			formatter: t.formatter,
			validator: t.validator,
			streamingFormatter: t.streamingFormatter,
			readOnly: t.readOnly,
			approval: t.approval,
			externalSource: t.externalSource,
			escalateWithExternalContent: t.escalateWithExternalContent,
		});
	}

	/**
	 * Create a new registry directly from NanocoderToolExport array.
	 * Extracts handlers from tool.execute() and builds ToolEntry objects
	 * without intermediate map decomposition.
	 */
	static fromToolExports(toolExports: NanocoderToolExport[]): ToolRegistry {
		const registry = new ToolRegistry();

		for (const t of toolExports) {
			registry.registerToolExport(t);
		}

		return registry;
	}
}
