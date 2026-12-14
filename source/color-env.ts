/**
 * Colour opt-out for the Ink TUI. chalk (and so Ink) does not read `NO_COLOR`,
 * only `FORCE_COLOR`, so `NO_COLOR` and `--no-color` are translated to
 * `FORCE_COLOR=0` before chalk is first loaded. Keep this module free of
 * imports: it must run before anything that pulls in chalk.
 */
export function applyNoColor(
	args: readonly string[],
	env: NodeJS.ProcessEnv,
): void {
	// An explicit flag wins over an inherited FORCE_COLOR. Stop at `--` so a
	// later `--no-color` in an unquoted `run` prompt is not treated as a flag.
	if (hasNoColorFlag(args)) {
		env.FORCE_COLOR = '0';
		return;
	}
	// no-color.org: only a non-empty NO_COLOR counts. An explicit FORCE_COLOR
	// from the user is respected.
	if (env.NO_COLOR && env.FORCE_COLOR === undefined) {
		env.FORCE_COLOR = '0';
	}
}

function hasNoColorFlag(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === '--') {
			return false;
		}
		if (arg === '--no-color') {
			return true;
		}
	}
	return false;
}
