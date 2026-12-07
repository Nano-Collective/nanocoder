import test from 'ava';
import {
	type CodexTokens,
	getValidCodexToken,
	pollForCodexAuthorization,
	refreshCodexAccessToken,
	requestCodexDeviceCode,
	runCodexLoginFlow,
} from './chatgpt-codex';

// ── requestCodexDeviceCode ──────────────────────────────────────────

test('requestCodexDeviceCode returns device code state on success', async t => {
	const mockFetch = async () =>
		({
			ok: true,
			json: async () => ({
				device_auth_id: 'auth-123',
				user_code: 'ABCD-1234',
				interval: '5',
			}),
		}) as Response;

	const result = await requestCodexDeviceCode(mockFetch as typeof fetch);
	t.is(result.userCode, 'ABCD-1234');
	t.is(result.deviceAuthId, 'auth-123');
	t.is(result.verificationUrl, 'https://auth.openai.com/codex/device');
});

test('requestCodexDeviceCode throws on HTTP error', async t => {
	const mockFetch = async () =>
		({
			ok: false,
			status: 500,
			statusText: 'Internal Server Error',
			text: async () => 'server error',
		}) as Response;

	await t.throwsAsync(
		() => requestCodexDeviceCode(mockFetch as typeof fetch),
		{message: /Device code request failed/},
	);
});

// ── pollForCodexAuthorization ───────────────────────────────────────

test('pollForCodexAuthorization saves tokens on success', async t => {
	let callCount = 0;
	let savedTokens: CodexTokens | null = null;

	const mockFetch = async (url: string) => {
		callCount++;
		const urlStr = typeof url === 'string' ? url : String(url);

		// First call to poll endpoint: return authorization code
		if (urlStr.includes('deviceauth/token')) {
			return {
				ok: true,
				json: async () => ({
					authorization_code: 'code-abc',
					code_verifier: 'verifier-xyz',
				}),
			} as Response;
		}

		// Token exchange endpoint
		if (urlStr.includes('oauth/token')) {
			return {
				ok: true,
				json: async () => ({
					access_token: 'access-tok',
					refresh_token: 'refresh-tok',
					expires_in: 3600,
					id_token:
						'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJjaGF0Z3B0X2FjY291bnRfaWQiOiJhY2MtMTIzIn0.sig',
				}),
			} as Response;
		}

		return {ok: false, status: 404, text: async () => ''} as Response;
	};

	await pollForCodexAuthorization(
		'auth-123',
		'ABCD-1234',
		tokens => {
			savedTokens = tokens;
		},
		mockFetch as typeof fetch,
	);

	t.truthy(savedTokens);
	t.is(savedTokens!.accessToken, 'access-tok');
	t.is(savedTokens!.refreshToken, 'refresh-tok');
	t.truthy(savedTokens!.expiresAt);
	t.truthy(callCount >= 2); // poll + exchange
});

test('pollForCodexAuthorization stops when the token exchange fails', async t => {
	let tokenRequests = 0;
	let saved = false;

	const mockFetch = async (url: string) => {
		const urlStr = typeof url === 'string' ? url : String(url);
		if (urlStr.includes('deviceauth/token')) {
			return {
				ok: true,
				json: async () => ({
					authorization_code: 'code-abc',
					code_verifier: 'verifier-xyz',
				}),
			} as Response;
		}
		tokenRequests++;
		return {
			ok: false,
			status: 400,
			statusText: 'Bad Request',
			text: async () => '{"error":"invalid_grant"}',
		} as Response;
	};

	const error = await t.throwsAsync(
		pollForCodexAuthorization(
			'auth-123',
			'ABCD-1234',
			() => {
				saved = true;
			},
			mockFetch as typeof fetch,
		),
	);

	t.regex(error!.message, /Token exchange failed: 400/);
	t.is(tokenRequests, 1, 'the one-time code must not be exchanged again');
	t.false(saved);
});

test('pollForCodexAuthorization stops when saving the tokens fails', async t => {
	const mockFetch = async (url: string) => {
		const urlStr = typeof url === 'string' ? url : String(url);
		if (urlStr.includes('deviceauth/token')) {
			return {
				ok: true,
				json: async () => ({
					authorization_code: 'code-abc',
					code_verifier: 'verifier-xyz',
				}),
			} as Response;
		}
		return {
			ok: true,
			json: async () => ({access_token: 'access-tok'}),
		} as Response;
	};

	const error = await t.throwsAsync(
		pollForCodexAuthorization(
			'auth-123',
			'ABCD-1234',
			() => {
				throw new Error('disk full');
			},
			mockFetch as typeof fetch,
		),
	);

	t.is(error!.message, 'disk full');
});

// ── refreshCodexAccessToken ─────────────────────────────────────────

