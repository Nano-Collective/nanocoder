import {loadPlugins} from '@/plugins/host';
import {setAutoCommitClient} from '@/services/auto-commit';
import type {LLMClient} from '@/types/core';
import {setMessageQueueSink} from '@/utils/message-queue-core';

export interface DaemonSessionDeps {
	setAutoCommitClient: (client: LLMClient | null) => void;
	loadPlugins: (trusted: boolean) => Promise<void>;
}

/**
 * Per-process setup the TUI and --plain do for their sessions, done once for
 * the daemon. `nanocoder daemon start` only spawns the daemon after the
 * project passes its trust gate, so plugins load as trusted, the way --plain
 * loads them after its own gate. The client also writes `autoCommit` messages.
 */
export async function prepareDaemonSession(
	client: LLMClient,
	deps: DaemonSessionDeps = {setAutoCommitClient, loadPlugins},
): Promise<void> {
	deps.setAutoCommitClient(client);
	await deps.loadPlugins(true);
}

/**
 * Send queued errors and warnings to stderr, which is the daemon log. There is
 * no chat here, so a skipped trigger or a config problem would otherwise go
 * unseen.
 */
export function logQueuedProblems(): void {
	setMessageQueueSink((type, message) => {
		if (type === 'error' || type === 'warning') console.error(message);
	});
}
