import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	addNestedGitignore,
	DEFAULT_IGNORE_DIRS,
	loadGitignore,
	prefixGitignoreLine,
} from './gitignore-loader';

test('loadGitignore returns ignore instance', t => {
	const ig = loadGitignore(process.cwd());
	t.truthy(ig);
	t.is(typeof ig.ignores, 'function');
});

test('loadGitignore ignores default directories', t => {
	const ig = loadGitignore(process.cwd());
	for (const dir of DEFAULT_IGNORE_DIRS) {
		t.true(ig.ignores(dir), `Should ignore ${dir}`);
		t.true(ig.ignores(`${dir}/file.ts`), `Should ignore ${dir}/file.ts`);
	}
});

test('DEFAULT_IGNORE_DIRS contains expected directories', t => {
	// JavaScript/TypeScript/Node.js
	t.true(DEFAULT_IGNORE_DIRS.includes('node_modules'));
	t.true(DEFAULT_IGNORE_DIRS.includes('.cache'));

	// Build outputs
	t.true(DEFAULT_IGNORE_DIRS.includes('dist'));
	t.true(DEFAULT_IGNORE_DIRS.includes('build'));
	t.true(DEFAULT_IGNORE_DIRS.includes('out'));

	// Framework-specific
	t.true(DEFAULT_IGNORE_DIRS.includes('.next'));
	t.true(DEFAULT_IGNORE_DIRS.includes('.nuxt'));

	// Python
	t.true(DEFAULT_IGNORE_DIRS.includes('__pycache__'));
	t.true(DEFAULT_IGNORE_DIRS.includes('.pytest_cache'));

	// Rust/Java
	t.true(DEFAULT_IGNORE_DIRS.includes('target'));

	// Test coverage
	t.true(DEFAULT_IGNORE_DIRS.includes('coverage'));

	// Version control
	t.true(DEFAULT_IGNORE_DIRS.includes('.git'));
	t.true(DEFAULT_IGNORE_DIRS.includes('.svn'));
	t.true(DEFAULT_IGNORE_DIRS.includes('.hg'));

	// Verify count
	t.is(DEFAULT_IGNORE_DIRS.length, 14);
});

