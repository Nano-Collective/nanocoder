import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'ava';
import {getGlobalDispatcher, MockAgent, setGlobalDispatcher} from 'undici';
import {getCachePath} from '@/config/platform-dirs';
import {
	getModelAcceptsImages,
	getModelContextLimit,
	getModelPricing,
} from './models-dev-client.js';
import type {CachedModelsData} from './models-types.js';

console.log('\nmodels-dev-client-stale-fallback.spec.ts');

test.serial(
	'falls back to an expired models.dev cache when the API is unreachable',
	async t => {
		const cachePath = join(getCachePath(), 'models.json');
		const raw = await readFile(cachePath, 'utf-8');
		const seeded = JSON.parse(raw) as CachedModelsData;

		// Expire the seeded cache so getModelsData attempts a network refresh.
		await writeFile(
			cachePath,
			JSON.stringify({
				...seeded,
				fetchedAt: Date.now() - 48 * 60 * 60 * 1000,
				expiresAt: Date.now() - 1000,
			}),
			'utf-8',
		);

		const originalDispatcher = getGlobalDispatcher();
		const mockAgent = new MockAgent();
		mockAgent.disableNetConnect();
		setGlobalDispatcher(mockAgent);

		try {
			const pricing = await getModelPricing('gpt-4o');
			t.truthy(pricing);
			t.is(pricing?.input, 2.5);
			t.is(pricing?.output, 10);
			t.is(pricing?.cache_read, 1.25);
			t.is(await getModelContextLimit('gpt-4o'), 128_000);
			t.true(await getModelAcceptsImages('gpt-4o'));
		} finally {
			setGlobalDispatcher(originalDispatcher);
			await mockAgent.close();
		}
	},
);
