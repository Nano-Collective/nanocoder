import path from 'node:path';
import cliTruncate from 'cli-truncate';
import {Box, Text, useInput} from 'ink';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import stringWidth from 'string-width';
import {FilterableSelectList} from '@/components/filterable-select-list';
import {TitledBoxWithPreferences} from '@/components/ui/titled-box';
import {
	useResponsiveTerminal,
	useTerminalWidth,
} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import type {SessionMetadata} from '@/session/session-manager';
import {sessionManager} from '@/session/session-manager';
import {truncateMiddle} from '@/utils/fs/path';
import {normalizeForCompare} from '@/utils/fs/path-validation';

interface SessionSelectorProps {
	onSelect: (session: SessionMetadata | null) => void;
	onCancel: () => void;
	showAll?: boolean;
	/** Missing where session storage is unavailable; the actions are hidden then. */
	onDeleteSession?: (sessionId: string) => void | Promise<void>;
	onPinSession?: (sessionId: string, pinned: boolean) => void | Promise<void>;
}

export function formatTimeAgo(dateString: string): string {
	const date = new Date(dateString);
	const now = new Date();
	const diffInMs = now.getTime() - date.getTime();
	const diffInMinutes = diffInMs / (1000 * 60);
	const diffInHours = diffInMinutes / 60;
	const diffInDays = diffInHours / 24;

	if (diffInMinutes < 5) {
		return 'just now';
	} else if (diffInMinutes < 60) {
		const minutes = Math.floor(diffInMinutes);
		return `${minutes} minute${minutes > 1 ? 's' : ''} ago`;
	} else if (diffInHours < 24) {
		const hours = Math.floor(diffInHours);
		return `${hours} hour${hours > 1 ? 's' : ''} ago`;
	} else if (diffInDays < 7) {
		const days = Math.floor(diffInDays);
		return `${days} day${days > 1 ? 's' : ''} ago`;
	} else {
		const weeks = Math.floor(diffInDays / 7);
		return `${weeks} week${weeks > 1 ? 's' : ''} ago`;
	}
}

export function formatMessageCount(count: number): string {
	return `${count} message${count !== 1 ? 's' : ''}`;
}

// Use the shortest unique directory suffix. Sessions in the same project share a label.
function projectLabels(
	sessions: readonly SessionMetadata[],
): Map<string, string> {
	const directories = [
		...new Set(
			sessions.map(session => session.workingDirectory).filter(Boolean),
		),
	];
	const projects = new Map<string, {display: string; parts: string[]}>();
	const compare = (label: string) =>
		process.platform === 'win32' ? label.toLowerCase() : label;
	for (const directory of directories) {
		const key = normalizeForCompare(directory);
		if (!projects.has(key)) {
			const display = path.resolve(directory);
			const root = path.parse(display).root;
			const parts = display.slice(root.length).split(path.sep).filter(Boolean);
			projects.set(key, {display, parts});
		}
	}
	const byProject = new Map<string, string>();
	for (const [key, {display, parts}] of projects) {
		let label = display;
		for (let depth = 1; depth <= parts.length; depth++) {
			const suffix = parts.slice(-depth).join(path.sep);
			if (
				[...projects].every(
					([otherKey, other]) =>
						otherKey === key ||
						compare(other.parts.slice(-depth).join(path.sep)) !==
							compare(suffix),
				)
			) {
				label = suffix;
				break;
			}
		}
		byProject.set(key, label);
	}
	return new Map(
		directories.map(directory => [
			directory,
			byProject.get(normalizeForCompare(directory)) ?? directory,
		]),
	);
}

// Remove a shared prefix before truncating colliding long labels, retaining the part that differs.
function compactProjectLabels(
	labels: Iterable<string>,
	width: number,
): Map<string, string> {
	const unique = [...new Set(labels)].sort();
	const groups = new Map<string, string[]>();
	for (const label of unique) {
		const short = truncateMiddle(label, width);
		groups.set(short, [...(groups.get(short) ?? []), label]);
	}
	const compact = new Map<string, string>();
	for (const [short, group] of groups) {
		const [first] = group;
		if (group.length === 1 && first !== undefined) {
			compact.set(first, short);
			continue;
		}
		const characters = group.map(label => Array.from(label));
		let prefix = 0;
		while (
			characters[0]?.[prefix] !== undefined &&
			characters.every(parts => parts[prefix] === characters[0]?.[prefix])
		)
			prefix++;
		for (const [index, label] of group.entries()) {
			compact.set(
				label,
				truncateMiddle(
					`…${characters[index]?.slice(prefix).join('') ?? ''}`,
					width,
				),
			);
		}
	}
	// If the terminal is too narrow for meaningful differences, keep stable distinct row labels.
	if (new Set(compact.values()).size !== unique.length) {
		for (const [index, label] of unique.entries()) {
			const marker = `${index + 1}:`;
			compact.set(
				label,
				cliTruncate(
					marker +
						truncateMiddle(label, Math.max(0, width - stringWidth(marker))),
					width,
					{truncationCharacter: '…'},
				),
			);
		}
	}
	return compact;
}

