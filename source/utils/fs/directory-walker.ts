import {lstat, readdir, realpath} from 'node:fs/promises';
import {join, relative} from 'node:path';
import {loadWalkIgnore, type WalkIgnore} from '@/utils/fs/gitignore-loader';
import {isPathInside, realResolvedPrefix} from '@/utils/fs/path-validation';

export interface DirectoryEntry {
	name: string;
	relativePath: string;
	type: 'file' | 'directory' | 'symlink';
	size?: number;
}

export interface WalkDirectoryOptions {
	root: string;
	dirPath: string;
	getContainingRoot?: (targetPath: string) => string;
	recursive?: boolean;
	maxDepth?: number;
	showHiddenFiles?: boolean;
	showSizes?: boolean;
	maxEntries?: number;
}

export interface WalkDirectoryResult {
	entries: DirectoryEntry[];
	hitCap: boolean;
	isIgnored: boolean;
	/** Entries of `dirPath` itself that were left out, by reason. */
	omitted: {hidden: number; ignored: number};
}

interface DirectoryQueueItem {
	currentPath: string;
	relativeTo: string;
	depth: number;
	root: string;
	ignoreBase: string;
	isInsideRoot: boolean;
	ig: WalkIgnore;
}

/**
 * Breadth-first directory walker respecting per-root .gitignore and
 * .nanocoderignore, depth limits, and entry limits.
 */
export async function walkDirectory(
	options: WalkDirectoryOptions,
): Promise<WalkDirectoryResult> {
	const {
		root,
		dirPath,
		getContainingRoot,
		recursive = false,
		maxDepth = 3,
		showHiddenFiles = false,
		showSizes = false,
		maxEntries,
	} = options;

	const realDirPath = realResolvedPrefix(dirPath);
	const rawInitialRoot = getContainingRoot
		? getContainingRoot(realDirPath)
		: root;
	const initialRoot = realResolvedPrefix(rawInitialRoot);

	const isInsideInitialRoot = isPathInside(realDirPath, initialRoot);
	const initialIgnoreBase = isInsideInitialRoot ? initialRoot : realDirPath;
	const initialIg = loadWalkIgnore(initialIgnoreBase);

	const listingHiddenDir = /(^|[/\\])\.[^./\\]/.test(
		relative(initialIgnoreBase, realDirPath),
	);

	if (isInsideInitialRoot) {
		const listedSegments = relative(initialRoot, realDirPath)
			.split(/[/\\]/)
			.filter(Boolean);
		for (let depth = 1; depth < listedSegments.length; depth++) {
			const ancestor = listedSegments.slice(0, depth);
			await initialIg.enter(join(initialRoot, ...ancestor), ancestor.join('/'));
		}
	}

	const relTarget = relative(initialIgnoreBase, realDirPath).replace(
		/\\/g,
		'/',
	);
	const isIgnored =
		Boolean(relTarget) &&
		isInsideInitialRoot &&
		initialIg.ignores(relTarget, true);

	const entries: DirectoryEntry[] = [];
	const omitted = {hidden: 0, ignored: 0};
	let hitCap = false;

	const queue: DirectoryQueueItem[] = [
		{
			currentPath: realDirPath,
			relativeTo: '',
			depth: 0,
			root: initialRoot,
			ignoreBase: initialIgnoreBase,
			isInsideRoot: isInsideInitialRoot,
			ig: initialIg,
		},
	];

	while (queue.length > 0) {
		const current = queue.shift();
		if (!current || current.depth > maxDepth) {
			continue;
		}

		let currentRoot = current.root;
		let currentIgnoreBase = current.ignoreBase;
		let currentIsInsideRoot = current.isInsideRoot;
		let currentIg = current.ig;

		if (getContainingRoot && current.depth > 0) {
			const rawContaining = getContainingRoot(current.currentPath);
			const containingRoot = await realpath(rawContaining).catch(() =>
				realResolvedPrefix(rawContaining),
			);
			if (containingRoot !== currentRoot) {
				currentRoot = containingRoot;
				currentIsInsideRoot = isPathInside(current.currentPath, currentRoot);
				currentIgnoreBase = currentIsInsideRoot
					? currentRoot
					: current.currentPath;
				currentIg = loadWalkIgnore(currentIgnoreBase);
			}
		}

		try {
			if (currentIsInsideRoot) {
				await currentIg.enter(
					current.currentPath,
					relative(currentRoot, current.currentPath).replace(/\\/g, '/'),
				);
			}

			const items = await readdir(current.currentPath, {withFileTypes: true});

			items.sort((a, b) => {
				if (a.isDirectory() && !b.isDirectory()) return -1;
				if (!a.isDirectory() && b.isDirectory()) return 1;
				return a.name.localeCompare(b.name);
			});

			for (const item of items) {
				// Skip hidden files unless showHiddenFiles is true or explicitly listing a hidden dir
				if (
					!showHiddenFiles &&
					item.name.startsWith('.') &&
					!listingHiddenDir
				) {
					if (current.depth === 0) omitted.hidden++;
					continue;
				}

				const fullPath = join(current.currentPath, item.name);
				const isDir = item.isDirectory();
				const ignorePath = relative(currentIgnoreBase, fullPath).replace(
					/\\/g,
					'/',
				);

				if (currentIg.ignores(ignorePath, isDir)) {
					if (current.depth === 0) omitted.ignored++;
					continue;
				}

				if (maxEntries !== undefined && entries.length >= maxEntries) {
					hitCap = true;
					break;
				}

				let type: 'file' | 'directory' | 'symlink' = 'file';
				if (item.isSymbolicLink()) {
					type = 'symlink';
				} else if (isDir) {
					type = 'directory';
				}

				const relativePath = current.relativeTo
					? `${current.relativeTo}/${item.name}`
					: item.name;

				let size: number | undefined;
				if (type === 'file' && showSizes) {
					try {
						const stats = await lstat(fullPath);
						size = stats.size;
					} catch {
						size = undefined;
					}
				}

				entries.push({
					name: item.name,
					relativePath,
					type,
					size,
				});

				if (recursive && isDir && current.depth < maxDepth) {
					queue.push({
						currentPath: fullPath,
						relativeTo: relativePath,
						depth: current.depth + 1,
						root: currentRoot,
						ignoreBase: currentIgnoreBase,
						isInsideRoot: currentIsInsideRoot,
						ig: currentIg,
					});
				}
			}

			if (hitCap) {
				break;
			}
		} catch (error: unknown) {
			if (
				error instanceof Error &&
				'code' in error &&
				error.code === 'EACCES'
			) {
				continue;
			}
			throw error;
		}
	}

	return {entries, hitCap, isIgnored, omitted};
}
