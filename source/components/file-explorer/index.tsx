import {readFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {Box, Text, useFocus, useInput} from 'ink';
import {useEffect, useMemo, useRef, useState} from 'react';
import {TitledBoxWithPreferences} from '@/components/ui/titled-box';
import {getSyntaxTheme} from '@/config/themes';
import {
	CHARS_PER_TOKEN_ESTIMATE,
	FILE_EXPLORER_TOKEN_WARNING_THRESHOLD,
	FILE_EXPLORER_VISIBLE_ITEMS,
} from '@/constants';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {useUIStateContext} from '@/hooks/useUIState';
import {isReadDenied} from '@/services/read-deny';
import {highlight} from '@/terminal/highlighter';
import {compressIndentation} from '@/terminal/indentation-normalizer';
import type {FileExplorerProps, ViewMode} from '@/types/file-explorer';
import {
	buildFileTree,
	type FileNode,
	flattenTree,
	flattenTreeAll,
} from '@/utils/fs/file-tree';
import {getVSCodeServerSync} from '@/vscode/vscode-server';
import {TreeItem} from './tree-item';
import {
	formatSize,
	formatTokens,
	getAllFilesInDirectory,
	getLanguageFromPath,
	withoutDeniedNodes,
} from './utils';

/**
 * Rounded, titled frame shared by every explorer view (loading, error, tree,
 * preview) so switching views never changes the chrome. Matches the box the
 * session and IDE selectors use, which is what the rest of the modal surfaces
 * in this UI look like.
 */
function ExplorerFrame({
	title,
	children,
}: {
	title: string;
	children: React.ReactNode;
}) {
	const {colors} = useTheme();
	const boxWidth = useTerminalWidth();

	return (
		<TitledBoxWithPreferences
			title={title}
			width={boxWidth}
			borderColor={colors.primary}
			flexDirection="column"
			paddingX={2}
			paddingY={1}
			marginBottom={1}
		>
			{children}
		</TitledBoxWithPreferences>
	);
}

export function FileExplorer({onClose}: FileExplorerProps) {
	const {colors} = useTheme();
	const {setPendingFileMentions} = useUIStateContext();

	const [tree, setTree] = useState<FileNode[]>([]);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	// The plain, indentation-compressed source. Highlighting is derived from it
	// below rather than stored, so switching theme with the preview open
	// re-colours it instead of leaving the old palette until reselect.
	const [previewSource, setPreviewSource] = useState<string | null>(null);
	const [previewLanguage, setPreviewLanguage] = useState('plaintext');
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [previewPath, setPreviewPath] = useState<string | null>(null);
	const [viewMode, setViewMode] = useState<ViewMode>('tree');
	const [previewScroll, setPreviewScroll] = useState(0);
	const [searchMode, setSearchMode] = useState(false);
	const [searchQuery, setSearchQuery] = useState('');
	const [closed, setClosed] = useState(false);

	// Capture focus
	useFocus({autoFocus: true, id: 'file-explorer'});

	// Build file tree on mount
	useEffect(() => {
		async function loadTree() {
			try {
				const nodes = await buildFileTree(process.cwd(), {maxDepth: 5});
				// Files matching nanocoder.permissions.denyRead are not offered.
				setTree(withoutDeniedNodes(nodes, isReadDenied));
				setLoading(false);
			} catch (err) {
				setError(err instanceof Error ? err.message : 'Failed to load files');
				setLoading(false);
			}
		}
		void loadTree();
	}, []);

	// Flatten tree based on expanded state (for normal browsing)
	const flatList = flattenTree(tree, expanded);

	// For search mode, flatten ALL nodes so we can find nested files
	const allNodes = flattenTreeAll(tree);

	// Filter by search query if in search mode
	const filteredList =
		searchMode && searchQuery
			? allNodes.filter(
					item =>
						item.node.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
						item.node.path.toLowerCase().includes(searchQuery.toLowerCase()),
				)
			: flatList;

	// filteredList swaps between every search match and just the expanded rows
	// (and shrinks when a directory collapses), but only the arrow handlers
	// clamp selectedIndex. Leaving a search would strand it past the end of the
	// shorter list: nothing highlighted, Up and Enter inert.
	useEffect(() => {
		setSelectedIndex(prev =>
			Math.min(prev, Math.max(0, filteredList.length - 1)),
		);
	}, [filteredList.length]);

	// Calculate scroll window
	const scrollStart = Math.max(
		0,
		Math.min(
			selectedIndex - Math.floor(FILE_EXPLORER_VISIBLE_ITEMS / 2),
			filteredList.length - FILE_EXPLORER_VISIBLE_ITEMS,
		),
	);
	const visibleItems = filteredList.slice(
		scrollStart,
		scrollStart + FILE_EXPLORER_VISIBLE_ITEMS,
	);

	// Get selected node
	const selectedNode = filteredList[selectedIndex]?.node;

	// Calculate estimated tokens for selected files
	const estimatedTokens = useMemo(() => {
		if (selectedFiles.size === 0) return 0;
		let totalSize = 0;
		for (const filePath of selectedFiles) {
			// Find the node to get its size
			const node = allNodes.find(n => n.node.path === filePath);
			if (node?.node.size) {
				totalSize += node.node.size;
			}
		}
		// Estimate tokens: chars / 4 (standard approximation)
		return Math.ceil(totalSize / CHARS_PER_TOKEN_ESTIMATE);
	}, [selectedFiles, allNodes]);

	// Re-runs when the palette changes, so a theme switch recolours an open
	// preview. Highlighting failures fall back to the plain source.
	const preview = useMemo(() => {
		if (previewSource === null) return null;
		try {
			return highlight(previewSource, {
				language: previewLanguage,
				theme: getSyntaxTheme(colors),
			});
		} catch {
			return previewSource;
		}
	}, [previewSource, previewLanguage, colors]);

	const previewNodeRef = useRef<FileNode | null>(null);

	// Load preview when entering preview mode. The view switches at once, so
	// everything about the previous file is cleared before the read starts.
	const loadPreviewForNode = async (node: FileNode) => {
		previewNodeRef.current = node;
		setPreviewPath(node.path);
		setPreviewSource(null);
		setPreviewError(null);
		setPreviewScroll(0);

		if (node.isDirectory) {
			setPreviewError('Cannot preview directory');
			return;
		}

		if (isReadDenied(node.absolutePath)) {
			setPreviewSource(null);
			setPreviewError('Read denied by nanocoder.permissions.denyRead');
			return;
		}

		// If VS Code is connected, open the file there for better viewing
		const vscodeServer = getVSCodeServerSync();
		if (vscodeServer?.hasConnections()) {
			vscodeServer.openFileInVSCode(node.absolutePath);
		}

		try {
			const content = await readFile(node.absolutePath, 'utf-8');
			// Another file was opened while this one was being read.
			if (previewNodeRef.current !== node) return;
			const lang = getLanguageFromPath(node.path);

			// Compress indentation for compact display in narrow terminals
			const lines = content.split('\n');
			const compressedLines = compressIndentation(lines);
			const compressedContent = compressedLines.join('\n');

			setPreviewLanguage(lang);
			setPreviewSource(compressedContent);
		} catch {
			if (previewNodeRef.current !== node) return;
			setPreviewError('Cannot preview (binary or unreadable)');
		}
	};

	const toggleFileSelection = (path: string) => {
		setSelectedFiles(prev => {
			const next = new Set(prev);
			if (next.has(path)) {
				next.delete(path);
			} else {
				next.add(path);
			}
			return next;
		});
	};

	const toggleDirectorySelection = (dirNode: FileNode) => {
		const filesInDir = getAllFilesInDirectory(dirNode);
		if (filesInDir.length === 0) return;

		setSelectedFiles(prev => {
			const next = new Set(prev);
			// Check if all files in directory are already selected
			const allSelected = filesInDir.every(f => prev.has(f));

			if (allSelected) {
				// Deselect all
				for (const f of filesInDir) {
					next.delete(f);
				}
			} else {
				// Select all
				for (const f of filesInDir) {
					next.add(f);
				}
			}
			return next;
		});
	};

	const handleSelect = () => {
		if (!selectedNode) return;

		if (selectedNode.isDirectory) {
			// Toggle directory expansion
			setExpanded(prev => {
				const next = new Set(prev);
				if (next.has(selectedNode.path)) {
					next.delete(selectedNode.path);
				} else {
					next.add(selectedNode.path);
				}
				return next;
			});
		} else {
			// For files, enter preview mode
			setViewMode('preview');
			void loadPreviewForNode(selectedNode);
		}
	};

	// Collapse the highlighted directory if it is open, otherwise move up to
	// its parent row. Paths come from path.join in buildFileTree, so they use
	// the platform separator; dirname splits them the same way.
	const handleGoUp = () => {
		if (!selectedNode) return;
		if (selectedNode.isDirectory && expanded.has(selectedNode.path)) {
			setExpanded(prev => {
				const next = new Set(prev);
				next.delete(selectedNode.path);
				return next;
			});
			return;
		}
		const parentPath = dirname(selectedNode.path);
		const parentIndex = filteredList.findIndex(
			item => item.node.path === parentPath,
		);
		if (parentIndex !== -1) {
			setSelectedIndex(parentIndex);
		}
	};

	// Keyboard handler
	useInput((input, key) => {
		if (key.escape) {
			if (searchMode) {
				setSearchMode(false);
				setSearchQuery('');
			} else if (viewMode === 'preview') {
				setViewMode('tree');
			} else {
				// Exit and pass selected files to input
				setClosed(true);
				if (selectedFiles.size > 0) {
					setPendingFileMentions(Array.from(selectedFiles));
				}
				onClose();
			}
			return;
		}

		// Shift+Tab to go back from preview
		if (key.tab && key.shift) {
			if (viewMode === 'preview') {
				setViewMode('tree');
			}
			return;
		}

		// Preview mode navigation
		if (viewMode === 'preview') {
			if (key.upArrow) {
				setPreviewScroll(prev => Math.max(0, prev - 1));
			} else if (key.downArrow) {
				const lines = preview?.split('\n').length ?? 0;
				setPreviewScroll(prev =>
					Math.min(Math.max(0, lines - FILE_EXPLORER_VISIBLE_ITEMS), prev + 1),
				);
			} else if (input === ' ' && previewPath) {
				// Toggle selection in preview mode
				toggleFileSelection(previewPath);
			}
			return;
		}

		// Search mode input
		if (searchMode) {
			if (key.backspace || key.delete) {
				setSearchQuery(prev => {
					const newQuery = prev.slice(0, -1);
					if (newQuery === '') {
						setSearchMode(false);
					}
					return newQuery;
				});
				setSelectedIndex(0);
			} else if (key.upArrow) {
				setSelectedIndex(prev => Math.max(0, prev - 1));
			} else if (key.downArrow) {
				setSelectedIndex(prev => Math.min(filteredList.length - 1, prev + 1));
			} else if (key.return) {
				// Ink also passes Enter as the input "\r", so it must be handled
				// before typed characters.
				handleSelect();
			} else if (input && input.length === 1 && !key.ctrl && !key.meta) {
				setSearchQuery(prev => prev + input);
				setSelectedIndex(0);
			}
			return;
		}

		// Normal tree mode
		if (key.upArrow) {
			setSelectedIndex(prev => Math.max(0, prev - 1));
		} else if (key.downArrow) {
			setSelectedIndex(prev => Math.min(filteredList.length - 1, prev + 1));
		} else if (key.return) {
			handleSelect();
		} else if (input === '/') {
			setSearchMode(true);
		} else if (input === ' ') {
			// Toggle selection with space
			if (selectedNode) {
				if (selectedNode.isDirectory) {
					// Select/deselect all files in directory
					toggleDirectorySelection(selectedNode);
				} else {
					toggleFileSelection(selectedNode.path);
				}
			}
		} else if (key.backspace || key.delete) {
			// Ink reports the usual Backspace byte (\x7f) as `delete`, so accept
			// both.
			handleGoUp();
		}
	});

	if (closed) {
		return null;
	}

	if (loading) {
		return (
			<ExplorerFrame title="/explorer">
				<Text color={colors.text}>Loading file tree...</Text>
			</ExplorerFrame>
		);
	}

	if (error) {
		return (
			<ExplorerFrame title="/explorer">
				<Text color={colors.error}>Error: {error}</Text>
			</ExplorerFrame>
		);
	}

	// Preview mode view
	if (viewMode === 'preview') {
		const previewLines = preview?.split('\n') ?? [];
		const visiblePreviewLines = previewLines.slice(
			previewScroll,
			previewScroll + FILE_EXPLORER_VISIBLE_ITEMS,
		);
		const isSelected = previewPath ? selectedFiles.has(previewPath) : false;

		return (
			<ExplorerFrame title={`/explorer - ${previewPath}`}>
				{/* Selection status */}
				<Box>
					<Text color={isSelected ? colors.success : colors.secondary}>
						{isSelected ? '✓ Selected' : '✗ Not selected'}
					</Text>
					{selectedFiles.size > 0 && (
						<Text color={colors.secondary}>
							{' '}
							| {selectedFiles.size} file(s) (~{formatTokens(estimatedTokens)}{' '}
							tokens)
						</Text>
					)}
				</Box>

				{/* Preview content */}
				<Box flexDirection="column" marginTop={1}>
					{previewError ? (
						<Text color={colors.warning}>{previewError}</Text>
					) : preview === null ? (
						<Text color={colors.secondary}>Loading preview...</Text>
					) : (
						visiblePreviewLines.map((line, i) => (
							<Text key={i} wrap="truncate">
								<Text color={colors.secondary}>
									{String(previewScroll + i + 1).padStart(4, ' ')}
								</Text>
								<Text color={colors.secondary}>{' | '}</Text>
								{line}
							</Text>
						))
					)}
				</Box>

				{/* Scroll indicator */}
				{preview && (
					<Box marginTop={1}>
						<Text color={colors.secondary}>
							Line {previewScroll + 1}-
							{Math.min(
								previewScroll + FILE_EXPLORER_VISIBLE_ITEMS,
								previewLines.length,
							)}{' '}
							of {previewLines.length}
						</Text>
					</Box>
				)}

				{/* Help text */}
				<Box marginTop={1}>
					<Text color={colors.secondary}>
						Up/Down: scroll | Space: toggle select | Shift+Tab/Esc: back
					</Text>
				</Box>
			</ExplorerFrame>
		);
	}

	// Tree mode view
	return (
		<ExplorerFrame title="/explorer">
			{/* Search indicator */}
			{searchMode && (
				<Box>
					<Text color={colors.primary}>
						Search: <Text bold>{searchQuery || '_'}</Text>
					</Text>
				</Box>
			)}

			{/* Selection count */}
			{selectedFiles.size > 0 && (
				<Box marginTop={1} flexDirection="column">
					<Text color={colors.success}>
						{selectedFiles.size} file(s) selected (~
						{formatTokens(estimatedTokens)} tokens)
					</Text>
					{estimatedTokens > FILE_EXPLORER_TOKEN_WARNING_THRESHOLD && (
						<Text color={colors.warning}>That's a lot of context!</Text>
					)}
				</Box>
			)}

			{/* Tree list. The frame's own padding already spaces the first row,
			    so only separate from a search / selection header when one is
			    actually above it. */}
			<Box
				flexDirection="column"
				marginTop={searchMode || selectedFiles.size > 0 ? 1 : 0}
			>
				{visibleItems.length === 0 ? (
					<Text color={colors.secondary}>
						{searchQuery ? 'No matches found' : 'Empty directory'}
					</Text>
				) : (
					visibleItems.map((item, idx) => {
						const actualIndex = scrollStart + idx;
						const isHighlighted = actualIndex === selectedIndex;
						const isFileSelected = selectedFiles.has(item.node.path);
						return (
							<TreeItem
								key={item.node.path}
								item={item}
								isHighlighted={isHighlighted}
								isSelected={isFileSelected}
								selectedFiles={selectedFiles}
								colors={colors}
							/>
						);
					})
				)}
			</Box>

			{/* Status bar */}
			<Box marginTop={1} flexDirection="column">
				{selectedNode && (
					<Box>
						<Text color={colors.text}>
							{selectedNode.path}
							{!selectedNode.isDirectory && selectedNode.size !== undefined && (
								<Text> ({formatSize(selectedNode.size)})</Text>
							)}
						</Text>
					</Box>
				)}

				<Box marginTop={1}>
					<Text color={colors.secondary}>
						{searchMode
							? 'Type to filter | Backspace: delete | Esc: exit search'
							: 'Up/Down: navigate | Enter: expand/preview | Backspace: up | Space: select | /: search | Esc: done'}
					</Text>
				</Box>
			</Box>
		</ExplorerFrame>
	);
}
