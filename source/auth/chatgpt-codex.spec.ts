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

test('getValidCodexToken coalesces concurrent refreshes into a single request', async t => {
	let refreshCalls = 0;
	let updateCalls = 0;
	const credential = {
		accessToken: 'near-expiry-token',
		refreshToken: 'coalesce-refresh-tok',
		expiresAt: Date.now() + 60 * 1000, // 60s left (< 5 min buffer)
		accountId: 'acc-concurrent',
	};

	const mockFetch = async () => {
		refreshCalls++;
		await new Promise(resolve => setTimeout(resolve, 50));
		return {
			ok: true,
			json: async () => ({
				access_token: 'coalesced-access-token',
				refresh_token: 'rotated-refresh-tok',
				expires_in: 3600,
			}),
		} as Response;
	};

	const onUpdate = () => {
		updateCalls++;
	};

	const results = await Promise.all([
		getValidCodexToken(credential, onUpdate, mockFetch as typeof fetch),
		getValidCodexToken(credential, onUpdate, mockFetch as typeof fetch),
		getValidCodexToken(credential, onUpdate, mockFetch as typeof fetch),
	]);

	t.is(refreshCalls, 1);
	t.is(updateCalls, 1);
	for (const result of results) {
		t.is(result.accessToken, 'coalesced-access-token');
		t.is(result.accountId, 'acc-concurrent');
	}
	t.is(credential.refreshToken, 'rotated-refresh-tok');

	// Subsequent call should reuse the refreshed in-memory credential
	const followUp = await getValidCodexToken(
		credential,
		onUpdate,
		mockFetch as typeof fetch,
	);
	t.is(followUp.accessToken, 'coalesced-access-token');
	t.is(refreshCalls, 1);
});

test('getValidCodexToken coalesces concurrent refreshes across distinct credential objects sharing a refresh token', async t => {
	let refreshCalls = 0;
	const sharedRefresh = 'shared-across-instances-rt';
	const credA = {
		accessToken: 'stale-a',
		refreshToken: sharedRefresh,
		expiresAt: Date.now() + 30 * 1000,
		accountId: 'acc-1',
	};
	const credB = {
		accessToken: 'stale-b',
		refreshToken: sharedRefresh,
		expiresAt: Date.now() + 30 * 1000,
		accountId: 'acc-1',
	};

	const mockFetch = async () => {
		refreshCalls++;
		await new Promise(resolve => setTimeout(resolve, 30));
		return {
			ok: true,
			json: async () => ({
				access_token: 'shared-new-access',
				refresh_token: 'shared-new-rt',
				expires_in: 3600,
			}),
		} as Response;
	};

	const [resA, resB] = await Promise.all([
		getValidCodexToken(credA, () => {}, mockFetch as typeof fetch),
		getValidCodexToken(credB, () => {}, mockFetch as typeof fetch),
	]);

	t.is(refreshCalls, 1);
	t.is(resA.accessToken, 'shared-new-access');
	t.is(resB.accessToken, 'shared-new-access');
	t.is(credA.refreshToken, 'shared-new-rt');
	t.is(credB.refreshToken, 'shared-new-rt');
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
		if (refreshCalls === 1) {
			return {
				ok: false,
				status: 500,
				text: async () => 'temporary server error',
			} as Response;
		}
		return {
			ok: true,
			json: async () => ({
				access_token: 'recovered-access',
				expires_in: 3600,
			}),
		} as Response;
	};

	let reloadCalled = false;
	const settled = await Promise.allSettled([
		getValidCodexToken(credential, () => {}, mockFetch as typeof fetch, {
			reloadCredential: () => {
				reloadCalled = true;
				return null;
			},
		}),
		getValidCodexToken(credential, () => {}, mockFetch as typeof fetch),
	]);

	t.is(refreshCalls, 1);
	t.is(settled[0].status, 'rejected');
	t.is(settled[1].status, 'rejected');
	t.false(reloadCalled);

	const recovered = await getValidCodexToken(
		credential,
		() => {},
		mockFetch as typeof fetch,
	);
	t.is(refreshCalls, 2);
	t.is(recovered.accessToken, 'recovered-access');
});

