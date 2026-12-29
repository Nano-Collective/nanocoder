import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {DOMElement} from 'ink';
import {Box, measureElement, Text, useFocus, useInput} from 'ink';
import React from 'react';
import {
	clampOffset,
	findTextMatches,
	nodeToText,
	offsetToRevealRow,
	promptJumpOffset,
	type TranscriptRow,
} from '@/app/components/transcript-navigation';
import ChatQueue, {computeFullscreenTailCap} from '@/components/chat-queue';
import {RenderErrorBoundary} from '@/components/render-error-boundary';
import {useTerminalRows} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {wheelEvents} from '@/terminal/terminal-mouse';
import {openInEditor} from '@/utils/editor';

export interface ChatHistoryProps {
	/** Whether the chat has started (ready to display) */
	startChat: boolean;
	/** Static components that are frozen at the top (welcome, status) */
	staticComponents: React.ReactNode[];
	/** Defer the transcript until the expected welcome banner is ready to commit. */
	welcomeModulesPending?: boolean;
	/** Whether the conversation has model messages; empty queues may contain startup notices. */
	hasConversationMessages?: boolean;
	/** Dynamic components added during the chat session */
	queuedComponents: React.ReactNode[];
	/** Live component rendered below the transcript (streaming updates) */
	liveComponent?: React.ReactNode;
	renderLastQueuedComponentLive?: boolean;
	/** Key to force a full transcript reset (e.g., on /clear) */
	clearKey?: string;
	/**
	 * Fullscreen (alternate-screen) mode: render a bottom-anchored viewport
	 * that clips overflowing history at the top, instead of an append-only
	 * Static transcript. Ink's Static is useless on the alternate screen —
	 * the alt buffer has no scrollback for it to print into.
	 */
	fullscreen?: boolean;
	/**
	 * Whether PageUp/PageDown scrolling is active. Off while a modal
	 * (model selector, wizard, explorer) is open so those keys reach the
	 * modal instead — Ink runs ALL useInput handlers for every keypress.
	 */
	scrollActive?: boolean;
	/**
	 * Transcript navigation mode (fullscreen only): the composer releases the
	 * keyboard and ChatHistory owns it for jump, prompt and search keys.
	 */
	transcriptMode?: boolean;
	/** Toggle transcript mode from Ctrl+/ inside the transcript. */
	onTranscriptModeChange?: (active: boolean) => void;
	/** `[` in transcript mode: dump the plain transcript into scrollback. */
	onDumpTranscript?: (text: string) => void;
}

interface MeasuredItemProps {
	id: number;
	register: (id: number, node: DOMElement | null) => void;
	children: React.ReactNode;
}

/**
 * Wrapper that hands ChatHistory the laid-out node for a transcript item, so
 * prompt jumps can measure exact row heights instead of guessing from the
 * rendered text.
 */
function MeasuredItem({
	id,
	register,
	children,
}: MeasuredItemProps): React.ReactElement {
	const ref = React.useRef<DOMElement | null>(null);
	React.useLayoutEffect(() => {
		register(id, ref.current);
		return () => register(id, null);
	}, [id, register]);
	return (
		<Box ref={ref} flexDirection="column" flexShrink={0}>
			{children}
		</Box>
	);
}

function componentKeyString(component: React.ReactNode): string {
	return component &&
		typeof component === 'object' &&
		'key' in component &&
		component.key != null
		? String(component.key)
		: '';
}

interface TranscriptSearchMatch {
	row: number;
	index: number;
	length: number;
}

/**
 * Chat history for two rendering worlds:
 *
 * - Fullscreen (interactive TUI on the alt screen): a fixed-height viewport.
 *   Content is bottom-anchored via justifyContent="flex-end"; when it grows
 *   taller than the viewport, the top (banner, oldest messages) clips away —
 *   the same model OpenClaude/Codex use for their fullscreen modes. The
 *   inner wrapper MUST keep flexShrink={0}: without it Yoga shrinks each
 *   child to fit and every other line disappears. PageUp/PageDown scroll
 *   the viewport by applying a negative marginBottom to the content, which
 *   pushes it down past the clip edge and reveals older rows at the top.
 *
 * - Transcript (non-interactive `run` mode, main screen buffer): the classic
 *   Ink Static append-only flow, which prints finished turns into the
 *   terminal's native scrollback.
 */