test('refreshCodexAccessToken returns new tokens on success', async t => {
	const mockFetch = async () =>
		({
			ok: true,
			json: async () => ({
				access_token: 'new-access',
				refresh_token: 'new-refresh',
				expires_in: 7200,
			}),
		}) as Response;

	const result = await refreshCodexAccessToken(
		'old-refresh',
		mockFetch as typeof fetch,
	);
	t.truthy(result);
	t.is(result!.accessToken, 'new-access');
	t.is(result!.refreshToken, 'new-refresh');
	t.truthy(result!.expiresAt);
});

test('refreshCodexAccessToken returns null on HTTP error', async t => {
	const mockFetch = async () =>
		({ok: false, status: 401}) as Response;

	const result = await refreshCodexAccessToken(
		'old-refresh',
		mockFetch as typeof fetch,
	);
	t.is(result, null);
});

test('refreshCodexAccessToken returns null on network error', async t => {
	const mockFetch = async () => {
		throw new Error('Network error');
	};

	const result = await refreshCodexAccessToken(
		'old-refresh',
		mockFetch as typeof fetch,
	);
	t.is(result, null);
});

// ── getValidCodexToken ──────────────────────────────────────────────

test('getValidCodexToken returns token if no expiry tracked', async t => {
	const credential = {
		accessToken: 'valid-token',
		accountId: 'acc-1',
	};

	const result = await getValidCodexToken(credential, () => {});
	t.is(result.accessToken, 'valid-token');
	t.is(result.accountId, 'acc-1');
});

test('getValidCodexToken returns token if still valid', async t => {
	const credential = {
		accessToken: 'valid-token',
		expiresAt: Date.now() + 10 * 60 * 1000, // 10 min from now
		accountId: 'acc-1',
	};

	const result = await getValidCodexToken(credential, () => {});
	t.is(result.accessToken, 'valid-token');
});

test('getValidCodexToken throws if expired and no refresh token', async t => {
	const credential = {
		accessToken: 'expired-token',
		expiresAt: Date.now() - 1000, // expired
		accountId: 'acc-1',
	};

	await t.throwsAsync(
		() => getValidCodexToken(credential, () => {}),
		{message: /expired.*no refresh token/i},
	);
});

test('getValidCodexToken refreshes expired token', async t => {
	let updated = false;
	const credential = {
		accessToken: 'expired-token',
		refreshToken: 'refresh-tok',
		expiresAt: Date.now() - 1000, // expired
		accountId: 'acc-1',
	};

	const mockFetch = async () =>
		({
			ok: true,
			json: async () => ({
				access_token: 'refreshed-token',
				expires_in: 3600,
			}),
		}) as Response;

	const result = await getValidCodexToken(
		credential,
		() => {
			updated = true;
		},
		mockFetch as typeof fetch,
	);
	t.is(result.accessToken, 'refreshed-token');
	t.truthy(updated);
});

// ── runCodexLoginFlow ───────────────────────────────────────────────

test('runCodexLoginFlow calls onShowCode and saves credential', async t => {
	let shownCode = '';
	let shownUrl = '';
	let pollingStarted = false;

	const mockFetch = async (url: string) => {
		const urlStr = typeof url === 'string' ? url : String(url);

		if (urlStr.includes('deviceauth/usercode')) {
			return {
				ok: true,
				json: async () => ({
					device_auth_id: 'auth-flow',
					user_code: 'FLOW-CODE',
					interval: '1',
				}),
			} as Response;
		}

		if (urlStr.includes('deviceauth/token')) {
			return {
				ok: true,
				json: async () => ({
					authorization_code: 'code-flow',
					code_verifier: 'verifier-flow',
				}),
			} as Response;
		}

		if (urlStr.includes('oauth/token')) {
			return {
				ok: true,
				json: async () => ({
					access_token: 'flow-access',
					refresh_token: 'flow-refresh',
					expires_in: 3600,
				}),
			} as Response;
		}

		return {ok: false, status: 404, text: async () => ''} as Response;
	};

	// Mock the dynamic import of saveCodexCredential
	// runCodexLoginFlow calls import('@/config/codex-credentials') internally,
	// so we test via the onShowCode/onPollingStart callbacks
	await runCodexLoginFlow('TestProvider', {
		onShowCode(url, code) {
			shownUrl = url;
			shownCode = code;
		},
		onPollingStart() {
			pollingStarted = true;
		},
		fetchFn: mockFetch as typeof fetch,
	});

	t.is(shownUrl, 'https://auth.openai.com/codex/device');
	t.is(shownCode, 'FLOW-CODE');
	t.truthy(pollingStarted);
});

function mockTokenResponse(
	status: number,
	body: Record<string, unknown> | string,
): Response {
	const text = typeof body === 'string' ? body : JSON.stringify(body);
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
		text: async () => text,
	} as Response;
}

