/**
 * Runs an async conversion while keeping `globalThis.process` intact.
 *
 * HTML conversions use happy-dom, which can overwrite the global `process`
 * object while a window is alive. This wrapper saves the reference before the
 * conversion and restores it afterward.
 */

export async function withPreservedProcess<T>(
	fn: () => Promise<T>,
): Promise<T> {
	const savedProcess = globalThis.process;
	try {
		return await fn();
	} finally {
		globalThis.process = savedProcess;
	}
}
