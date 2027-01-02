import {rmSync} from 'node:fs';
import {join} from 'node:path';
import test from 'ava';
import {
	type Dispatcher,
	getGlobalDispatcher,
	MockAgent,
	setGlobalDispatcher,
} from 'undici';
import {getCachePath} from '@/config/platform-dirs';
import {
	getModelAcceptsImages,
	getModelPricing,
	resolveModelContextLimit,
} from './models-dev-client.js';

console.log(`\nmodels-dev-client-download.spec.ts`);

// Its own spec file for the same reason as models-dev-client-offline.spec.ts.

const model = (cost: object, context = 1000) => ({
	id: 'm-1',
	name: 'M 1',
	canonical_model_id: 'maker/m-1',
	limit: {context, output: 10},
	modalities: {input: ['text'], output: ['text']},
	cost,
});
const provider = (cost: object, context?: number, extra = {}) => ({
	name: 'x',
	models: {'m-1': model(cost, context)},
	...extra,
});

const CATALOGUE = {
	plan: provider({input: 0, output: 0}, 9_000_000),
	reseller: provider({input: 9, output: 90}, 5_000_000, {
		name: 'The Reseller',
		api: 'https://api.reseller.example/v1',
	}),
	maker: provider({input: 1, output: 2}),
	openai: provider({input: 3, output: 4}),
};

let previousDispatcher: Dispatcher;
let mockAgent: MockAgent;

test.before(() => {
	rmSync(join(getCachePath(), 'models.json'), {force: true});
	previousDispatcher = getGlobalDispatcher();
	mockAgent = new MockAgent();
	mockAgent.disableNetConnect();
	setGlobalDispatcher(mockAgent);
	mockAgent
		.get('https://models.dev')
		.intercept({path: '/api.json'})
		.reply(200, CATALOGUE)
		.delay(1500);
});

test.after.always(async () => {
	setGlobalDispatcher(previousDispatcher);
	await mockAgent.close();
});

test.serial('a turn goes without the catalogue while it downloads', async t => {
	const started = Date.now();
	t.is(await getModelPricing('m-1', undefined, {wait: false}), null);
	t.is(await getModelAcceptsImages('m-1', {wait: false}), null);
	t.deepEqual(await resolveModelContextLimit('m-1', {wait: false}), {
		limit: null,
		source: 'unknown',
	});
	t.true(Date.now() - started < 1000);

	// Not remembered as unpriced: the download fills it in.
	t.is((await getModelPricing('m-1'))?.input, 1);
	t.is((await getModelPricing('m-1', undefined, {wait: false}))?.input, 1);
});

test.serial('a price comes from the configured provider, then the maker', async t => {
	const price = async (name: string, baseURL: string) =>
		(await getModelPricing('M-1', undefined, {provider: {name, baseURL}}))
			?.input;
	t.is(await price('mine', 'https://api.reseller.example/v1/'), 9);
	t.is(await price('mine', 'https://api.openai.com/v1'), 3);
	t.is(await price('the reseller', 'https://proxy.example/v1'), 9);
	// Not the $0 plan, nor the reseller with the largest context window.
	t.is(await price('mine', 'https://unknown.example/v1'), 1);
});