test('getValidCodexToken coalesces concurrent refreshes across shared and distinct credential objects', async t => {
	let refreshCalls = 0;
	let updateCalls = 0;
	const sharedRt = 'coalesce-refresh-tok';
	const credA = {
		accessToken: 'near-expiry-a',
		refreshToken: sharedRt,
		expiresAt: Date.now() + 60 * 1000, // 60s left (< 5 min buffer)
		accountId: 'acc-concurrent',
	};
	const credB = {
		accessToken: 'near-expiry-b',
		refreshToken: sharedRt,
		expiresAt: Date.now() + 30 * 1000,
		accountId: 'acc-concurrent',
	};

	const mockFetch = async () => {
		refreshCalls++;
		await new Promise(resolve => setTimeout(resolve, 40));
		return mockTokenResponse(200, {
			access_token: 'coalesced-access-token',
			refresh_token: 'rotated-refresh-tok',
			expires_in: 3600,
		});
	};
	const onUpdate = () => {
		updateCalls++;
	};

	const results = await Promise.all([
		getValidCodexToken(credA, onUpdate, mockFetch as typeof fetch),
		getValidCodexToken(credA, onUpdate, mockFetch as typeof fetch),
		getValidCodexToken(credB, onUpdate, mockFetch as typeof fetch),
	]);

	t.is(refreshCalls, 1);
	t.is(updateCalls, 1);
	for (const result of results) {
		t.is(result.accessToken, 'coalesced-access-token');
		t.is(result.accountId, 'acc-concurrent');
	}
	t.is(credA.refreshToken, 'rotated-refresh-tok');
	t.is(credB.refreshToken, 'rotated-refresh-tok');

	// Subsequent call reuses the refreshed in-memory credential without fetching.
	const followUp = await getValidCodexToken(
		credA,
		onUpdate,
		mockFetch as typeof fetch,
	);
	t.is(followUp.accessToken, 'coalesced-access-token');
	t.is(refreshCalls, 1);
});

test('getValidCodexToken clears in-flight refresh after failure so later calls retry', async t => {
	let refreshCalls = 0;
	const credential = {
		accessToken: 'stale-token',
		refreshToken: 'retry-after-failure-rt',
		expiresAt: Date.now() - 1000,
		accountId: 'acc-retry',
	};

	const mockFetch = async () => {
		refreshCalls++;
		await new Promise(resolve => setTimeout(resolve, 20));
		return refreshCalls === 1
			? mockTokenResponse(500, 'temporary server error')
			: mockTokenResponse(200, {
					access_token: 'recovered-access',
					expires_in: 3600,
				});
	};

	let rejected = 0;
	await Promise.all([
		getValidCodexToken(credential, () => {}, mockFetch as typeof fetch).catch(
			() => {
				rejected++;
			},
		),
		getValidCodexToken(credential, () => {}, mockFetch as typeof fetch).catch(
			() => {
				rejected++;
			},
		),
	]);

	t.is(refreshCalls, 1);
	t.is(rejected, 2);

	const recovered = await getValidCodexToken(
		credential,
		() => {},
		mockFetch as typeof fetch,
	);
	t.is(refreshCalls, 2);
	t.is(recovered.accessToken, 'recovered-access');
});

test('getValidCodexToken coalesces invalid_grant retry with an in-flight refresh for the rotated token', async t => {
	const sentTokens: string[] = [];
	const staleCred = {
		accessToken: 'expired-t0',
		refreshToken: 'coalesce-retry-t0',
		expiresAt: Date.now() - 1000,
		accountId: 'acc-1',
	};
	const rotatedCred = {
		accessToken: 'expired-t1',
		refreshToken: 'coalesce-retry-t1',
		expiresAt: Date.now() - 1000,
		accountId: 'acc-1',
	};

	const mockFetch = async (_url: unknown, init?: RequestInit) => {
		const rt =
			new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '';
		sentTokens.push(rt);
		if (rt === 'coalesce-retry-t0') {
			return mockTokenResponse(400, {error: 'invalid_grant'});
		}
		await new Promise(resolve => setTimeout(resolve, 40));
		return mockTokenResponse(200, {
			access_token: 'access-from-t1',
			refresh_token: 'coalesce-retry-t2',
			expires_in: 3600,
		});
	};

	const [resStale, resRotated] = await Promise.all([
		getValidCodexToken(staleCred, () => {}, mockFetch as typeof fetch, {
			reloadCredential: () => ({...rotatedCred}),
		}),
		getValidCodexToken(rotatedCred, () => {}, mockFetch as typeof fetch),
	]);

	t.deepEqual(sentTokens, ['coalesce-retry-t0', 'coalesce-retry-t1']);
	t.is(resStale.accessToken, 'access-from-t1');
	t.is(resRotated.accessToken, 'access-from-t1');
	t.is(staleCred.refreshToken, 'coalesce-retry-t2');
});

