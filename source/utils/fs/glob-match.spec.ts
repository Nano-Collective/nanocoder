import test from 'ava';
import {globMatches} from './glob-match';

test('matches every branch of a nested brace group', t => {
	t.true(globMatches('a', '{a,{b,c}}'));
	t.true(globMatches('b', '{a,{b,c}}'));
	t.true(globMatches('c', '{a,{b,c}}'));
	t.false(globMatches('d', '{a,{b,c}}'));
});

test('nested braces compose with path segments and globstar', t => {
	t.true(globMatches('src/a/d/file.ts', 'src/{a,b}/{c,{d,e}}/**'));
	t.true(globMatches('src/b/c/file.ts', 'src/{a,b}/{c,{d,e}}/**'));
	t.false(globMatches('src/z/c/file.ts', 'src/{a,b}/{c,{d,e}}/**'));
});

test('deeply nested braces within the budget do not throw', t => {
	// Twelve real combinations. Expanding the innermost brace first re-emitted
	// each outer alternative once per inner alternative, inflating this well
	// past MAX_BRACE_EXPANSIONS and throwing before the outermost-first fix.
	const pattern = '{a,b,c,{d,e,f,{g,h,i,{j,k,l}}}}';
	t.notThrows(() => globMatches('l', pattern));
	t.true(globMatches('l', pattern));
	t.true(globMatches('a', pattern));
	t.false(globMatches('z', pattern));
});

test('the brace-expansion budget is still enforced', t => {
	const tooMany = `{${Array.from({length: 70}, (_, index) => `x${index}`).join(',')}}`;
	t.throws(() => globMatches('x0', tooMany), {
		message: /too many brace-expansion combinations/,
	});
});
