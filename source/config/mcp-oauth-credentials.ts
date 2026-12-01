/**
 * User-level storage for OAuth credentials of remote MCP servers.
 *
 * Keyed by the server URL rather than its config name, so the same hosted
 * server configured under two names (or in two projects) shares one login,
 * and a renamed entry does not orphan its tokens. Stored under the config
 * path (e.g. ~/.config/nanocoder/) with 0600 permissions, like the Copilot
 * and Codex credentials, so tokens never land in a project directory.
 */

import {existsSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import type {
	OAuthClientInformationMixed,
	OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {createJsonCredentialStore} from '@/config/json-credential-store';
import {withExclusiveLock} from '@/utils/fs/exclusive-file-lock';

const FILENAME = 'mcp-oauth-credentials.json';

export interface MCPOAuthCredential {
	/** Client registration obtained via dynamic client registration. */
	clientInformation?: OAuthClientInformationMixed;
	/** Access/refresh tokens issued by the authorization server. */
	tokens?: OAuthTokens;
	/** Epoch milliseconds when `tokens` were saved, for expiry bookkeeping. */
	tokensSavedAt?: number;
}

const credentialStore = createJsonCredentialStore<MCPOAuthCredential>(FILENAME);

/**
 * Normalizes a server URL into the store key: no hash, no trailing slash,
 * lowercase host. Two spellings of one endpoint map to one login.
 */
export function mcpOAuthCredentialKey(serverUrl: string): string {
	try {
		const url = new URL(serverUrl);
		url.hash = '';
		url.hostname = url.hostname.toLowerCase();
		const key = url.toString();
		return key.endsWith('/') && url.pathname === '/' ? key.slice(0, -1) : key;
	} catch {
		return serverUrl;
	}
}

export function loadMCPOAuthCredential(
	serverUrl: string,
): MCPOAuthCredential | null {
	const store = credentialStore.load();
	const entry = store[mcpOAuthCredentialKey(serverUrl)];
	if (!entry || typeof entry !== 'object') {
		return null;
	}
	return entry;
}

/**
 * Run a read-modify-write of the store under a cross-process exclusive lock.
 *
 * Atomic replacement keeps the JSON intact, but nothing about it coordinates
 * two Nanocoder processes that each load the store, change their own entry
 * and write the whole file back: the second writer silently drops the first
 * one's entry (Nano-Collective/nanocoder#2476). The lock file lives next to
 * the store, so every process contending for the same config directory
 * serializes here; the operation re-reads the store inside the lock, so a
 * save always lands on top of whatever the previous writer persisted.
 */
async function mutateStore<T>(operation: () => T): Promise<T> {
	const storePath = credentialStore.path();
	const dir = dirname(storePath);
	if (!existsSync(dir)) {
		mkdirSync(dir, {recursive: true});
	}
	return withExclusiveLock(`${storePath}.lock`, async () => operation());
}

/** Merge `patch` into the stored credential for `serverUrl`. */
export async function saveMCPOAuthCredential(
	serverUrl: string,
	patch: Partial<MCPOAuthCredential>,
): Promise<void> {
	await mutateStore(() => {
		const store = credentialStore.load();
		const key = mcpOAuthCredentialKey(serverUrl);
		store[key] = {...(store[key] ?? {}), ...patch};
		credentialStore.write(store);
	});
}

/**
 * Remove stored credentials for `serverUrl`. `scope` limits the removal to
 * the tokens (keeping the client registration) or the client registration.
 * Returns true when something was removed.
 */
export async function removeMCPOAuthCredential(
	serverUrl: string,
	scope: 'all' | 'tokens' | 'client' = 'all',
): Promise<boolean> {
	return mutateStore(() => {
		const store = credentialStore.load();
		const key = mcpOAuthCredentialKey(serverUrl);
		const entry = store[key];
		if (!entry) {
			return false;
		}
		if (scope === 'all') {
			delete store[key];
		} else if (scope === 'tokens') {
			delete entry.tokens;
			delete entry.tokensSavedAt;
		} else {
			delete entry.clientInformation;
		}
		credentialStore.write(store);
		return true;
	});
}