test('getValidCodexToken handles invalid_grant disk reload and rejects non-invalid_grant reloads', async t => {
	const cases = [
		{
			name: '400 invalid_grant reuses fresh disk credential without retrying',
			status: 400,
			body: {error: 'invalid_grant'},
			reloaded: {
				accessToken: 'fresh-disk-access',
				refreshToken: 'fresh-disk-rt',
				expiresAt: Date.now() + 3600 * 1000,
				accountId: 'acc-1',
			},
			expectedAccess: 'fresh-disk-access',
			expectedFetches: 1,
			expectedUpdates: 0,
			expectedReloads: 1,
		},
		{
			name: '401 refresh_token_reused retries once with rotated disk refresh token',
			status: 401,
			body: {error: {code: 'refresh_token_reused'}},
			reloaded: {
				accessToken: 'still-expired',
				refreshToken: 'rotated-disk-rt',
				expiresAt: Date.now() - 1000,
				accountId: 'acc-1',
			},
			expectedAccess: 'retried-access',
			expectedFetches: 2,
			expectedUpdates: 1,
			expectedReloads: 1,
		},
		{
			name: '400 invalid_grant throws when disk credential is unchanged',
			status: 400,
			body: {error: 'invalid_grant'},
			reloaded: {
				accessToken: 'expired',
				refreshToken: 'case-rt-2',
				expiresAt: Date.now() - 1000,
				accountId: 'acc-1',
			},
			expectedAccess: null,
			expectedFetches: 1,
			expectedUpdates: 0,
			expectedReloads: 3,
		},
		{
			name: '400 invalid_request does not trigger disk reload',
			status: 400,
			body: {error: 'invalid_request'},
			reloaded: null,
			expectedAccess: null,
			expectedFetches: 1,
			expectedUpdates: 0,
			expectedReloads: 0,
		},
		{
			name: '500 with invalid_grant body does not trigger disk reload',
			status: 500,
			body: {error: 'invalid_grant'},
			reloaded: null,
			expectedAccess: null,
			expectedFetches: 1,
			expectedUpdates: 0,
			expectedReloads: 0,
		},
	];

	for (const [i, c] of cases.entries()) {
		let fetches = 0;
		let updates = 0;
		let reloads = 0;
		const cred = {
			accessToken: 'expired',
			refreshToken: `case-rt-${i}`,
			expiresAt: Date.now() - 1000,
			accountId: 'acc-1',
		};
		const mockFetch = async (_url: unknown, init?: RequestInit) => {
			fetches++;
			const rt = new URLSearchParams(String(init?.body ?? '')).get(
				'refresh_token',
			);
			if (rt === 'rotated-disk-rt') {
				return mockTokenResponse(200, {
					access_token: 'retried-access',
					expires_in: 3600,
				});
			}
			return mockTokenResponse(c.status, c.body);
		};

		const run = () =>
			getValidCodexToken(
				cred,
				() => {
					updates++;
				},
				mockFetch as typeof fetch,
				{
					reloadCredential: () => {
						reloads++;
						return c.reloaded ? {...c.reloaded} : null;
					},
				},
			);

		if (c.expectedAccess) {
			const res = await run();
			t.is(res.accessToken, c.expectedAccess, c.name);
			t.is(cred.accessToken, c.expectedAccess, c.name);
		} else {
			await t.throwsAsync(run, {
				message: /Failed to refresh Codex access token/,
			});
		}
		t.is(fetches, c.expectedFetches, c.name);
		t.is(updates, c.expectedUpdates, c.name);
		t.is(reloads, c.expectedReloads, c.name);
	}
});

test('getValidCodexToken retries disk reload after invalid_grant when another process writes late', async t => {
	let reloads = 0;
	const cred = {
		accessToken: 'expired',
		refreshToken: 'delayed-write-rt-0',
		expiresAt: Date.now() - 1000,
		accountId: 'acc-1',
	};

	const res = await getValidCodexToken(
		cred,
		() => {},
		(async () =>
			mockTokenResponse(400, {error: 'invalid_grant'})) as typeof fetch,
		{
			reloadRetryDelayMs: 10,
			reloadCredential: () => {
				reloads++;
				return reloads < 3
					? {...cred}
					: {
							accessToken: 'late-disk-access',
							refreshToken: 'delayed-write-rt-1',
							expiresAt: Date.now() + 3600 * 1000,
							accountId: 'acc-1',
						};
			},
		},
	);

	t.is(res.accessToken, 'late-disk-access');
	t.is(cred.refreshToken, 'delayed-write-rt-1');
	t.is(reloads, 3);
});
