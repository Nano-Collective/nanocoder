import {tokenizeEnvReferences} from '@/config/env-substitution';
import type {MCPServerConfig} from '@/types/config';
import {notifyWarning} from '@/utils/message-queue-core';

// Names of env vars and headers that carry credentials, e.g. API_KEY,
// GITHUB_TOKEN, Authorization, X-API-Key, Cookie.
const CREDENTIAL_NAME = /token|key|secret|password|auth|cookie/i;

/**
 * True when a raw config value holds a literal credential: it is not empty
 * and has no environment variable reference, or a reference's
 * `${VAR:-default}` carries a default that is itself a literal. Text around a
 * reference, such as `Bearer $TOKEN`, is allowed, and so is a default that
 * only points at another variable, such as `${TOKEN:-$FALLBACK_TOKEN}`.
 * References are read by the same tokenizer that expands them, so `$$TOKEN`
 * (a literal `$TOKEN`) and `$lowercase` (never expanded) count as hardcoded.
 */
function isHardcodedValue(value: string): boolean {
	if (value.trim() === '') return false;
	let hasReference = false;
	for (const token of tokenizeEnvReferences(value)) {
		if (token.kind !== 'reference') continue;
		if (token.defaultValue && isHardcodedValue(token.defaultValue)) {
			return true;
		}
		hasReference = true;
	}
	return !hasReference;
}

function isLoopbackHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
	return (
		host === 'localhost' ||
		host.endsWith('.localhost') ||
		host === '::1' ||
		/^127(?:\.\d{1,3}){3}$/.test(host)
	);
}

/**
 * For a plain http or ws URL whose host is not a loopback address, returns
 * the scheme and host to name in the warning (never the path, query or user
 * info, which can hold expanded secrets). Otherwise undefined.
 */
function cleartextRemoteOrigin(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		const parsed = new URL(url);
		if (
			(parsed.protocol === 'http:' || parsed.protocol === 'ws:') &&
			!isLoopbackHost(parsed.hostname)
		) {
			return `${parsed.protocol}//${parsed.host}`;
		}
	} catch {
		// Not a valid URL; the MCP client reports that on connect.
	}
	return undefined;
}

/**
 * Collect MCP security findings as strings (no logging). Exported so tests
 * and callers can assert on the scanner without capturing notifyWarning, which
 * is a module binding and not monkey-patchable from globalThis.
 *
 * Prefers rawEnv/rawHeaders (pre-substitution snapshots from the loader) so
 * `$API_KEY` is not reported as a hardcoded credential after env expansion.
 */
export function collectMCPSecurityFindings(
	mcpServers: MCPServerConfig[],
	{transportOnly = false}: {transportOnly?: boolean} = {},
): string[] {
	const findings: string[] = [];

	for (const server of mcpServers) {
		const env = server.rawEnv ?? server.env;
		if (env && !transportOnly) {
			for (const [key, value] of Object.entries(env)) {
				if (
					typeof value === 'string' &&
					CREDENTIAL_NAME.test(key) &&
					isHardcodedValue(value)
				) {
					findings.push(
						`Security warning: Hardcoded credential detected in MCP server "${server.name}" for environment variable "${key}". ` +
							'Consider using environment variable references (e.g., "$API_KEY") instead of hardcoded values.',
					);
				}
			}
		}

		const headers = server.rawHeaders ?? server.headers;
		const credentialHeaders: string[] = [];
		if (headers) {
			for (const [key, value] of Object.entries(headers)) {
				if (typeof value !== 'string' || !CREDENTIAL_NAME.test(key)) {
					continue;
				}
				credentialHeaders.push(key);
				if (!transportOnly && isHardcodedValue(value)) {
					findings.push(
						`Security warning: Hardcoded header value detected in MCP server "${server.name}" for header "${key}". ` +
							'Consider using environment variable references (e.g., "$HEADER_VALUE") instead of hardcoded values.',
					);
				}
			}
		}

		const cleartextOrigin = cleartextRemoteOrigin(server.url);
		if (credentialHeaders.length > 0 && cleartextOrigin) {
			findings.push(
				`Security warning: MCP server "${server.name}" sends credential headers (${credentialHeaders.map(h => `"${h}"`).join(', ')}) over an unencrypted connection to ${cleartextOrigin}. ` +
					'Use an https:// or wss:// URL.',
			);
		}
	}

	return findings;
}

/**
 * Validate MCP configuration for security issues
 * Checks for hardcoded credentials and other security concerns
 */
export function validateMCPConfigSecurity(mcpServers: MCPServerConfig[]): void {
	for (const finding of collectMCPSecurityFindings(mcpServers)) {
		notifyWarning(finding);
	}
}

/**
 * Hardcoded credentials are only reported for project-level servers, since
 * those files are the ones that get committed. Credential headers sent over
 * cleartext leak on the wire wherever the server was configured, so that
 * check covers every source.
 */
export function validateProjectConfigSecurity(
	mcpServers: MCPServerConfig[],
): void {
	for (const server of mcpServers) {
		const findings = collectMCPSecurityFindings([server], {
			transportOnly: server.source !== 'project',
		});
		for (const finding of findings) {
			notifyWarning(finding);
		}
	}
}