const SessionSelector: React.FC<SessionSelectorProps> = ({
	onSelect,
	onCancel,
	showAll,
	onDeleteSession,
	onPinSession,
}) => {
	const [sessions, setSessions] = useState<SessionMetadata[]>([]);
	const [loading, setLoading] = useState(true);
	const [hasOtherSessions, setHasOtherSessions] = useState(false);
	const [pendingDelete, setPendingDelete] = useState<SessionMetadata | null>(
		null,
	);
	const {colors} = useTheme();
	const boxWidth = useTerminalWidth();
	const {actualWidth, truncate} = useResponsiveTerminal();
	const labels = useMemo(
		() => (showAll ? projectLabels(sessions) : new Map<string, string>()),
		[sessions, showAll],
	);
	const leadingWidth = stringWidth(
		`[${sessions.length}] ${sessions.some(session => session.pinned) ? '[pinned] ' : ''}`,
	);
	const folderColumns = Math.max(
		1,
		Math.min(actualWidth, boxWidth) - 8 - leadingWidth - 3 - 8,
	);
	const compactLabels = useMemo(
		() => compactProjectLabels(labels.values(), folderColumns),
		[labels, folderColumns],
	);

	const loadSessions = useCallback(async () => {
		try {
			const filter = showAll ? undefined : {workingDirectory: process.cwd()};
			const sessionList = await sessionManager.listSessions(filter);
			// Sort by lastAccessedAt descending (most recent first)
			const sortedSessions = sessionList.sort(
				(a, b) =>
					new Date(b.lastAccessedAt).getTime() -
					new Date(a.lastAccessedAt).getTime(),
			);
			setSessions(sortedSessions);

			// Check if there are sessions in other projects
			if (!showAll && sortedSessions.length === 0) {
				const allSessions = await sessionManager.listSessions();
				setHasOtherSessions(allSessions.length > 0);
			}
		} catch (error) {
			console.error('Failed to load sessions:', error);
		} finally {
			setLoading(false);
		}
	}, [showAll]);

	useEffect(() => {
		void loadSessions();
	}, [loadSessions]);

	// Escape is ignored while loading, and once sessions are listed
	// FilterableSelectList owns it (Ink useInput is broadcast, so a second
	// active handler would fire onCancel twice). Only the empty state needs this.
	useInput(
		(_input, key) => {
			if (key.escape) {
				onCancel();
			}
		},
		{isActive: !loading && sessions.length === 0},
	);

	const confirmDelete = useCallback(async () => {
		const session = pendingDelete;
		if (!session) return;
		setPendingDelete(null);
		try {
			await onDeleteSession?.(session.id);
			setSessions(prev => prev.filter(s => s.id !== session.id));
		} catch (error) {
			console.error('Failed to delete session:', error);
		}
	}, [pendingDelete, onDeleteSession]);

	const togglePin = useCallback(
		async (sessionId: string) => {
			const session = sessions.find(s => s.id === sessionId);
			if (!session) return;
			const pinned = !session.pinned;
			try {
				await onPinSession?.(sessionId, pinned);
				setSessions(prev =>
					prev.map(s => (s.id === sessionId ? {...s, pinned} : s)),
				);
			} catch (error) {
				console.error('Failed to update session pin:', error);
			}
		},
		[sessions, onPinSession],
	);

	// The confirmation replaces the list, so FilterableSelectList is unmounted
	// and these keys cannot leak into the filter query.
	useInput(
		(input, key) => {
			if (key.escape) {
				setPendingDelete(null);
				return;
			}
			const char = input.toLowerCase();
			if (char === 'y') {
				void confirmDelete();
			} else if (char === 'n') {
				setPendingDelete(null);
			}
		},
		{isActive: pendingDelete !== null},
	);

	if (pendingDelete) {
		return (
			<TitledBoxWithPreferences
				title="Delete Session"
				width={boxWidth}
				borderColor={colors.warning}
				paddingX={2}
				paddingY={1}
				marginBottom={1}
			>
				<Box flexDirection="column">
					<Text>Delete "{pendingDelete.title}"?</Text>
					<Text color={colors.secondary}>
						Its conversation and artifacts will be removed permanently.
					</Text>
					<Box marginTop={1}>
						<Text color={colors.secondary}>y delete • n/Esc cancel</Text>
					</Box>
				</Box>
			</TitledBoxWithPreferences>
		);
	}

	if (loading) {
		return (
			<TitledBoxWithPreferences
				title="Recent Sessions"
				width={boxWidth}
				borderColor={colors.primary}
				paddingX={2}
				paddingY={1}
				marginBottom={1}
			>
				<Text color={colors.secondary}>Loading sessions...</Text>
			</TitledBoxWithPreferences>
		);
	}

	if (sessions.length === 0) {
		return (
			<TitledBoxWithPreferences
				title="Recent Sessions"
				width={boxWidth}
				borderColor={colors.secondary}
				paddingX={2}
				paddingY={1}
				marginBottom={1}
			>
				<Box flexDirection="column">
					{hasOtherSessions ? (
						<>
							<Text>No sessions for this project.</Text>
							<Text color={colors.secondary}>
								Use /resume --all to see all sessions.
							</Text>
						</>
					) : (
						<Text>No saved sessions found.</Text>
					)}
					<Box marginTop={1}>
						<Text color={colors.secondary}>Press Esc to close</Text>
					</Box>
				</Box>
			</TitledBoxWithPreferences>
		);
	}

	const titlesById = new Map(
		sessions.map(session => [session.id, session.title]),
	);

	const items = sessions.map((session, index) => {
		const prefix = `[${index + 1}] `;
		const pinMark = session.pinned ? '[pinned] ' : '';
		const parentTitle = session.parentId
			? titlesById.get(session.parentId)
			: undefined;
		const forkSuffix = parentTitle
			? ` · fork of ${truncate(parentTitle, 24)}`
			: '';
		const suffix = ` (${formatMessageCount(session.messageCount)}) - ${formatTimeAgo(session.lastAccessedAt)}${forkSuffix}`;
		if (showAll) {
			const label = labels.get(session.workingDirectory);
			const folder = label
				? (compactLabels.get(label) ?? label)
				: truncateMiddle('Unknown project', folderColumns);
			const beginning = `${prefix}${pinMark}`;
			// Keep titles and project labels readable before count and age on narrow terminals.
			const room = Math.max(
				1,
				Math.min(actualWidth, boxWidth) -
					stringWidth(beginning) -
					8 -
					3 -
					stringWidth(folder),
			);
			const metadata =
				room >= Math.min(12, stringWidth(session.title)) + stringWidth(suffix)
					? suffix
					: '';
			const title = cliTruncate(
				session.title,
				Math.max(1, room - stringWidth(metadata)),
				{truncationCharacter: '…'},
			);
			return {
				label: `${beginning}${title} [${folder}]${metadata}`,
				value: session.id,
				searchText: session.title,
				searchAliases: label ? [label] : [],
			};
		}
		// 4 accounts for the `> ` selector indicator + margin
		const maxTitleLength =
			actualWidth - prefix.length - pinMark.length - suffix.length - 8;
		const truncatedTitle =
			maxTitleLength > 10
				? truncate(session.title, maxTitleLength)
				: session.title;

		return {
			label: `${prefix}${pinMark}${truncatedTitle}${suffix}`,
			value: session.id,
			// Filter on the title alone: the count/age suffix would match most queries.
			searchText: session.title,
		};
	});

	const handleSelect = (value: string) => {
		const selectedSession = sessions.find(s => s.id === value);
		if (selectedSession) {
			onSelect(selectedSession);
		} else {
			onCancel();
		}
	};

	return (
		<TitledBoxWithPreferences
			title="Recent Sessions"
			width={boxWidth}
			borderColor={colors.primary}
			paddingX={2}
			paddingY={1}
			marginBottom={1}
		>
			<Box flexDirection="column">
				<FilterableSelectList
					items={items}
					onSelect={handleSelect}
					onCancel={onCancel}
					visibleCount={10}
					onDelete={
						onDeleteSession
							? id => {
									const session = sessions.find(s => s.id === id);
									if (session) setPendingDelete(session);
								}
							: undefined
					}
					onPin={onPinSession ? id => void togglePin(id) : undefined}
				/>
				<Box marginTop={1}>
					<Text color={colors.secondary}>
						{onDeleteSession || onPinSession
							? 'Type to filter • ↑/↓ to navigate • Enter select • Ctrl+D delete • Ctrl+P pin • Esc cancel'
							: 'Type to filter • ↑/↓ to navigate • Enter to select • Esc to cancel'}
					</Text>
				</Box>
			</Box>
		</TitledBoxWithPreferences>
	);
};

export default SessionSelector;
