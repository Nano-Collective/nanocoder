import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'ava';
import {type Dispatcher, getGlobalDispatcher, MockAgent, setGlobalDispatcher} from 'undici';
import {getCachePath} from '@/config/platform-dirs';
import type {CachedModelsData} from './models-types.js';
import {getModelPricing} from './models-dev-client.js';

console.log(`\nmodels-dev-client-offline.spec.ts`);

// Its own spec file: AVA runs each file in a fresh worker, so the client's
// module-level memo has not cached anything yet when this test runs.

let previousDispatcher: Dispatcher;
let mockAgent: MockAgent;

test.before(() => {
	// Expire the fixture cache seeded by source/test-utils/isolated-models-cache.ts.
	const cacheFile = join(getCachePath(), 'models.json');
	const cached = JSON.parse(readFileSync(cacheFile, 'utf-8')) as CachedModelsData;
	cached.expiresAt = Date.now() - 1000;
	writeFileSync(cacheFile, JSON.stringify(cached), 'utf-8');

	// models.dev is unreachable: every request fails.
	previousDispatcher = getGlobalDispatcher();
	mockAgent = new MockAgent();
	mockAgent.disableNetConnect();
	setGlobalDispatcher(mockAgent);
});

test.after.always(async () => {
	setGlobalDispatcher(previousDispatcher);
	await mockAgent.close();
});

test('an expired cache is used when models.dev is unreachable (#2514)', async t => {
	const pricing = await getModelPricing('gpt-4o');

	t.is(pricing?.input, 2.5);
	t.is(pricing?.output, 10);
});
