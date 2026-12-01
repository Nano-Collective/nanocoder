import {accessSync, constants, statSync} from 'node:fs';
import {delimiter, join} from 'node:path';

/**
 * Resolve an executable name to a full path without spawning a shell,
 * applying PATHEXT on Windows. Returns undefined when nothing matches.
 * Names that already contain a path separator are checked in place.
 * Strip quotes from PATH entries to match cmd.exe resolution.
 */
export function resolveBinaryOnPath(name: string): string | undefined {
	const hasDir = /[\\/]/.test(name);
	const pathEntries = hasDir
		? ['']
		: (process.env.PATH ?? '')
				.split(delimiter)
				.map(entry => entry.replace(/^"(.*)"$/, '$1'))
				.filter(Boolean);
	const extensions =
		process.platform === 'win32'
			? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
					.split(';')
					.filter(Boolean)
			: [''];
	// A path that already carries its extension is tried as given first.
	if (hasDir && process.platform === 'win32') extensions.unshift('');

	for (const dir of pathEntries) {
		for (const ext of extensions) {
			const candidate = dir ? join(dir, name + ext) : name + ext;
			try {
				// Regular file only: a directory named like the binary must not
				// count as an installed executable.
				if (!statSync(candidate).isFile()) continue;
				// X_OK mirrors whether a shell could actually exec the file: it
				// checks the executable bit on Unix and is a no-op on Windows
				// (where PATHEXT above does the equivalent filtering).
				accessSync(candidate, constants.X_OK);
				return candidate;
			} catch {
				// Missing, not a file, or not executable — keep looking.
			}
		}
	}
	return undefined;
}
