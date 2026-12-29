// `@nanocollective/get-md` (and its transitive chain: cheerio, turndown,
// readability, domutils, entities) is loaded lazily inside the handler —
// only users who actually invoke `fetch_url` pay the cost.
import {Box, Text} from 'ink';
import React from 'react';
import {Agent, Dispatcher1Wrapper} from 'undici';
import {DEFAULT_TERMINAL_COLUMNS, MAX_URL_CONTENT_BYTES} from '@/constants';
import {useTheme} from '@/hooks/useTheme';
import {
	assertResolvedPublicHttpUrl,
	BlockedAddressError,
	publicOnlyLookup,
} from '@/tools/fetch-url-guard';
import type {NanocoderToolExport} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {withPreservedProcess} from '@/utils/preserve-process';
import {installProxyGlobalDispatcher} from '@/utils/proxy-dispatcher';
import {hasProxyEnv} from '@/utils/proxy-env';
import {estimateTokens} from '@/utils/token-calculator';

interface FetchArgs {
	url: string;
	start_index?: number;
	max_length?: number;
}

const MAX_REDIRECTS = 5;
const URL_FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_FETCH_ATTEMPTS = 3;
const FETCH_RETRY_DELAY_MS = 500;
const MAX_FETCH_RETRY_DELAY_MS = 30_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/** Statuses that mean "this server will not answer a HEAD", so retry as GET. */
const HEAD_UNSUPPORTED_STATUS_CODES = new Set([400, 403, 405, 501]);

/**
 * Ask one hop what it is, without downloading it.
 *
 * The redirect walk only needs a status and a `Location`, so it asks for
 * headers rather than a body. The resolved page is downloaded once afterward
 * for conversion; fetching its body here would waste bandwidth.
 *
 * Not every server answers HEAD. One that refuses, or that fails outright,
 * falls back to a GET whose body is discarded - the old behaviour, now only
 * on the servers that actually need it.
 */
const createUrlFetchSignal = (abortSignal?: AbortSignal): AbortSignal =>
	abortSignal
		? AbortSignal.any([abortSignal, AbortSignal.timeout(URL_FETCH_TIMEOUT_MS)])
		: AbortSignal.timeout(URL_FETCH_TIMEOUT_MS);

let publicOnlyDispatcher: Dispatcher1Wrapper | undefined;

/**
 * `fetch` that checks the address again as it connects, so a name that
 * resolves differently the second time cannot reach an internal host. Behind a
 * proxy the proxy resolves the name, so the global dispatcher is kept.
 */
const fetchPublic = async (
	url: string,
	init: RequestInit,
): Promise<Response> => {
	if (hasProxyEnv()) return await fetch(url, init);
	// Node's fetch is built on an older undici than the installed one; the
	// wrapper translates between their handler interfaces.
	publicOnlyDispatcher ??= new Dispatcher1Wrapper(
		new Agent({connect: {lookup: publicOnlyLookup}}),
	);
	try {
		return await fetch(url, {
			...init,
			dispatcher: publicOnlyDispatcher,
		} as RequestInit);
	} catch (error) {
		// fetch reports every connection problem as "fetch failed".
		if (error instanceof Error && error.cause instanceof BlockedAddressError) {
			throw error.cause;
		}
		throw error;
	}
};

const probeHop = async (
	url: string,
	abortSignal?: AbortSignal,
): Promise<Response> => {
	try {
		const head = await fetchPublic(url, {
			method: 'HEAD',
			redirect: 'manual',
			signal: createUrlFetchSignal(abortSignal),
		});
		if (!HEAD_UNSUPPORTED_STATUS_CODES.has(head.status)) {
			return head;
		}
		await head.body?.cancel();
	} catch (error) {
		if (abortSignal?.aborted) throw error;
		// Network-level refusal of the HEAD itself; let the GET report the
		// real error so the message the model sees is unchanged.
	}

	return await fetchPublic(url, {
		redirect: 'manual',
		signal: createUrlFetchSignal(abortSignal),
	});
};

