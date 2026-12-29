import {lookup} from 'node:dns/promises';
import {isIP, type LookupFunction} from 'node:net';

/**
 * Reject fetch_url targets that are loopback, private, link-local, or cloud
 * metadata.
 *
 * `assertPublicHttpUrl` judges the URL text: hostname spellings and IP
 * literals. It cannot see where a name points, so `assertResolvedPublicHttpUrl`
 * also resolves the host and rejects it when any address is blocked - a public
 * record such as `localtest.me` or `169.254.169.254.nip.io` leads to an
 * internal address without being one (#1662).
 *
 * `fetch-url.tsx` resolves redirects itself and runs every hop through the
 * validator, so a `http://attacker.example/r` -> `http://169.254.169.254/`
 * chain is rejected at the hop rather than followed (#1089).
 *
 * A name can also change its answer between that check and the connection (DNS
 * rebinding), so `fetch-url.tsx` connects through `publicOnlyLookup`, which
 * judges the very addresses the socket is about to use. The exception is a
 * configured HTTP(S)_PROXY: there the proxy resolves the name, out of reach.
 */

function parseIpv4(host: string): number | null {
	const parts = host.split('.');
	if (parts.length !== 4) return null;
	let n = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const oct = Number(part);
		if (oct > 255) return null;
		n = ((n << 8) | oct) >>> 0;
	}
	return n;
}

function ipv4InCidr(ip: number, base: number, prefix: number): boolean {
	const mask = (0xffffffff << (32 - prefix)) >>> 0;
	return (ip & mask) === (base & mask);
}

function isNonPublicIpv4(ip: number): boolean {
	return (
		ipv4InCidr(ip, 0x00000000, 8) || // 0.0.0.0/8
		ipv4InCidr(ip, 0x0a000000, 8) || // 10.0.0.0/8
		ipv4InCidr(ip, 0x64400000, 10) || // 100.64.0.0/10 CGNAT
		ipv4InCidr(ip, 0x7f000000, 8) || // 127.0.0.0/8
		ipv4InCidr(ip, 0xa9fe0000, 16) || // 169.254.0.0/16
		ipv4InCidr(ip, 0xac100000, 12) || // 172.16.0.0/12
		ipv4InCidr(ip, 0xc0000000, 24) || // 192.0.0.0/24 IETF protocol assignments
		ipv4InCidr(ip, 0xc0a80000, 16) || // 192.168.0.0/16
		ipv4InCidr(ip, 0xc6120000, 15) || // 198.18.0.0/15 benchmarking
		ipv4InCidr(ip, 0xe0000000, 4) || // 224.0.0.0/4 multicast
		ipv4InCidr(ip, 0xf0000000, 4) || // 240.0.0.0/4 reserved, incl. 255.255.255.255
		ip === 0xa83f8110 // 168.63.129.16 Azure wire server
	);
}

