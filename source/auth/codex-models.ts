const CLIENT_VERSION = '1.0.0';
const FETCH_TIMEOUT_MS = 5000;

export function parseCodexModels(data: unknown): string[] {
	if (!data || typeof data !== 'object') return [];
	const models = (data as {models?: unknown}).models;
	if (!Array.isArray(models)) return [];

	return models
		.filter(
			(m): m is {slug: string; priority?: number} =>
				!!m &&
				typeof m === 'object' &&
				typeof (m as {slug?: unknown}).slug === 'string' &&
				(m as {visibility?: unknown}).visibility === 'list',
		)
		.map((m, index) => ({
			slug: m.slug,
			priority: typeof m.priority === 'number' ? m.priority : 1000 + index,
		}))
		.sort((a, b) => a.priority - b.priority)
		.map(m => m.slug);
}

export function mergeCodexModels(
	configured: string[],
	discovered: string[],
): string[] {
	return [...new Set([...configured, ...discovered])];
}

export async function fetchCodexModels({
	baseURL,
	accessToken,
	accountId,
	fetchFn = fetch,
}: {
	baseURL: string;
	accessToken: string;
	accountId: string;
	fetchFn?: typeof fetch;
}): Promise<string[]> {
	try {
		const url = `${baseURL.replace(/\/+$/, '')}/models?client_version=${CLIENT_VERSION}`;
		const res = await fetchFn(url, {
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'ChatGPT-Account-Id': accountId,
				originator: 'codex_cli_rs',
			},
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!res.ok) return [];
		return parseCodexModels(await res.json());
	} catch {
		return [];
	}
}