const resolveSafeRedirects = async (
	url: string,
	abortSignal?: AbortSignal,
): Promise<string> => {
	let currentUrl = url;

	for (let redirectCount = 0; ; redirectCount++) {
		abortSignal?.throwIfAborted();
		const validation = await fetchUrlValidator({url: currentUrl});
		if (!validation.valid) {
			throw new Error(validation.error);
		}

		const response = await probeHop(currentUrl, abortSignal);

		try {
			if (!REDIRECT_STATUS_CODES.has(response.status)) {
				return currentUrl;
			}

			const location = response.headers.get('location');
			if (!location) {
				throw new Error(
					`Redirect response from ${currentUrl} did not include a Location header`,
				);
			}

			if (redirectCount >= MAX_REDIRECTS) {
				throw new Error(`Too many redirects while fetching ${url}`);
			}

			currentUrl = new URL(location, currentUrl).toString();
		} finally {
			await response.body?.cancel();
		}
	}
};

const waitBeforeFetchRetry = (
	delayMs: number,
	abortSignal?: AbortSignal,
): Promise<void> =>
	new Promise((resolve, reject) => {
		if (abortSignal?.aborted) {
			reject(abortSignal.reason);
			return;
		}
		const timer = setTimeout(() => {
			abortSignal?.removeEventListener('abort', onAbort);
			resolve();
		}, delayMs);
		const onAbort = () => {
			clearTimeout(timer);
			abortSignal?.removeEventListener('abort', onAbort);
			reject(abortSignal?.reason);
		};
		abortSignal?.addEventListener('abort', onAbort, {once: true});
	});

const getFetchRetryDelay = (
	attempt: number,
	retryAfter: string | null,
): number => {
	const retryAfterValue = retryAfter?.trim();
	if (retryAfterValue) {
		const seconds = Number(retryAfterValue);
		const retryAt = Date.parse(retryAfterValue);
		const requestedDelay = Number.isFinite(seconds)
			? seconds * 1000
			: Number.isFinite(retryAt)
				? Math.max(0, retryAt - Date.now())
				: undefined;
		if (requestedDelay !== undefined) {
			return Math.min(requestedDelay, MAX_FETCH_RETRY_DELAY_MS);
		}
	}
	const exponentialDelay = FETCH_RETRY_DELAY_MS * 2 ** attempt;
	return Math.min(
		exponentialDelay + exponentialDelay * 0.25 * Math.random(),
		MAX_FETCH_RETRY_DELAY_MS,
	);
};

