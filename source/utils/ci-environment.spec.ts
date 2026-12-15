import test from 'ava';
import {isCiEnvironment} from './ci-environment';

console.log('\nci-environment.spec.ts');

for (const value of ['true', 'TRUE', '1', 'woodpecker']) {
	test(`CI=${value} counts as CI`, t => {
		t.true(isCiEnvironment({CI: value}));
	});
}

for (const value of [undefined, '', '0', 'false', 'False']) {
	test(`CI=${String(value)} does not count as CI`, t => {
		t.false(isCiEnvironment({CI: value}));
	});
}

test('a runner variable counts as CI without CI set', t => {
	t.true(isCiEnvironment({GITHUB_ACTIONS: 'true'}));
	t.true(isCiEnvironment({JENKINS_URL: 'http://ci.test'}));
});