export const ChatHistory = React.memo(function ChatHistory({
	startChat,
	staticComponents,
	welcomeModulesPending = false,
	hasConversationMessages = true,
	queuedComponents,
	liveComponent,
	renderLastQueuedComponentLive,
	clearKey,
	fullscreen = false,
	scrollActive = false,
	transcriptMode = false,
	onTranscriptModeChange,
	onDumpTranscript,
}: ChatHistoryProps): React.ReactElement {
	const {colors} = useTheme();
	const terminalRows = useTerminalRows();
	const viewportRef = React.useRef<DOMElement | null>(null);
	const contentRef = React.useRef<DOMElement | null>(null);
	const [scrollOffset, setScrollOffset] = React.useState(0);
	const [isOverflowing, setIsOverflowing] = React.useState(false);
	const {focus} = useFocus({id: 'chat-history'});
	const measuredNodes = React.useRef(new Map<number, DOMElement | null>());
	const componentMeta = React.useRef(
		new Map<number, {isPrompt: boolean; text: string}>(),
	);

	const registerMeasured = React.useCallback(
		(id: number, node: DOMElement | null) => {
			if (node) measuredNodes.current.set(id, node);
			else measuredNodes.current.delete(id);
		},
		[],
	);

	// New content or a vertical resize snaps the view back to the bottom
	// (sticky scroll) — matching every chat TUI's behavior.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the deps are intentional TRIGGERS (new chat content / the banner mounting / resize), not values read inside the effect.
	React.useEffect(() => {
		setScrollOffset(0);
	}, [
		queuedComponents,
		liveComponent,
		terminalRows,
		fullscreen,
		startChat,
		staticComponents,
		welcomeModulesPending,
	]);

	// Scroll by `delta` rows (positive = towards older content), clamped to
	// the measured content extent. Shared by PageUp/PageDown and the mouse
	// wheel. `halfPage: true` scales the step to half the viewport height.
	const scrollBy = React.useCallback((delta: number, halfPage = false) => {
		const viewport = viewportRef.current
			? measureElement(viewportRef.current)
			: undefined;
		const content = contentRef.current
			? measureElement(contentRef.current)
			: undefined;
		const viewportHeight = viewport?.height ?? 0;
		const contentHeight = content?.height ?? 0;
		const maxOffset = Math.max(0, contentHeight - viewportHeight);
		const step = halfPage
			? Math.max(1, Math.floor(viewportHeight / 2)) * Math.sign(delta)
			: delta;

		setScrollOffset(current => {
			if (step > 0) return Math.min(current + step, maxOffset);
			// The indicator row shifts the viewport height by 1 between
			// scrolled/unscrolled states, so clamping can strand the view
			// a couple of rows above the bottom — snap those to 0.
			const next = Math.max(current + step, 0);
			return next <= 2 ? 0 : next;
		});
	}, []);

	// Mouse wheel (SGR mouse reporting, stripped from stdin in cli.tsx and
	// re-emitted on this bus). Three rows per tick, like most pagers.
	React.useEffect(() => {
		if (!fullscreen || !scrollActive) return;
		const onWheel = (direction: 'up' | 'down') => {
			scrollBy(direction === 'up' ? 3 : -3);
		};
		wheelEvents.on('wheel', onWheel);
		return () => {
			wheelEvents.off('wheel', onWheel);
		};
	}, [fullscreen, scrollActive, scrollBy]);

	// The welcome banner must react to terminal resizes (recentering on every
	// row), but <Static> content is frozen after first paint. Until the first
	// message arrives, render the welcome in the live region instead so it
	// stays responsive; once history exists, it goes through Static as usual.
	// Only for the real welcome banner (key="welcome") — keep test fixtures
	// like static-marker inside Static so existing tests stay stable.
	const hasWelcome = staticComponents.some(
		c =>
			c != null &&
			typeof c === 'object' &&
			'key' in c &&
			(c as {key: unknown}).key === 'welcome',
	);
	const isWelcomeOnly =
		queuedComponents.length === 0 && !liveComponent && hasWelcome;
	const isFreshInline =
		!fullscreen && queuedComponents.length === 0 && hasWelcome;
	const banner = fullscreen ? staticComponents[0] : undefined;
	const isWelcomeBanner =
		banner != null &&
		typeof banner === 'object' &&
		'key' in banner &&
		(banner as {key: unknown}).key === 'welcome';
	const showBanner = isWelcomeBanner
		? isWelcomeOnly || (!hasConversationMessages && !liveComponent)
		: true;
	const frozenComponents = React.useMemo(() => {
		if (fullscreen) return staticComponents.slice(1);
		if (isFreshInline) return [];
		return staticComponents;
	}, [fullscreen, staticComponents, isFreshInline]);

	// Fullscreen navigation needs row heights and plain text per transcript
	// item. Wrap each item once and record its metadata under a numeric id;
	// the same ids are used to mirror ChatQueue's rendered tail below.
	const {wrappedStatic, wrappedQueued, renderedIds} = React.useMemo(() => {
		if (!fullscreen) {
			componentMeta.current = new Map();
			return {
				wrappedStatic: frozenComponents,
				wrappedQueued: queuedComponents,
				renderedIds: [] as number[],
			};
		}
		const meta = new Map<number, {isPrompt: boolean; text: string}>();
		const wrap = (component: React.ReactNode, id: number): React.ReactNode => {
			const key = componentKeyString(component);
			meta.set(id, {
				isPrompt: key.includes('-user-'),
				text: nodeToText(component),
			});
			return (
				<MeasuredItem
					key={key || `measured-${id}`}
					id={id}
					register={registerMeasured}
				>
					{component}
				</MeasuredItem>
			);
		};
		const statics = frozenComponents.map((component, index) =>
			wrap(component, index),
		);
		const queued = queuedComponents.map((component, index) =>
			wrap(component, frozenComponents.length + index),
		);
		componentMeta.current = meta;

		const cap = computeFullscreenTailCap(terminalRows);
		const lastQueuedLive =
			Boolean(renderLastQueuedComponentLive) && queued.length > 0;
		const staticPart = lastQueuedLive ? queued.slice(0, -1) : queued;
		const all = [...statics, ...staticPart];
		const tailStart = Math.max(0, all.length - cap);
		const tailIds = all.slice(tailStart).map((_c, i) => tailStart + i);
		if (lastQueuedLive) {
			tailIds.push(frozenComponents.length + queued.length - 1);
		}
		return {
			wrappedStatic: statics,
			wrappedQueued: queued,
			renderedIds: tailIds,
		};
	}, [
		frozenComponents,
		queuedComponents,
		fullscreen,
		renderLastQueuedComponentLive,
		terminalRows,
		registerMeasured,
	]);

	const [searchQuery, setSearchQuery] = React.useState('');
	const [searchInputting, setSearchInputting] = React.useState(false);
	const [searchMatches, setSearchMatches] = React.useState<
		TranscriptSearchMatch[]
	>([]);
	const [searchIndex, setSearchIndex] = React.useState(0);
	const [notice, setNotice] = React.useState<string | null>(null);
	const searchStartOffset = React.useRef(0);
	const offsetRef = React.useRef(0);
	offsetRef.current = scrollOffset;

	/** Rendered row blocks with measured heights, in top-to-bottom order. */
	const getRows = React.useCallback((): TranscriptRow[] => {
		return renderedIds.map(id => {
			const node = measuredNodes.current.get(id);
			const meta = componentMeta.current.get(id);
			return {
				height: node ? Math.max(1, measureElement(node).height) : 0,
				isPrompt: meta?.isPrompt ?? false,
				text: meta?.text ?? '',
			};
		});
	}, [renderedIds]);

	const getViewportHeight = React.useCallback(
		(): number =>
			viewportRef.current ? measureElement(viewportRef.current).height : 0,
		[],
	);

	const scrollToOffset = React.useCallback((offset: number) => {
		const viewportHeight = viewportRef.current
			? measureElement(viewportRef.current).height
			: 0;
		const contentHeight = contentRef.current
			? measureElement(contentRef.current).height
			: 0;
		setScrollOffset(
			clampOffset(offset, Math.max(0, contentHeight - viewportHeight)),
		);
	}, []);

	const collectMatches = React.useCallback(
		(query: string): TranscriptSearchMatch[] => {
			const matches: TranscriptSearchMatch[] = [];
			getRows().forEach((row, rowIndex) => {
				for (const index of findTextMatches(row.text, query)) {
					matches.push({row: rowIndex, index, length: query.length});
				}
			});
			return matches;
		},
		[getRows],
	);

	const revealMatch = React.useCallback(
		(matches: TranscriptSearchMatch[], index: number) => {
			const match = matches[index];
			if (!match) return;
			scrollToOffset(
				offsetToRevealRow(getRows(), match.row, getViewportHeight()),
			);
		},
		[getRows, getViewportHeight, scrollToOffset],
	);

	// Live search: every keystroke re-collects matches and reveals the first.
	React.useEffect(() => {
		if (!searchInputting) return;
		const matches = collectMatches(searchQuery);
		setSearchMatches(matches);
		setSearchIndex(0);
		if (matches.length > 0) revealMatch(matches, 0);
	}, [searchQuery, searchInputting, collectMatches, revealMatch]);

	const cancelSearch = React.useCallback(() => {
		setSearchInputting(false);
		setSearchQuery('');
		setSearchMatches([]);
		setSearchIndex(0);
		scrollToOffset(searchStartOffset.current);
	}, [scrollToOffset]);

	const cycleMatch = React.useCallback(
		(direction: 1 | -1) => {
			if (searchMatches.length === 0) return;
			const next =
				(searchIndex + direction + searchMatches.length) % searchMatches.length;
			setSearchIndex(next);
			revealMatch(searchMatches, next);
		},
		[searchIndex, searchMatches, revealMatch],
	);

	const transcriptText = React.useCallback(() => {
		const parts: string[] = [];
		// The banner is rendered outside ChatQueue, so it is not in getRows().
		if (banner && showBanner) {
			const bannerText = nodeToText(banner);
			if (bannerText.trim()) parts.push(bannerText);
		}
		for (const row of getRows()) {
			if (row.text.trim()) parts.push(row.text);
		}
		return parts.join('\n\n');
	}, [banner, showBanner, getRows]);

	const searchMatchSnippet = React.useMemo(() => {
		if (!searchQuery) return null;
		const match = searchMatches[searchIndex];
		if (!match) return null;
		const text = componentMeta.current.get(renderedIds[match.row])?.text;
		if (!text) return null;
		const clean = (value: string) => value.replace(/\s+/g, ' ');
		const start = Math.max(0, match.index - 20);
		const end = Math.min(text.length, match.index + match.length + 20);
		return {
			before: (start > 0 ? '…' : '') + clean(text.slice(start, match.index)),
			hit: clean(text.slice(match.index, match.index + match.length)),
			after:
				clean(text.slice(match.index + match.length, end)) +
				(end < text.length ? '…' : ''),
		};
	}, [searchQuery, searchMatches, searchIndex, renderedIds]);

	const openTranscriptInEditor = React.useCallback(() => {
		const file = path.join(
			os.tmpdir(),
			`nanocoder-transcript-${Date.now()}.txt`,
		);
		try {
			fs.writeFileSync(file, transcriptText(), 'utf8');
			openInEditor(file);
			setNotice(`Transcript written to ${file}`);
		} catch (error) {
			setNotice(error instanceof Error ? error.message : String(error));
		}
	}, [transcriptText]);

	const dumpTranscript = React.useCallback(() => {
		const text = transcriptText();
		if (onDumpTranscript) {
			onTranscriptModeChange?.(false);
			onDumpTranscript(text);
			return;
		}
		setNotice('Transcript dump needs a fullscreen host that owns scrollback');
	}, [onDumpTranscript, onTranscriptModeChange, transcriptText]);

	// Parent-controlled mode: take the keyboard on entry and hand it back on
	// exit, clearing any in-progress search.
	const wasTranscriptMode = React.useRef(false);
	React.useEffect(() => {
		if (!fullscreen) return;
		if (transcriptMode && !wasTranscriptMode.current) {
			focus('chat-history');
			setNotice(null);
		} else if (!transcriptMode && wasTranscriptMode.current) {
			focus('user-input');
			setSearchInputting(false);
			setSearchQuery('');
			setSearchMatches([]);
			setSearchIndex(0);
			setNotice(null);
		}
		wasTranscriptMode.current = transcriptMode;
	}, [transcriptMode, fullscreen, focus]);

	useInput(
		(input, key) => {
			const ctrlSlash =
				key.ctrl && (input === '_' || input === '/' || input === '\u001f');
			if (ctrlSlash) {
				onTranscriptModeChange?.(!transcriptMode);
				return;
			}

			if (!transcriptMode) {
				if (key.pageUp) scrollBy(1, true);
				else if (key.pageDown) scrollBy(-1, true);
				return;
			}

			if (searchInputting) {
				if (key.escape) cancelSearch();
				else if (key.return) setSearchInputting(false);
				else if (key.backspace || key.delete)
					setSearchQuery(query => query.slice(0, -1));
				else if (key.upArrow) cycleMatch(-1);
				else if (key.downArrow) cycleMatch(1);
				else if (input && !key.ctrl && !key.meta && !key.tab)
					setSearchQuery(query => query + input);
				return;
			}

			if (key.escape) {
				onTranscriptModeChange?.(false);
				return;
			}
			if (input === '/') {
				searchStartOffset.current = offsetRef.current;
				setSearchInputting(true);
				setSearchQuery('');
				setSearchMatches([]);
				setSearchIndex(0);
				setNotice(null);
				return;
			}
			if (input === 'n') {
				cycleMatch(1);
				return;
			}
			if (input === 'N') {
				cycleMatch(-1);
				return;
			}
			if (input === 'g' || (key as {home?: boolean}).home) {
				scrollToOffset(Number.MAX_SAFE_INTEGER);
				return;
			}
			if (input === 'G' || (key as {end?: boolean}).end) {
				scrollToOffset(0);
				return;
			}
			if (input === '{') {
				const offset = promptJumpOffset(
					getRows(),
					offsetRef.current,
					getViewportHeight(),
					'prev',
				);
				if (offset !== undefined) scrollToOffset(offset);
				return;
			}
			if (input === '}') {
				const offset = promptJumpOffset(
					getRows(),
					offsetRef.current,
					getViewportHeight(),
					'next',
				);
				if (offset !== undefined) scrollToOffset(offset);
				return;
			}
			if (input === 'j' || key.downArrow) {
				scrollBy(-1);
				return;
			}
			if (input === 'k' || key.upArrow) {
				scrollBy(1);
				return;
			}
			if (input === 'v') {
				openTranscriptInEditor();
				return;
			}
			if (input === '[') {
				dumpTranscript();
				return;
			}
			if (key.pageUp) scrollBy(1, true);
			else if (key.pageDown) scrollBy(-1, true);
		},
		{isActive: fullscreen && scrollActive},
	);
	const chatQueueProps = React.useMemo(
		() => ({
			staticComponents: wrappedStatic,
			queuedComponents: wrappedQueued,
			// In inline mode, the transcript is backed by Ink's <Static>. Moving an
			// in-flight draft from live rendering to Static when streaming begins
			// causes Ink to reprint the component to stdout, duplicating the prompt.
			// Only enable live queue rendering in fullscreen (alt-screen) mode.
			renderLastQueuedComponentLive:
				fullscreen && Boolean(renderLastQueuedComponentLive),
			clearKey,
			disableStatic: fullscreen || isFreshInline,
			// Only the fullscreen path pays Yoga layout cost for its whole mounted
			// tail on every render (see computeFullscreenTailCap) - isFreshInline
			// is a brief pre-Static state with little content, so it keeps
			// ChatQueue's flat default.
			fullscreenTailCap: fullscreen
				? computeFullscreenTailCap(terminalRows)
				: undefined,
		}),
		[
			wrappedStatic,
			wrappedQueued,
			renderLastQueuedComponentLive,
			clearKey,
			fullscreen,
			isFreshInline,
			terminalRows,
		],
	);

	const content = (
		<>
			{startChat && banner && showBanner && (
				<RenderErrorBoundary label="banner">{banner}</RenderErrorBoundary>
			)}

			{startChat && isFreshInline && (
				<Box flexDirection="column">
					{staticComponents.map((c, i) => (
						<RenderErrorBoundary key={`fresh-${i}`}>{c}</RenderErrorBoundary>
					))}
				</Box>
			)}

			{startChat && !welcomeModulesPending && <ChatQueue {...chatQueueProps} />}

			{liveComponent && (
				// Inline: the live component sits below the absolutely-positioned
				// <Static>, so it pulls back -1 to share that left edge. Fullscreen:
				// it renders inside the overflow="hidden" scroll viewport, so it must
				// stay at the padded column — a negative margin would push it left of
				// the clip window and Ink would cut off its first character.
				<Box marginLeft={fullscreen ? 0 : -1} flexDirection="column">
					<RenderErrorBoundary label="live">
						{liveComponent}
					</RenderErrorBoundary>
				</Box>
			)}
		</>
	);

	if (!fullscreen) {
		return (
			<Box flexGrow={1} flexDirection="column" minHeight={0}>
				{content}
			</Box>
		);
	}

	return (
		// flexBasis={0} is load-bearing: without it the flex basis is the
		// full transcript height, so Yoga shrinks the input/status footer
		// proportionally along with the chat area and crushes it. Basis 0 +
		// grow 1 means this box only ever receives the space left over
		// after the (flexShrink=0) footer takes its natural height.
		<Box flexGrow={1} flexBasis={0} flexDirection="column" minHeight={0}>
			{transcriptMode && (
				<Box flexShrink={0} paddingLeft={2} flexDirection="column">
					<Text color={colors.secondary}>
						{
							'TRANSCRIPT · Home/End or g/G · { } prompts · / search · v editor · [ dump · Esc exit'
						}
					</Text>
					{(searchInputting || searchQuery) && (
						<Text>
							<Text color={colors.secondary}>
								{searchInputting ? '/' : 'search '}
							</Text>
							<Text color={colors.primary}>{searchQuery}</Text>
							<Text color={colors.secondary}>
								{` ${searchMatches.length === 0 ? '0/0' : `${searchIndex + 1}/${searchMatches.length}`}`}
							</Text>
							{searchMatchSnippet && (
								<Text color={colors.secondary}>
									{'  '}
									{searchMatchSnippet.before}
									<Text inverse>{searchMatchSnippet.hit}</Text>
									{searchMatchSnippet.after}
								</Text>
							)}
						</Text>
					)}
					{notice && <Text color={colors.secondary}>{notice}</Text>}
				</Box>
			)}
			{scrollOffset > 0 && (
				<Box flexShrink={0} paddingLeft={fullscreen ? 2 : 0}>
					<Text color={colors.secondary}>
						{`── ↑ ${scrollOffset} rows · PgUp/PgDn · new output returns to bottom ──`}
					</Text>
				</Box>
			)}
			<Box
				ref={viewportRef}
				flexGrow={1}
				flexBasis={0}
				flexDirection="column"
				minHeight={0}
				overflow="hidden"
				justifyContent={isWelcomeOnly ? 'center' : 'flex-end'}
			>
				{/* Bottom-anchored, and at least as tall as the viewport so a short
				    transcript still starts at the top. Layout alone decides, because
				    the viewport also shrinks when an approval opens below it, with no
				    new message to trigger a measurement. */}
				<Box
					ref={contentRef}
					flexDirection="column"
					flexShrink={0}
					minHeight={isWelcomeOnly ? undefined : '100%'}
					marginBottom={-scrollOffset}
					paddingLeft={fullscreen && !isWelcomeOnly ? 2 : 0}
				>
					{content}
				</Box>
			</Box>
		</Box>
	);
});