const readPageResponse = async (response: Response): Promise<Buffer> => {
	const contentLength = Number(response.headers.get('content-length'));
	if (
		Number.isFinite(contentLength) &&
		contentLength > MAX_FETCH_RESPONSE_BYTES
	) {
		await response.body?.cancel();
		throw new Error(
			`Response too large: Content-Length ${contentLength} exceeds maxBytes ${MAX_FETCH_RESPONSE_BYTES}`,
		);
	}

	if (!response.body) {
		const body = Buffer.from(await response.arrayBuffer());
		if (body.byteLength > MAX_FETCH_RESPONSE_BYTES) {
			throw new Error(
				`Response too large: body exceeds maxBytes ${MAX_FETCH_RESPONSE_BYTES}`,
			);
		}
		return body;
	}

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let received = 0;
	try {
		while (true) {
			const {value, done} = await reader.read();
			if (done) break;
			if (!value) continue;
			received += value.byteLength;
			if (received > MAX_FETCH_RESPONSE_BYTES) {
				await reader.cancel();
				throw new Error(
					`Response too large: body exceeds maxBytes ${MAX_FETCH_RESPONSE_BYTES}`,
				);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks);
};

interface PageResponse {
	body: Buffer;
	contentType: string;
}

const HTML_CONTENT_TYPES = new Set(['text/html', 'application/xhtml+xml']);

const decodeText = ({body, contentType}: PageResponse): string => {
	const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1];
	try {
		return new TextDecoder(charset ?? 'utf-8').decode(body);
	} catch {
		// A charset label the runtime does not know.
		return new TextDecoder().decode(body);
	}
};

/**
 * HTML and PDF pages become markdown. Anything else that is text (source code,
 * JSON, markdown, CSV) is returned unchanged: run through the HTML converter it
 * would lose its line breaks and everything that looks like a tag.
 */
const pageToText = async (page: PageResponse, url: string): Promise<string> => {
	const type = page.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
	const isPdf =
		type === 'application/pdf' ||
		(!HTML_CONTENT_TYPES.has(type) &&
			new URL(url).pathname.toLowerCase().endsWith('.pdf'));

	if (!isPdf) {
		const text = decodeText(page);
		const isHtml =
			HTML_CONTENT_TYPES.has(type) ||
			(type === '' &&
				/^\uFEFF?\s*<(?:!doctype|!--|html|head|body)/i.test(text));
		if (!isHtml) {
			if (text.slice(0, 8192).includes('\0')) {
				throw new Error(
					`the response is binary data (${type || 'unknown type'}), not text`,
				);
			}
			return text;
		}
	}

	const {convertToMarkdown} = await import('@nanocollective/get-md');
	// Guarded to protect `globalThis.process` from happy-dom overwrites.
	const result = await withPreservedProcess(() =>
		isPdf
			? convertToMarkdown(page.body, {baseUrl: url})
			: convertToMarkdown(decodeText(page), {inputType: 'html', baseUrl: url}),
	);
	return result.markdown;
};

const fetchPageResponse = async (
	url: string,
	abortSignal?: AbortSignal,
): Promise<PageResponse | {redirectTo: string}> => {
	for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt++) {
		let response: Response;
		try {
			response = await fetchPublic(url, {
				headers: {
					'User-Agent':
						'Mozilla/5.0 (compatible; get-md/1.0; +https://github.com/nano-collective/get-md)',
					Accept:
						'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
					'Accept-Language': 'en-US,en;q=0.5',
					'Accept-Encoding': 'gzip, deflate, br',
				},
				redirect: 'manual',
				signal: createUrlFetchSignal(abortSignal),
			});
		} catch (error) {
			if (
				abortSignal?.aborted ||
				error instanceof BlockedAddressError ||
				attempt === MAX_FETCH_ATTEMPTS - 1
			) {
				throw error;
			}
			await waitBeforeFetchRetry(
				getFetchRetryDelay(attempt, null),
				abortSignal,
			);
			continue;
		}

		// Some servers answer the HEAD probe with 200 and redirect only the GET.
		const location = response.headers.get('location');
		if (REDIRECT_STATUS_CODES.has(response.status) && location) {
			await response.body?.cancel();
			return {redirectTo: new URL(location, url).toString()};
		}

		if (!response.ok) {
			try {
				await response.body?.cancel();
			} catch {
				// Preserve the HTTP status as the useful fetch error.
			}
			const retryable =
				response.status === 429 ||
				(response.status >= 500 && response.status < 600);
			if (!retryable || attempt === MAX_FETCH_ATTEMPTS - 1) {
				throw new Error(
					`Failed to fetch URL: HTTP ${response.status}: ${response.statusText}`,
				);
			}
			await waitBeforeFetchRetry(
				getFetchRetryDelay(attempt, response.headers.get('retry-after')),
				abortSignal,
			);
			continue;
		}

		return {
			body: await readPageResponse(response),
			contentType: response.headers.get('content-type') ?? '',
		};
	}
	throw new Error('Failed to fetch URL');
};

/**
 * Converted pages kept briefly so paging through one does not download and
 * convert it again for every chunk. Short and small on purpose: a stale page
 * is worse than a refetch.
 *
 * The markdown is the only thing kept. Every call still walks the redirect
 * chain and validates each hop, so the cache can never be the reason an
 * address gets through that a fresh call would have refused.
 */
const URL_CACHE_TTL_MS = 90_000;
const URL_CACHE_MAX_ENTRIES = 5;
const urlMarkdownCache = new Map<
	string,
	{markdown: string; expiresAt: number}
>();

const getCachedMarkdown = (url: string): string | undefined => {
	const entry = urlMarkdownCache.get(url);
	if (!entry) return undefined;
	if (entry.expiresAt <= Date.now()) {
		urlMarkdownCache.delete(url);
		return undefined;
	}
	return entry.markdown;
};

const cacheMarkdown = (url: string, markdown: string): void => {
	// Re-inserting makes a refreshed page the newest entry: a Map iterates in
	// insertion order, so the first key is the one to evict.
	urlMarkdownCache.delete(url);
	urlMarkdownCache.set(url, {
		markdown,
		expiresAt: Date.now() + URL_CACHE_TTL_MS,
	});
	while (urlMarkdownCache.size > URL_CACHE_MAX_ENTRIES) {
		const oldest = urlMarkdownCache.keys().next().value;
		if (oldest === undefined) break;
		urlMarkdownCache.delete(oldest);
	}
};