test.serial('loadGitignore loads .gitignore patterns', async t => {
	const testDir = join(process.cwd(), 'test-gitignore-loader-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, '.gitignore'), '*.log\ntmp/\n');

		const ig = loadGitignore(testDir);

		t.true(ig.ignores('file.log'), 'Should ignore .log files');
		t.true(ig.ignores('tmp/file.txt'), 'Should ignore tmp/ directory');
		t.false(ig.ignores('file.ts'), 'Should not ignore .ts files');
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('loadGitignore works without .gitignore file', async t => {
	const testDir = join(process.cwd(), 'test-gitignore-no-file-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		// No .gitignore file

		const ig = loadGitignore(testDir);

		// Should still have default ignores
		t.true(ig.ignores('node_modules/file.js'));
		t.false(ig.ignores('src/file.ts'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('loadGitignore loads .nanocoderignore patterns', async t => {
	const testDir = join(process.cwd(), 'test-nanocoderignore-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, '.nanocoderignore'), '*.secret\ndata/\n');

		const ig = loadGitignore(testDir);

		t.true(ig.ignores('api.secret'), 'Should ignore .secret files');
		t.true(ig.ignores('data/dump.csv'), 'Should ignore data/ directory');
		t.false(ig.ignores('file.ts'), 'Should not ignore unrelated files');
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'loadGitignore merges .gitignore and .nanocoderignore patterns',
	async t => {
		const testDir = join(process.cwd(), 'test-both-ignores-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, '.gitignore'), '*.log\n');
			writeFileSync(join(testDir, '.nanocoderignore'), '.env\npackage-lock.json\n');

			const ig = loadGitignore(testDir);

			t.true(ig.ignores('file.log'), 'Should ignore .gitignore patterns');
			t.true(ig.ignores('.env'), 'Should ignore .nanocoderignore patterns');
			t.true(
				ig.ignores('package-lock.json'),
				'Should ignore committed files listed in .nanocoderignore',
			);
			t.false(ig.ignores('file.ts'), 'Should not ignore unrelated files');
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial('loadGitignore works without .nanocoderignore file', async t => {
	const testDir = join(process.cwd(), 'test-no-nanocoderignore-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		// No .nanocoderignore file

		const ig = loadGitignore(testDir);

		// Should still have default ignores and not throw
		t.true(ig.ignores('node_modules/file.js'));
		t.false(ig.ignores('src/file.ts'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'loadGitignore silently ignores unreadable .nanocoderignore (read error)',
	async t => {
		const testDir = join(process.cwd(), 'test-unreadable-nanocoderignore-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			// Make .nanocoderignore a directory so readFileSync throws EISDIR
			mkdirSync(join(testDir, '.nanocoderignore'));

			const ig = loadGitignore(testDir);

			// Should not throw, and default ignores should still apply
			t.true(ig.ignores('node_modules/file.js'));
			t.false(ig.ignores('src/file.ts'));
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'loadGitignore applies .nanocoderignore after .gitignore and the defaults',
	t => {
		const testDir = join(process.cwd(), 'test-nanocoderignore-negation-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, '.gitignore'), '*.log\n');
			// A `!` negation is the only way to opt back into a .gitignore rule or a
			// DEFAULT_IGNORE_DIRS entry, so it has to be applied last.
			writeFileSync(join(testDir, '.nanocoderignore'), '!dist\n!keep.log\n');

			const ig = loadGitignore(testDir);

			t.false(ig.ignores('dist/bundle.js'), 'Should un-ignore a default dir');
			t.false(ig.ignores('keep.log'), 'Should un-ignore a .gitignore pattern');
			t.true(ig.ignores('other.log'), 'Should still ignore unnegated patterns');
			t.true(
				ig.ignores('node_modules/file.js'),
				'Should leave other defaults alone',
			);
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'loadGitignore skips .nanocoderignore when nanocoderIgnore is false',
	t => {
		const testDir = join(process.cwd(), 'test-nanocoderignore-optout-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, '.gitignore'), '*.log\n');
			writeFileSync(join(testDir, '.nanocoderignore'), 'package-lock.json\n');

			const ig = loadGitignore(testDir, {nanocoderIgnore: false});

			t.false(
				ig.ignores('package-lock.json'),
				'Should not apply .nanocoderignore patterns',
			);
			t.true(ig.ignores('file.log'), 'Should still apply .gitignore patterns');
			t.true(
				ig.ignores('node_modules/file.js'),
				'Should still apply default ignores',
			);
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test('loadGitignore ignores all language-specific directories', t => {
	const ig = loadGitignore(process.cwd());

	// Python
	t.true(ig.ignores('__pycache__'));
	t.true(ig.ignores('src/__pycache__/file.pyc'));
	t.true(ig.ignores('.pytest_cache'));
	t.true(ig.ignores('.pytest_cache/file'));

	// Rust/Java
	t.true(ig.ignores('target'));
	t.true(ig.ignores('target/debug/app'));

	// Version control
	t.true(ig.ignores('.svn'));
	t.true(ig.ignores('.svn/entries'));
	t.true(ig.ignores('.hg'));
	t.true(ig.ignores('.hg/store'));
});

test('prefixGitignoreLine scopes a nested pattern to its directory', t => {
	t.is(prefixGitignoreLine('generated/', 'pkg/a'), 'pkg/a/**/generated/');
	t.is(prefixGitignoreLine('/out.txt', 'pkg/a'), 'pkg/a/out.txt');
	t.is(prefixGitignoreLine('src/tmp', 'pkg/a'), 'pkg/a/src/tmp');
	t.is(prefixGitignoreLine('!keep.log', 'pkg/a'), '!pkg/a/**/keep.log');
	t.is(prefixGitignoreLine('# comment', 'pkg/a'), undefined);
	t.is(prefixGitignoreLine('   ', 'pkg/a'), undefined);
	t.is(prefixGitignoreLine('*.log', ''), '*.log');
});

test('addNestedGitignore adds a nested .gitignore scoped to its directory', async t => {
	const root = mkdtempSync(join(tmpdir(), 'nested-gitignore-'));
	try {
		mkdirSync(join(root, 'pkg', 'a'), {recursive: true});
		writeFileSync(join(root, 'pkg', 'a', '.gitignore'), 'generated/\n');
		const ig = loadGitignore(root);

		await addNestedGitignore(ig, join(root, 'pkg', 'a'), 'pkg/a');

		t.true(ig.ignores('pkg/a/generated/'));
		t.true(ig.ignores('pkg/a/generated/big.js'));
		t.false(ig.ignores('pkg/b/generated/'));
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

test('addNestedGitignore skips the project root and a missing file', async t => {
	const root = mkdtempSync(join(tmpdir(), 'nested-gitignore-none-'));
	try {
		mkdirSync(join(root, 'pkg'));
		writeFileSync(join(root, '.gitignore'), '*.log\n');
		const ig = loadGitignore(root);

		// The root's own file is loadGitignore's job: adding it again is a no-op.
		await addNestedGitignore(ig, root, '');
		await addNestedGitignore(ig, join(root, 'pkg'), 'pkg');

		t.true(ig.ignores('a.log'));
		t.false(ig.ignores('pkg/a.txt'));
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

test('loadGitignore matches Git core.ignoreCase = false (case-sensitive)', t => {
	const repo = mkdtempSync(join(tmpdir(), 'gitignore-case-sensitive-'));
	try {
		execFileSync('git', ['init', '-q'], {cwd: repo});
		execFileSync('git', ['config', 'core.ignoreCase', 'false'], {cwd: repo});
		writeFileSync(join(repo, '.gitignore'), '*.log\n');

		const ig = loadGitignore(repo);

		t.true(ig.ignores('app.log'));
		t.false(ig.ignores('APP.LOG'));
	} finally {
		rmSync(repo, {recursive: true, force: true});
	}
});

test('loadGitignore matches Git core.ignoreCase = true (case-insensitive)', t => {
	const repo = mkdtempSync(join(tmpdir(), 'gitignore-case-insensitive-'));
	try {
		execFileSync('git', ['init', '-q'], {cwd: repo});
		execFileSync('git', ['config', 'core.ignoreCase', 'true'], {cwd: repo});
		writeFileSync(join(repo, '.gitignore'), '*.log\n');

		const ig = loadGitignore(repo);

		t.true(ig.ignores('app.log'));
		t.true(ig.ignores('APP.LOG'));
	} finally {
		rmSync(repo, {recursive: true, force: true});
	}
});

test('loadGitignore resolves core.ignoreCase from a repo subdirectory and explicit option override', t => {
	const repo = mkdtempSync(join(tmpdir(), 'gitignore-case-subdir-'));
	try {
		execFileSync('git', ['init', '-q'], {cwd: repo});
		execFileSync('git', ['config', 'core.ignoreCase', 'false'], {cwd: repo});
		const sub = join(repo, 'packages', 'app');
		mkdirSync(sub, {recursive: true});
		writeFileSync(join(sub, '.gitignore'), '*.log\n');

		const inherited = loadGitignore(sub);
		t.true(inherited.ignores('app.log'));
		t.false(inherited.ignores('APP.LOG'));

		const forcedInsensitive = loadGitignore(sub, {ignoreCase: true});
		t.true(forcedInsensitive.ignores('APP.LOG'));

		const forcedSensitive = loadGitignore(sub, {ignoreCase: false});
		t.false(forcedSensitive.ignores('APP.LOG'));
	} finally {
		rmSync(repo, {recursive: true, force: true});
	}
});

test('loadGitignore falls back to platform case semantics outside a Git repo', t => {
	const dir = mkdtempSync(join(tmpdir(), 'gitignore-case-nongit-'));
	try {
		writeFileSync(join(dir, '.gitignore'), '*.log\n');
		const ig = loadGitignore(dir);
		const expectedInsensitive =
			process.platform === 'darwin' || process.platform === 'win32';

		t.true(ig.ignores('app.log'));
		t.is(ig.ignores('APP.LOG'), expectedInsensitive);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('loadGitignore invalidates cached core.ignoreCase when .git/config changes', t => {
	const repo = mkdtempSync(join(tmpdir(), 'gitignore-case-cache-'));
	try {
		execFileSync('git', ['init', '-q'], {cwd: repo});
		writeFileSync(join(repo, '.gitignore'), '*.log\n');

		execFileSync('git', ['config', 'core.ignoreCase', 'false'], {cwd: repo});
		t.false(loadGitignore(repo).ignores('APP.LOG'));
		// Second call hits the cache with the same result.
		t.false(loadGitignore(repo).ignores('APP.LOG'));

		// Flipping core.ignoreCase in .git/config must invalidate the cache immediately.
		execFileSync('git', ['config', 'core.ignoreCase', 'true'], {cwd: repo});
		t.true(loadGitignore(repo).ignores('APP.LOG'));

		execFileSync('git', ['config', 'core.ignoreCase', 'false'], {cwd: repo});
		t.false(loadGitignore(repo).ignores('APP.LOG'));
	} finally {
		rmSync(repo, {recursive: true, force: true});
	}
});
