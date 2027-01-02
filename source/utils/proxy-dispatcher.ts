import {
	Agent,
	type Dispatcher,
	EnvHttpProxyAgent,
	setGlobalDispatcher,
} from 'undici';
import {hasProxyEnv} from './proxy-env.js';

/** Hosts on this machine: a proxy can't reach them, so they bypass it. */
const LOOPBACK_NO_PROXY = 'localhost,127.0.0.1,0.0.0.0,::1';

/**
 * Build the undici dispatcher for outbound traffic.
 *
 * Without proxy variables this is the plain `Agent` nanocoder has always
 * used. With `HTTP_PROXY` / `HTTPS_PROXY` (either case) it is an
 * `EnvHttpProxyAgent`, which also applies `NO_PROXY`. Loopback hosts always
 * connect directly, so local model servers work without setting `NO_PROXY`.
 *
 * `options` are the usual `Agent` options. A proxying agent ignores `connect`
 * for upstream sockets (it is used for the proxy hop), so the connect timeout
 * and TLS options are repeated as `connectTimeout`, `requestTls` (the target)
 * and `proxyTls` (an https:// proxy). Hosts matched by `NO_PROXY` are still
 * reached through a plain `Agent` built from the original `connect` options.
 */
export function createDispatcher(
	options: Agent.Options = {},
	env: NodeJS.ProcessEnv = process.env,
): Dispatcher {
	if (!hasProxyEnv(env)) {
		return new Agent(options);
	}

	const {connect} = options;
	const {timeout, ...tls} =
		connect && typeof connect === 'object' ? connect : {timeout: undefined};
	return new EnvHttpProxyAgent({
		...options,
		...(timeout !== undefined ? {connectTimeout: timeout} : {}),
		noProxy: [env.no_proxy ?? env.NO_PROXY, LOOPBACK_NO_PROXY]
			.filter(Boolean)
			.join(','),
		requestTls: tls,
		proxyTls: tls,
	});
}

let globalInstalled = false;

/**
 * Route Node's global `fetch` (sign-in, model lists, HTTP MCP servers, and
 * libraries that take no dispatcher option) through the proxy too. Called at
 * startup. A no-op without proxy variables, and only installs once.
 */
export async function installProxyGlobalDispatcher(
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (globalInstalled || !hasProxyEnv(env)) {
		return;
	}
	setGlobalDispatcher(createDispatcher({}, env));
	globalInstalled = true;
}