/**
 * A model's number, forced into `[min, max]`. Anything that is not a finite
 * number falls back rather than failing the call: these arguments only choose
 * a window, and a usable window beats an error the model cannot act on.
 */
const clampInteger = (
	value: unknown,
	min: number,
	max: number,
	fallback: number,
): number => {
	const number =
		typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	if (typeof number !== 'number' || !Number.isFinite(number)) return fallback;
	return Math.min(Math.max(Math.floor(number), min), max);
};

const isHighSurrogate = (code: number): boolean =>
	code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean =>
	code >= 0xdc00 && code <= 0xdfff;

/**
 * The part of `content` the caller asked for, with a note saying how to get
 * the next part when there is one.
 *
 * Offsets count UTF-16 units, but neither edge may land inside a surrogate
 * pair: a lone half renders as a replacement character, so the model would be
 * handed text that is not in the page. The next `start_index` is the exact end
 * of this window, so consecutive windows neither overlap nor leave a gap.
 */
const windowContent = (content: string, args: FetchArgs): string => {
	const total = content.length;
	// Zero means the same as leaving it out, not "one character at a time".
	const requestedLength = clampInteger(
		args.max_length,
		0,
		MAX_URL_CONTENT_BYTES,
		MAX_URL_CONTENT_BYTES,
	);
	const maxLength =
		requestedLength > 0 ? requestedLength : MAX_URL_CONTENT_BYTES;
	let start = clampInteger(args.start_index, 0, Number.MAX_SAFE_INTEGER, 0);

	if (start >= total) {
		return `[start_index ${start} is past the end of the content, which is ${total} characters long. Use a smaller start_index.]`;
	}

	if (start > 0 && isLowSurrogate(content.charCodeAt(start))) {
		start -= 1;
	}

	let end = Math.min(start + maxLength, total);
	if (end < total && isHighSurrogate(content.charCodeAt(end - 1))) {
		end -= 1;
	}
	if (end <= start) {
		// A window of one unit over a pair: return the whole pair.
		end = Math.min(start + 2, total);
	}

	const text = content.slice(start, end);
	if (end >= total) return text;

	return `${text}\n\n[Content truncated - showing characters ${start}-${end} of ${total}. Call fetch_url again with start_index=${end} to continue.]`;
};

const executeFetchUrl = async (
	args: FetchArgs,
	abortSignal?: AbortSignal,
): Promise<string> => {
	try {
		// Send the probes below, and get-md's own download, through
		// HTTP(S)_PROXY / NO_PROXY when set.
		await installProxyGlobalDispatcher();

		// Walked and validated on every call, cache hit or not: a name that has
		// since started resolving somewhere internal, or a redirect that now
		// points there, must be refused on the tenth call as on the first.
		let safeUrl = await resolveSafeRedirects(args.url, abortSignal);

		// Keyed by where the redirects landed, so a chain that now ends
		// elsewhere converts that page instead of the one it used to reach.
		const cached = getCachedMarkdown(safeUrl);
		if (cached !== undefined) {
			return windowContent(cached, args);
		}

		// get-md's URL fetcher does not accept AbortSignal; fetch the bounded
		// response here so cancelling the turn also closes its network request.
		// The redirect chain was validated hop by hop above. Keep redirects off
		// for the conversion fetch as well, so a changed response cannot escape
		// validation between the probe and conversion requests.
		let page = await fetchPageResponse(safeUrl, abortSignal);
		for (let redirects = 0; 'redirectTo' in page; redirects++) {
			if (redirects >= MAX_REDIRECTS) {
				throw new Error(`Too many redirects while fetching ${args.url}`);
			}
			safeUrl = await resolveSafeRedirects(page.redirectTo, abortSignal);
			page = await fetchPageResponse(safeUrl, abortSignal);
		}
		const content = await pageToText(page, safeUrl);

		if (!content || content.length === 0) {
			throw new Error('No content returned from URL');
		}

		cacheMarkdown(safeUrl, content);

		return windowContent(content, args);
	} catch (error: unknown) {
		if (abortSignal?.aborted) throw error;
		const message = formatError(error);
		throw new Error(
			message.startsWith('Failed to fetch URL:')
				? message
				: `Failed to fetch URL: ${message}`,
		);
	}
};

