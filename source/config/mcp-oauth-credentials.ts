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
 * Normalizes a server URL into the store key: no hash, lowercase host, and
 * no trailing slash on the root path unless a query string is present. Two
 * spellings of one endpoint map to one login.
 */
export function mcpOAuthCredentialKey(serverUrl: string): string {
	try {
		const url = new URL(serverUrl);
		url.hash = '';
		url.hostname = url.hostname.toLowerCase();
		const key = url.toString();
		// Only drop the root-path slash when there is no query string; otherwise
		// `key.endsWith('/')` would trim a trailing `/` from a query parameter.
		return url.pathname === '/' && !url.search && key.endsWith('/')
			? key.slice(0, -1)
			: key;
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
 * Serialize a read-modify-write under a lock file next to the store so
 * concurrent processes do not overwrite each other's entries.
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
 * Returns true when something was removed. `isStale` is asked, under the lock,
 * whether the stored entry is still the one the caller wants gone: another
 * process may have refreshed it or signed in again since.
 */
export async function removeMCPOAuthCredential(
	serverUrl: string,
	scope: 'all' | 'tokens' | 'client' = 'all',
	isStale: (entry: MCPOAuthCredential) => boolean = () => true,
): Promise<boolean> {
	return mutateStore(() => {
		const store = credentialStore.load();
		const key = mcpOAuthCredentialKey(serverUrl);
		const entry = store[key];
		if (!entry || !isStale(entry)) {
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