/** The eight 16-bit groups of an IPv6 address, or null if `host` is not one. */
function parseIpv6(host: string): number[] | null {
	// Resolver output can carry a zone (`fe80::1%eth0`); URL hostnames cannot.
	let text = host.replace(/%.*$/, '');
	if (isIP(text) !== 6) return null;
	// A dotted IPv4 tail (`::ffff:127.0.0.1`) stands for the last two groups.
	const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
	if (dotted?.[1]) {
		const v4 = parseIpv4(dotted[1]);
		if (v4 === null) return null;
		text = `${text.slice(0, dotted.index)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
	}
	const [head = '', tail] = text.split('::');
	const left = head ? head.split(':') : [];
	const right = tail ? tail.split(':') : [];
	const zeros =
		tail === undefined ? [] : Array(8 - left.length - right.length).fill('0');
	return [...left, ...zeros, ...right].map(group => Number.parseInt(group, 16));
}

/**
 * The IPv4 address an IPv6 address carries, for the formats that embed one. A
 * connection to them can reach that IPv4 host through a NAT64 gateway, a 6to4
 * relay, or a stack that still honours IPv4-compatible addresses (#1942).
 */
function ipv4FromIpv6(groups: number[]): number | null {
	const [a, b, c, d, e, f, g, h] = groups;
	const low32 = ((g << 16) | h) >>> 0;
	if (a === 0 && b === 0 && c === 0 && d === 0) {
		// ::/96 IPv4-compatible and ::ffff:0:0/96 IPv4-mapped
		if (e === 0 && (f === 0 || f === 0xffff)) return low32;
		// ::ffff:0:0:0/96 IPv4-translated
		if (e === 0xffff && f === 0) return low32;
	}
	// 64:ff9b::/96 NAT64 well-known prefix only; other RFC 6052 prefixes are not decoded
	if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) {
		return low32;
	}
	// 2002::/16 6to4: the IPv4 address follows the prefix
	if (a === 0x2002) return ((b << 16) | c) >>> 0;
	return null;
}

/** IPv6 prefixes that are blocked outright, whatever IPv4 they embed. */
function isReservedIpv6(groups: number[]): boolean {
	const [a, b, c] = groups;
	// 64:ff9b:1::/48 NAT64 local-use prefix (RFC 8215)
	if (a === 0x64 && b === 0xff9b && c === 1) return true;
	// 2001::/32 Teredo, narrower than 2001::/16 so 2001:db8::/32 stays usable
	return a === 0x2001 && b === 0;
}

function isBlockedIpv6(host: string): boolean {
	if (!host.includes(':')) return false;
	if (host === '::1' || host === '::') return true;
	if (/^fe[89ab]/i.test(host)) return true; // fe80::/10 link-local
	if (/^fe[cdef]/i.test(host)) return true; // fec0::/10 site-local
	if (/^ff/i.test(host)) return true; // ff00::/8 multicast
	if (/^f[cd]/i.test(host)) return true; // fc00::/7 unique-local
	return false;
}

const METADATA_HOSTS = new Set([
	'localhost',
	'metadata',
	'metadata.goog',
	'metadata.google.internal',
]);

export function isBlockedFetchHost(hostname: string): boolean {
	// Trailing-dot FQDNs (`localhost.`, `metadata.google.internal.`) are a
	// different hostname string; Node does not strip them.
	const host = hostname.toLowerCase().replace(/\.$/, '');
	if (METADATA_HOSTS.has(host)) return true;
	// RFC 6761 reserves the whole `.localhost` zone for loopback, and
	// systemd-resolved resolves every label under it to 127.0.0.1.
	if (host.endsWith('.localhost')) return true;

	const bare = host.replace(/^\[|\]$/g, '');
	const v6 = parseIpv6(bare);
	if (v6 && isReservedIpv6(v6)) return true;
	const v4 = parseIpv4(bare) ?? (v6 ? ipv4FromIpv6(v6) : null);
	if (v4 !== null) return isNonPublicIpv4(v4);
	return isBlockedIpv6(bare);
}

export function assertPublicHttpUrl(urlString: string): void {
	let parsed: URL;
	try {
		parsed = new URL(urlString);
	} catch {
		throw new Error(`Invalid URL format: ${urlString}`);
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(
			`Invalid URL protocol "${parsed.protocol}". Only http: and https: are supported.`,
		);
	}

	if (isBlockedFetchHost(parsed.hostname)) {
		throw new Error(
			`Cannot fetch from internal/private network address: ${parsed.hostname}`,
		);
	}
}

/**
 * Host lookup shared by fetch_url and the browser tool's request filter.
 * Specs swap `resolve` so they never reach real DNS.
 */
export const hostResolver = {
	resolve: async (hostname: string): Promise<string[]> =>
		(await lookup(hostname, {all: true})).map(({address}) => address),
};

/**
 * `assertPublicHttpUrl`, plus a lookup of the host: every address it resolves
 * to must be public. One blocked address among several is enough to reject,
 * since the connection may use any of them. A name that does not resolve is
 * rejected too, rather than left for the fetch to fail on.
 */
export async function assertResolvedPublicHttpUrl(
	urlString: string,
): Promise<void> {
	assertPublicHttpUrl(urlString);

	const host = new URL(urlString).hostname.replace(/^\[|\]$/g, '');
	// An IP literal needs no lookup; the check above already judged it.
	if (isIP(host)) return;

	await resolvePublicAddresses(host);
}

/** A name that led to an internal address, before or while connecting. */
export class BlockedAddressError extends Error {}

async function resolvePublicAddresses(host: string): Promise<string[]> {
	const addresses = await hostResolver.resolve(host);
	const blocked = addresses.find(isBlockedFetchHost);
	if (blocked !== undefined) {
		throw new BlockedAddressError(
			`Cannot fetch from internal/private network address: ${host} resolves to ${blocked}`,
		);
	}
	return addresses;
}

/** A socket `lookup` that fails when the name has an internal address. */
export const publicOnlyLookup: LookupFunction = (
	hostname,
	options,
	callback,
) => {
	resolvePublicAddresses(hostname).then(
		addresses => {
			const entries = addresses
				.map(address => ({address, family: isIP(address)}))
				.filter(
					({family}) => !options.family || family === Number(options.family),
				);
			if (options.all) {
				callback(null, entries);
			} else if (entries[0]) {
				callback(null, entries[0].address, entries[0].family);
			} else {
				callback(new Error(`No address found for ${hostname}`), '');
			}
		},
		error => callback(error, ''),
	);
};