const fetchUrlCoreTool = tool({
	description:
		'Fetch a URL and return its content. HTML and PDF pages are converted to cleaned markdown; other text (source code, JSON, plain text) is returned as is. Use for reading documentation pages, blog posts, or any web content. Long pages are returned in parts: when the result ends with a "[Content truncated ...]" note, call fetch_url again with the start_index it gives to read the next part.',
	inputSchema: jsonSchema<FetchArgs>({
		type: 'object',
		properties: {
			url: {
				type: 'string',
				description: 'The URL to fetch content from.',
			},
			start_index: {
				type: 'number',
				description:
					'Optional: Character offset into the returned content to start from (default 0). Use the start_index from a previous truncation note to continue reading a long page.',
			},
			max_length: {
				type: 'number',
				description:
					'Optional: Maximum number of characters to return (default and maximum 100000).',
			},
		},
		required: ['url'],
	}),
	execute: async (args, options) => {
		return await executeFetchUrl(args, options?.abortSignal);
	},
});

/**
 * Group digits the same way everywhere. A bare `toLocaleString()` follows the
 * machine's locale, so the same page reads "100,000" on one and "1,00,000" on
 * an en-IN one.
 */
const formatCount = (value: number): string => value.toLocaleString('en-US');

function FetchUrlFormatterComponent({
	url,
	result,
}: {
	url: string;
	result?: string;
}): React.ReactElement {
	const {colors} = useTheme();

	// Calculate content stats from result
	let estimatedTokens = 0;
	let shown: {start: number; end: number; total: number} | undefined;

	if (result) {
		estimatedTokens = estimateTokens(result);
		const note = result.match(
			/\[Content truncated - showing characters (\d+)-(\d+) of (\d+)\./,
		);
		if (note) {
			shown = {
				start: Number(note[1]),
				end: Number(note[2]),
				total: Number(note[3]),
			};
		}
	}

	const terminalWidth = process.stdout.columns || DEFAULT_TERMINAL_COLUMNS;
	const urlLabelWidth = 6; // "URL: " + 1 margin
	const availableWidth = Math.max(terminalWidth - urlLabelWidth, 20);

	const truncatedUrl =
		url.length <= availableWidth
			? url
			: url.slice(0, Math.floor(availableWidth / 2) - 1) +
				'…' +
				url.slice(-(Math.ceil(availableWidth / 2) - 1));

	return (
		<Box flexDirection="column" marginBottom={1}>
			<Text color={colors.tool}>⚒ fetch_url</Text>
			<Box>
				<Text color={colors.secondary}>URL: </Text>
				<Box marginLeft={1}>
					<Text color={colors.text}>{truncatedUrl}</Text>
				</Box>
			</Box>
			{result && (
				<>
					<Box>
						<Text color={colors.secondary}>Tokens: </Text>
						<Text color={colors.text}>~{estimatedTokens} tokens</Text>
					</Box>
					{shown && (
						<Box>
							<Text color={colors.warning}>
								⚠ Showing characters {formatCount(shown.start)}-
								{formatCount(shown.end)} of {formatCount(shown.total)}
							</Text>
						</Box>
					)}
				</>
			)}
		</Box>
	);
}

const fetchUrlFormatter = (
	args: FetchArgs,
	result?: string,
): React.ReactElement => {
	return (
		<FetchUrlFormatterComponent url={args.url || 'unknown'} result={result} />
	);
};

const fetchUrlValidator = async (
	args: FetchArgs,
): Promise<{valid: true} | {valid: false; error: string}> => {
	try {
		await assertResolvedPublicHttpUrl(args.url);
		return {valid: true};
	} catch (error: unknown) {
		return {valid: false, error: formatError(error)};
	}
};

export const fetchUrlTool: NanocoderToolExport = {
	name: 'fetch_url' as const,
	tool: fetchUrlCoreTool,
	formatter: fetchUrlFormatter,
	validator: fetchUrlValidator,
	readOnly: true,
	// A page is text this machine did not produce: framed for the model, and an
	// address the frame can name.
	externalSource: {kind: 'web', urlArg: 'url'},
};
