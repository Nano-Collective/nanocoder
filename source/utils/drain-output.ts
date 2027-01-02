/**
 * Leaving the process without losing output.
 *
 * Writes to a pipe are asynchronous, and `process.exit()` throws away whatever
 * the reader has not taken yet: a 300 KB report arrived as its first 64 KB, with
 * exit code 0. Every path that prints and then exits waits here first.
 *
 * Free of imports, so the CLI fast paths can load it.
 */

/** Give up on a reader that has taken nothing for this long. */
const STALL_LIMIT_MS = 30_000;
const POLL_MS = 100;

type OutputStream = Pick<
	NodeJS.WriteStream,
	'write' | 'on' | 'writableLength' | 'destroyed'
>;

/**
 * Bytes the reader has not taken. A single large write counts in full in
 * `writableLength` until all of it is gone, so the handle's own queue is what
 * shows a slow reader making progress.
 */
function unread(stream: OutputStream): number {
	const handle = (stream as {_handle?: {writeQueueSize?: number}})._handle;
	return stream.writableLength + (handle?.writeQueueSize ?? 0);
}

/** Resolves false when the reader stopped reading and output was left over. */
async function drainStream(
	stream: OutputStream,
	stallLimitMs: number,
): Promise<boolean> {
	// `| head` closes the pipe early. That is the reader's choice, not an error,
	// and without a listener it would be thrown as an uncaught exception.
	stream.on('error', () => {});
	if (stream.destroyed || unread(stream) === 0) return true;

	return new Promise(resolve => {
		let left = unread(stream);
		let lastProgress = Date.now();
		const finish = (drained: boolean) => {
			clearInterval(timer);
			resolve(drained);
		};
		// Not one fixed deadline: a slow reader that keeps reading gets it all.
		const timer = setInterval(() => {
			const now = unread(stream);
			if (stream.destroyed || now === 0) return finish(true);
			if (now !== left) {
				left = now;
				lastProgress = Date.now();
			} else if (Date.now() - lastProgress >= stallLimitMs) {
				finish(false);
			}
		}, POLL_MS);
		// Runs after everything queued before it, and also when the pipe breaks.
		stream.write('', () => finish(true));
	});
}

/**
 * Wait until stdout and stderr have been read. Resolves false when a reader
 * kept its end open but stopped reading, so the output is incomplete.
 *
 * @internal Exported for the spec.
 */
export async function drainOutput(
	stallLimitMs = STALL_LIMIT_MS,
	streams: OutputStream[] = [process.stdout, process.stderr],
): Promise<boolean> {
	const drained = await Promise.all(
		streams.map(stream => drainStream(stream, stallLimitMs)),
	);
	return drained.every(Boolean);
}

/** The exit code to use once the output is out: cut output is a failure. */
export async function settleExitCode(exitCode: number): Promise<number> {
	if (await drainOutput()) return exitCode;
	process.stderr.write(
		`nanocoder: gave up after ${STALL_LIMIT_MS / 1000}s because nothing was reading the output, which is incomplete.\n`,
	);
	return exitCode || 1;
}

/** `process.exit()` that delivers the output first. */
export async function exitAfterOutput(exitCode = 0): Promise<never> {
	process.exit(await settleExitCode(exitCode));
}
