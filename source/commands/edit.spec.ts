import test from 'ava';
import {subscribeComposerEditor} from '@/utils/composer-draft';
import {editCommand} from './edit';

console.log('\nedit.spec.ts');

const metadata = {} as Parameters<typeof editCommand.handler>[2];

test('/edit asks the composer to open the editor with its text', async t => {
	const received: string[] = [];
	const unsubscribe = subscribeComposerEditor(text => received.push(text));
	t.teardown(unsubscribe);

	t.is(await editCommand.handler(['fix', 'the', 'parser'], [], metadata), undefined);
	t.deepEqual(received, ['fix the parser']);
});

test('/edit reports an error when no composer is listening', async t => {
	const result = await editCommand.handler([], [], metadata);
	t.truthy(result);
});
