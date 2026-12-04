import test from 'ava';
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'fs';
import {tmpdir} from 'os';
import {dirname, join} from 'path';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {getAppConfig} from '@/config/index';
import type {TuneConfig} from '@/types/config';
import {setMessageQueueSink} from '@/utils/message-queue-core';
import {
	DEFAULT_INSTRUCTION_FILES,
	findProjectInstructionFile,
	getInstructionFileNames,
	loadProjectInstructionFile,
	MAX_INSTRUCTION_FILE_CHARS,
	shouldIncludeProjectInstructions,
} from './instruction-files';

console.log('\ninstruction-files.spec.ts');

function withProject<T>(files: Record<string, string>, run: (root: string) => T): T {
	const root = mkdtempSync(join(tmpdir(), 'nc-instruction-files-'));
	try {
		for (const [name, content] of Object.entries(files)) {
			const path = join(root, name);
			mkdirSync(dirname(path), {recursive: true});
			writeFileSync(path, content, 'utf-8');
		}
		return runInSessionContext(createSessionContext(root), () => run(root));
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
}

/** Capture the warnings emitted for rejected or capped instruction files. */
function withWarnings<T>(run: (warnings: string[]) => T): T {
	const warnings: string[] = [];
	setMessageQueueSink((type, message) => {
		if (type === 'warning') warnings.push(message);
	});
	try {
		return run(warnings);
	} finally {
		setMessageQueueSink(null);
	}
}

/** Windows needs Developer Mode or elevation to create symlinks. */
function trySymlink(
	target: string,
	link: string,
	type: 'file' | 'dir' = 'file',
): boolean {
	try {
		symlinkSync(target, link, type);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
		throw error;
	}
}

function withConfiguredFiles<T>(value: string[] | undefined, run: () => T): T {
	const config = getAppConfig();
	const original = config.instructionFiles;
	try {
		if (value === undefined) delete config.instructionFiles;
		else config.instructionFiles = value;
		return run();
	} finally {
		if (original === undefined) delete config.instructionFiles;
		else config.instructionFiles = original;
	}
}

test('shouldIncludeProjectInstructions - explicit false wins and nano opts out by default', t => {
	const normal: TuneConfig = {
		enabled: true,
		toolProfile: 'full',
		aggressiveCompact: false,
	};
	const nano: TuneConfig = {...normal, toolProfile: 'nano'};
	t.true(shouldIncludeProjectInstructions(normal));
	t.false(shouldIncludeProjectInstructions(nano));
	t.true(shouldIncludeProjectInstructions({...nano, includeAgentsMd: true}));
	t.false(
		shouldIncludeProjectInstructions({...normal, includeAgentsMd: false}),
	);
});

test('getInstructionFileNames - AGENTS.md comes first followed by the defaults', t => {
	withConfiguredFiles(undefined, () => {
		t.deepEqual(getInstructionFileNames(), [
			'AGENTS.md',
			...DEFAULT_INSTRUCTION_FILES,
		]);
	});
});

test('getInstructionFileNames - a configured list replaces the defaults', t => {
	withConfiguredFiles(['GEMINI.md', 'CLAUDE.md'], () => {
		t.deepEqual(getInstructionFileNames(), [
			'AGENTS.md',
			'GEMINI.md',
			'CLAUDE.md',
		]);
	});
});

test('getInstructionFileNames - an empty list disables fallbacks and dedupes AGENTS.md', t => {
	withConfiguredFiles([], () => {
		t.deepEqual(getInstructionFileNames(), ['AGENTS.md']);
	});

	withConfiguredFiles(['agents.md', 'CLAUDE.md', 'claude.md'], () => {
		t.deepEqual(getInstructionFileNames(), ['AGENTS.md', 'CLAUDE.md']);
	});
});

test('findProjectInstructionFile - prefers AGENTS.md over fallbacks', t => {
	withProject(
		{
			'AGENTS.md': 'AGENTS RULES',
			'CLAUDE.md': 'CLAUDE RULES',
		},
		root => {
			const found = findProjectInstructionFile(root);
			t.is(found?.name, 'AGENTS.md');
			t.is(found?.path, join(root, 'AGENTS.md'));
		},
	);
});

test('findProjectInstructionFile - falls back to well-known instruction files', t => {
	for (const name of DEFAULT_INSTRUCTION_FILES) {
		withProject({[name]: 'RULES'}, root => {
			t.is(findProjectInstructionFile(root)?.name, name);
		});
	}
});

test('findProjectInstructionFile - respects the configured order', t => {
	withProject(
		{
			'CLAUDE.md': 'CLAUDE RULES',
			'GEMINI.md': 'GEMINI RULES',
		},
		root => {
			withConfiguredFiles(['GEMINI.md', 'CLAUDE.md'], () => {
				t.is(findProjectInstructionFile(root)?.name, 'GEMINI.md');
			});
		},
	);
});

test('findProjectInstructionFile - skips directories named like instruction files', t => {
	withProject(
		{
			// A directory is not an instruction file, even though it exists.
			'CLAUDE.md/notes.txt': 'not instructions',
			'GEMINI.md': 'GEMINI RULES',
		},
		root => {
			t.is(findProjectInstructionFile(root)?.name, 'GEMINI.md');
		},
	);
});

test('findProjectInstructionFile - returns null when nothing is present', t => {
	withProject({}, root => {
		t.is(findProjectInstructionFile(root), null);
	});
});

test('loadProjectInstructionFile - reads the first available file', t => {
	withProject(
		{
			'AGENTS.md': 'AGENTS RULES',
			'CLAUDE.md': 'CLAUDE RULES',
		},
		root => {
			const file = loadProjectInstructionFile(root);
			t.is(file?.name, 'AGENTS.md');
			t.is(file?.path, join(root, 'AGENTS.md'));
			t.is(file?.content, 'AGENTS RULES');
		},
	);
});

test('loadProjectInstructionFile - skips candidates that cannot be read', t => {
	withProject(
		{
			// readFileSync fails on a directory; the next fallback must win.
			'CLAUDE.md/notes.txt': 'not instructions',
			'GEMINI.md': 'GEMINI RULES',
		},
		root => {
			t.is(loadProjectInstructionFile(root)?.content, 'GEMINI RULES');
		},
	);
});

test('loadProjectInstructionFile - loads a regular file even when gitignored', t => {
	withProject(
		{
			'.gitignore': 'AGENTS.md\nCLAUDE.md\n',
			'AGENTS.md': 'PERSONAL AGENTS RULES',
		},
		root => {
			withWarnings(warnings => {
				// Gitignoring a personal AGENTS.md is normal; it still loads.
				t.is(findProjectInstructionFile(root)?.name, 'AGENTS.md');
				t.is(loadProjectInstructionFile(root)?.content, 'PERSONAL AGENTS RULES');
				t.false(warnings.some(warning => warning.includes('AGENTS.md')));
			});
		},
	);
});

test('loadProjectInstructionFile - refuses a symlink to a gitignored file', t => {
	const root = mkdtempSync(join(tmpdir(), 'nc-instruction-ignored-link-'));
	try {
		writeFileSync(join(root, '.gitignore'), '.env\n', 'utf-8');
		writeFileSync(join(root, '.env'), 'TOKEN=secret', 'utf-8');
		writeFileSync(join(root, 'GEMINI.md'), 'GEMINI RULES', 'utf-8');
		if (!trySymlink(join(root, '.env'), join(root, 'CLAUDE.md'))) {
			t.pass('symlink creation is not permitted on this host');
			return;
		}

		withWarnings(warnings => {
			// /status and /doctor use the same check as the prompt builder.
			t.is(findProjectInstructionFile(root)?.name, 'GEMINI.md');
			t.is(loadProjectInstructionFile(root)?.content, 'GEMINI RULES');
			t.true(
				warnings.some(
					warning =>
						warning.includes('CLAUDE.md') &&
						warning.includes('ignore rules'),
				),
			);
		});
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

test('loadProjectInstructionFile - refuses paths inside the git directory', t => {
	withProject({'.git/config': 'token = secret'}, root => {
		withConfiguredFiles(['.git/config'], () => {
			t.is(findProjectInstructionFile(root), null);
			t.is(loadProjectInstructionFile(root), null);
		});
	});
});

test('loadProjectInstructionFile - refuses an in-project symlink to an outside file', t => {
	const root = mkdtempSync(join(tmpdir(), 'nc-instruction-link-project-'));
	const outside = mkdtempSync(join(tmpdir(), 'nc-instruction-link-outside-'));
	try {
		writeFileSync(join(outside, 'secret.md'), 'OUTSIDE SECRET');
		if (!trySymlink(join(outside, 'secret.md'), join(root, 'CLAUDE.md'))) {
			t.pass('symlink creation is not permitted on this host');
			return;
		}
		writeFileSync(join(root, 'GEMINI.md'), 'GEMINI RULES');

		withWarnings(warnings => {
			t.is(findProjectInstructionFile(root)?.name, 'GEMINI.md');
			t.is(loadProjectInstructionFile(root)?.content, 'GEMINI RULES');
			t.true(
				warnings.some(
					warning =>
						warning.includes('CLAUDE.md') &&
						warning.includes('outside the project root'),
				),
			);
		});
	} finally {
		rmSync(root, {recursive: true, force: true});
		rmSync(outside, {recursive: true, force: true});
	}
});

test('loadProjectInstructionFile - refuses a candidate under a symlinked parent directory', t => {
	const root = mkdtempSync(join(tmpdir(), 'nc-instruction-link-parent-'));
	const outside = mkdtempSync(join(tmpdir(), 'nc-instruction-link-parent-out-'));
	try {
		mkdirSync(join(outside, 'sub'), {recursive: true});
		writeFileSync(join(outside, 'sub', 'CLAUDE.md'), 'OUTSIDE SECRET');
		writeFileSync(join(root, 'GEMINI.md'), 'GEMINI RULES');
		if (!trySymlink(join(outside, 'sub'), join(root, 'sub'), 'dir')) {
			t.pass('symlink creation is not permitted on this host');
			return;
		}

		withConfiguredFiles(['sub/CLAUDE.md', 'GEMINI.md'], () => {
			withWarnings(warnings => {
				t.is(findProjectInstructionFile(root)?.name, 'GEMINI.md');
				t.is(loadProjectInstructionFile(root)?.content, 'GEMINI RULES');
				t.true(
					warnings.some(
						warning =>
							warning.includes('sub/CLAUDE.md') ||
							warning.includes('CLAUDE.md'),
					),
				);
			});
		});
	} finally {
		rmSync(root, {recursive: true, force: true});
		rmSync(outside, {recursive: true, force: true});
	}
});

test('loadProjectInstructionFile - caps oversized files by keeping the head with an instruction-specific marker and warning', t => {
	const head = 'HEAD-START\n' + '# Rules\n'.repeat(100);
	const tail = '\nTAIL-END';
	const content =
		head + 'x'.repeat(MAX_INSTRUCTION_FILE_CHARS - head.length + 1_000) + tail;

	withProject({'AGENTS.md': content}, root => {
		withWarnings(warnings => {
			const file = loadProjectInstructionFile(root);
			t.truthy(file);
			t.true((file?.content.length ?? 0) <= MAX_INSTRUCTION_FILE_CHARS);
			t.true(file?.content.startsWith('HEAD-START\n') ?? false);
			t.false(file?.content.includes('TAIL-END') ?? true);
			t.regex(file?.content ?? '', /Instruction file truncated/);
			t.notRegex(file?.content ?? '', /Output truncated/);
			// Rebuilding the prompt must not add a second warning.
			loadProjectInstructionFile(root);
			t.is(
				warnings.filter(warning => warning.includes('AGENTS.md')).length,
				1,
			);
			t.regex(warnings[0] ?? '', /AGENTS\.md was truncated/);
			t.regex(warnings[0] ?? '', /content after this point was omitted/);
		});
	});
});

test('loadProjectInstructionFile - expands imports before applying the head-only cap', t => {
	const imported = 'IMPORTED-CONTENT\n' + 'y'.repeat(500);
	const tail = '\nTAIL-AFTER-CAP';
	const content =
		'@extra.md\n' +
		'x'.repeat(MAX_INSTRUCTION_FILE_CHARS) +
		tail;

	withProject(
		{
			'AGENTS.md': content,
			'extra.md': imported,
		},
		root => {
			withWarnings(warnings => {
				const file = loadProjectInstructionFile(root);
				t.truthy(file);
				t.true((file?.content.length ?? 0) <= MAX_INSTRUCTION_FILE_CHARS);
				t.true(file?.content.includes('IMPORTED-CONTENT') ?? false);
				t.false(file?.content.includes('@extra.md') ?? true);
				t.false(file?.content.includes('TAIL-AFTER-CAP') ?? true);
				t.true(
					warnings.some(warning => warning.includes('AGENTS.md was truncated')),
				);
			});
		},
	);
});

test('loadProjectInstructionFile - accepts an in-project symlink to a regular file', t => {
	const root = mkdtempSync(join(tmpdir(), 'nc-instruction-local-link-'));
	try {
		writeFileSync(join(root, 'rules.md'), 'LINKED RULES', 'utf-8');
		if (!trySymlink(join(root, 'rules.md'), join(root, 'CLAUDE.md'))) {
			t.pass('symlink creation is not permitted on this host');
			return;
		}

		withWarnings(warnings => {
			t.is(loadProjectInstructionFile(root)?.content, 'LINKED RULES');
			t.false(warnings.some(warning => warning.includes('CLAUDE.md')));
		});
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});