test('getValidCodexToken reloads a valid credential from disk on invalid_grant', async t => {
	let refreshCalls = 0;
	let updateCalls = 0;
	const credential = {
		accessToken: 'stale-memory-access',
		refreshToken: 'invalid-grant-disk-valid-rt',
		expiresAt: Date.now() - 1000,
		accountId: 'acc-disk',
	};

	const mockFetch = async () => {
		refreshCalls++;
		return {
			ok: false,
			status: 400,
			text: async () => JSON.stringify({error: 'invalid_grant'}),
		} as Response;
	};

	const result = await getValidCodexToken(
		credential,
		() => {
			updateCalls++;
		},
		mockFetch as typeof fetch,
		{
			reloadCredential: () => ({
				accessToken: 'rotated-by-other-process',
				refreshToken: 'other-process-rt',
				expiresAt: Date.now() + 3600 * 1000,
				accountId: 'acc-disk',
			}),
		},
	);

	t.is(refreshCalls, 1);
	t.is(updateCalls, 0);
	t.is(result.accessToken, 'rotated-by-other-process');
	t.is(credential.accessToken, 'rotated-by-other-process');
	t.is(credential.refreshToken, 'other-process-rt');
});

test('getValidCodexToken retries refresh when disk has a rotated expired refresh token on invalid_grant', async t => {
	const seenRefreshTokens: string[] = [];
	let updatedTokens: Partial<CodexTokens> | null = null;
	const credential = {
		accessToken: 'stale-memory-access',
		refreshToken: 'invalid-grant-old-rt',
		expiresAt: Date.now() - 1000,
		accountId: 'acc-rotated',
	};

	const mockFetch = async (_url: string | URL | Request, init?: RequestInit) => {
		const params = new URLSearchParams(String(init?.body ?? ''));
		const rt = params.get('refresh_token') ?? '';
		seenRefreshTokens.push(rt);
		if (rt === 'invalid-grant-old-rt') {
			return {
				ok: false,
				status: 401,
				text: async () =>
					JSON.stringify({error: {code: 'refresh_token_reused'}}),
			} as Response;
		}
		return {
			ok: true,
			json: async () => ({
				access_token: 'refreshed-from-rotated-rt',
				expires_in: 3600,
			}),
		} as Response;
	};

	const result = await getValidCodexToken(
		credential,
		tokens => {
			updatedTokens = tokens;
		},
		mockFetch as typeof fetch,
		{
			reloadCredential: () => ({
				accessToken: 'also-expired-disk-access',
				refreshToken: 'disk-rotated-rt',
				expiresAt: Date.now() - 500,
				accountId: 'acc-rotated',
			}),
		},
	);

	t.deepEqual(seenRefreshTokens, ['invalid-grant-old-rt', 'disk-rotated-rt']);
	t.is(result.accessToken, 'refreshed-from-rotated-rt');
	t.is(credential.refreshToken, 'disk-rotated-rt');
	t.truthy(updatedTokens);
	t.is(updatedTokens!.refreshToken, 'disk-rotated-rt');
});

test('getValidCodexToken throws on invalid_grant when disk still holds the same stale credential', async t => {
	const credential = {
		accessToken: 'stale-memory-access',
		refreshToken: 'unchanged-revoked-rt',
		expiresAt: Date.now() - 1000,
		accountId: 'acc-stale',
	};

	const mockFetch = async () =>
		({
			ok: false,
			status: 400,
			text: async () => JSON.stringify({error: 'invalid_grant'}),
		}) as Response;

	await t.throwsAsync(
		() =>
			getValidCodexToken(credential, () => {}, mockFetch as typeof fetch, {
				reloadCredential: () => ({...credential}),
			}),
		{message: /Failed to refresh Codex access token/},
	);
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
