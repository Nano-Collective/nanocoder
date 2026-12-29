const PROXY_ENV_VARS = [
	'HTTP_PROXY',
	'http_proxy',
	'HTTPS_PROXY',
	'https_proxy',
] as const;

/**
 * True when an HTTP(S) proxy is configured in the environment. `NO_PROXY` on
 * its own does not count: it only carves exceptions out of a proxy. Separate
 * from the dispatcher so asking does not load undici.
 */
export function hasProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	return PROXY_ENV_VARS.some(name => Boolean(env[name]?.trim()));
}
