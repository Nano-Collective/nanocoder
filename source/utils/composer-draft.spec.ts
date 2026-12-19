import test from 'ava';
import {
	prefillComposer,
	requestComposerEditor,
	subscribeComposerEditor,
	subscribeComposerPrefill,
} from './composer-draft';

console.log('\ncomposer-draft.spec.ts');

test('prefillComposer hands the text to every listener', t => {
	const received: string[] = [];
	const unsubscribes = [
		subscribeComposerPrefill(text => received.push(`a:${text}`)),
		subscribeComposerPrefill(text => received.push(`b:${text}`)),
	];

	prefillComposer('fix the parser');

	for (const unsubscribe of unsubscribes) unsubscribe();
	t.deepEqual(received, ['a:fix the parser', 'b:fix the parser']);
});

test('an unsubscribed listener is not called', t => {
	let calls = 0;
	const unsubscribe = subscribeComposerPrefill(() => {
		calls += 1;
	});

	unsubscribe();
	prefillComposer('hello');
	// Unsubscribing twice must not throw either: a component can unmount while
	// another listener is being notified.
	unsubscribe();

	t.is(calls, 0);
	subscribeComposerPrefill(() => {})();
});

test('text sent while no composer is mounted reaches the next one, once', t => {
	prefillComposer('first');
	prefillComposer('fix the parser');

	const received: string[] = [];
	const unsubscribe = subscribeComposerPrefill(text => received.push(text));
	t.deepEqual(received, ['fix the parser']);
	unsubscribe();

	subscribeComposerPrefill(text => received.push(`again:${text}`))();
	t.deepEqual(received, ['fix the parser']);
});

test('requestComposerEditor reaches the composer and says whether one listened', t => {
	t.false(requestComposerEditor('nobody listening'));

	const received: string[] = [];
	const unsubscribe = subscribeComposerEditor(text => received.push(text));
	t.true(requestComposerEditor('draft text'));
	unsubscribe();

	t.deepEqual(received, ['draft text']);
	t.false(requestComposerEditor('after unsubscribe'));
});
