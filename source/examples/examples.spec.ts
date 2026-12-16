import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import test from 'ava';
import Ajv from 'ajv';
import {parse as parseYaml} from 'yaml';
import {clearAppConfig, getAppConfig, reloadAppConfig} from '@/config/index';
import {loadProjectInstructionFile} from '@/conversation/instruction-files';
import {parseCustomToolFile} from '@/custom-tools/parser';
import {
	loadPlugins,
	resetPluginsForTests,
	runPluginHooks,
} from '@/plugins/host';
import {
	getProjectRoot,
	resetSessionCwd,
	setProjectRoot,
} from '@/services/session-cwd';
import {checkSkillBundle} from '@/skills/check';
import {lintToolBody} from '@/skills/lint-body';
import {parseSubagentMarkdown} from '@/subagents/markdown-parser';
import type {SubagentFrontmatter} from '@/subagents/types';
import {parseYamlObject, splitFrontmatter} from '@/utils/frontmatter';
import {runVerifyCli} from '@/verify/cli';

/*
 * Every recipe in examples/ goes through the code that loads it for real: the
 * bundle linter `nanocoder skills add` runs, the custom-tool parser, the config
 * loader and its JSON schema, the plugin host, and the verify CLI's argument
 * parser. A schema change that breaks a recipe fails here, not in a user's
 * project.
 */

console.log('\nexamples.spec.ts');

const examplesDir = join(process.cwd(), 'examples');
const originalCwd = process.cwd();
const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;

/** Every file under `dir`, dot directories included. */
function walk(dir: string): string[] {
	return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? walk(path) : [path];
	});
}

const allFiles = walk(examplesDir);
const rel = (path: string) => relative(examplesDir, path).replace(/\\/g, '/');
const filesNamed = (pattern: RegExp) =>
	allFiles.filter(path => pattern.test(rel(path)));

const schema = JSON.parse(
	readFileSync(
		join(process.cwd(), 'schemas', 'agents.config.schema.json'),
		'utf-8',
	),
);
const validateConfig = new Ajv({strict: false, allErrors: true}).compile(
	schema,
);

/** Load `dir/agents.config.json` through the real config loader. */
function loadConfigFrom(dir: string): ReturnType<typeof getAppConfig> {
	process.chdir(dir);
	try {
		reloadAppConfig();
		return getAppConfig();
	} finally {
		process.chdir(originalCwd);
	}
}

// Keeps the developer's own ~/.config/nanocoder out of every load. The loader
// may write preferences there, so it must not be inside examples/.
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'nanocoder-examples-'));

test.before(() => {
	process.env.NANOCODER_CONFIG_DIR = isolatedConfigDir;
});

test.after.always(() => {
	process.chdir(originalCwd);
	if (originalConfigDir === undefined) {
		delete process.env.NANOCODER_CONFIG_DIR;
	} else {
		process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
	}
	clearAppConfig();
	rmSync(isolatedConfigDir, {recursive: true, force: true});
});

test('the README indexes every recipe and every recipe exists', t => {
	const readme = readFileSync(join(examplesDir, 'README.md'), 'utf-8');
	const recipes = readdirSync(examplesDir, {withFileTypes: true})
		.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
		.map(entry => entry.name);

	t.true(recipes.length >= 8, `only ${recipes.length} recipes`);
	for (const recipe of recipes) {
		t.true(readme.includes(`](${recipe}/)`), `README does not link ${recipe}`);
	}
	for (const [, link] of readme.matchAll(/\]\(([^)#]+)\)/g)) {
		if (/^[a-z]+:/.test(link)) continue;
		t.true(existsSync(join(examplesDir, link)), `README links missing ${link}`);
	}
});

const bundles = filesNamed(/^[^/]+\/skill\.yaml$/);

test('there are bundle recipes to check', t => {
	t.true(bundles.length >= 3);
});

for (const manifest of bundles) {
	const bundleDir = join(manifest, '..');
	const name = rel(bundleDir);

	test(`bundle ${name} passes the skills linter cleanly`, async t => {
		// The same check `nanocoder skills add ./examples/<name>` runs.
		const report = await checkSkillBundle(examplesDir, name, bundleDir);

		t.true(report.found);
		t.deepEqual(report.issues, [], JSON.stringify(report.issues, null, 2));
		t.true(report.ok);
		t.is(report.skill?.name, name, 'the manifest name matches the folder');
	});
}

for (const file of filesNamed(/(^|\/)tools\/[^/]+\.md$/)) {
	test(`custom tool ${rel(file)} parses and its body lints clean`, t => {
		const {metadata, body} = parseCustomToolFile(file);
		const issues = lintToolBody(body, Object.keys(metadata.parameters ?? {}));

		t.deepEqual(issues, []);
		t.is(metadata.approval, 'never');
		t.true(metadata.readOnly, 'read-only tools are safe to ship by default');
	});
}

/*
 * The subagent parser ignores a key it does not know, so a typo such as
 * `toolz:` loads cleanly and the agent silently gets every tool. Typed as a
 * Record so a new frontmatter field fails type checking until it is added.
 */
const agentFrontmatterKeys: Record<keyof SubagentFrontmatter | 'subscribe', true> =
	{
		name: true,
		description: true,
		provider: true,
		model: true,
		contextWindow: true,
		tools: true,
		disallowedTools: true,
		subscribe: true,
	};

/** Frontmatter keys of an agent file that the subagent parser does not read. */
function unknownAgentKeys(content: string): string[] {
	const frontmatter =
		parseYamlObject(splitFrontmatter(content).frontmatter) ?? {};
	return Object.keys(frontmatter).filter(key => !(key in agentFrontmatterKeys));
}

test('the agent key check catches a typo', t => {
	t.deepEqual(
		unknownAgentKeys('---\nname: a\ndescription: b\ntoolz:\n  - read_file\n---\nBody'),
		['toolz'],
	);
});

const agents = filesNamed(/(^|\/)agents\/[^/]+\.md$/);

test('there are agent recipes to check', t => {
	t.true(agents.length >= 2);
});

for (const file of agents) {
	test(`agent ${rel(file)} parses and uses only known frontmatter keys`, async t => {
		const parsed = await parseSubagentMarkdown(file);

		t.deepEqual(unknownAgentKeys(readFileSync(file, 'utf-8')), []);
		t.true(
			(parsed.config.tools?.length ?? 0) > 0,
			'an example agent names its tools instead of getting all of them',
		);
	});
}

for (const file of filesNamed(/(^|\/)agents\.config\.json$/)) {
	const dir = join(file, '..');

	test(`${rel(file)} matches the config schema and loads`, t => {
		const raw = JSON.parse(readFileSync(file, 'utf-8'));
		t.true(
			validateConfig(raw),
			JSON.stringify(validateConfig.errors, null, 2),
		);

		const config = loadConfigFrom(dir);
		const hooks = Object.values(raw.nanocoder?.hooks ?? {}).flat();
		const providers = raw.nanocoder?.providers ?? [];
		t.true(hooks.length + providers.length > 0, 'the recipe configures something');
		t.is(
			Object.values(config.hooks ?? {}).flat().length,
			hooks.length,
			'every hook survived the loader',
		);
		for (const provider of providers) {
			t.truthy(
				config.providers?.find(loaded => loaded.name === provider.name),
				`provider ${provider.name} did not load`,
			);
		}
	});
}

const plugins = filesNamed(/(^|\/)\.nanocoder\/plugins\/[^/]+\.mjs$/);

test.serial('the no-rm-rf plugin loads and blocks only rm -rf', async t => {
	t.is(plugins.length, 1);
	const projectDir = join(plugins[0], '..', '..', '..');
	const previousRoot = getProjectRoot();
	setProjectRoot(projectDir);
	resetPluginsForTests();
	t.teardown(() => {
		resetPluginsForTests();
		setProjectRoot(previousRoot);
		resetSessionCwd();
	});

	await loadPlugins(true);
	const verdict = async (command: string) =>
		(
			await runPluginHooks('pre-tool-use', {
				toolName: 'execute_bash',
				toolArgs: {command},
			})
		).blocked;

	t.true(await verdict('rm -rf build'));
	t.true(await verdict('rm -fr /tmp/x'));
	t.true(await verdict('rm -r -f dist'));
	t.true(await verdict('rm -Rf dist'));
	t.true(await verdict('rm -r --force dist'));
	t.true(await verdict('rm --recursive -f dist'));
	t.true(await verdict('rm --recursive --force dist'));
	t.true(await verdict('rm dist -rf'));
	t.true(await verdict('sudo /bin/rm -rf /opt/x'));
	t.true(await verdict('npm test && rm -rf dist'));
	t.false(await verdict('rm build/out.txt'));
	t.false(await verdict('rm -r dist'));
	t.false(await verdict('rm -f out.txt'));
	t.false(await verdict('rm -- -rf'));
	t.false(await verdict('git rm -r --cached dist'));
	t.false(await verdict('git rm -rf --cached dist'));
});

test('the CI workflow runs verify with flags the CLI accepts', async t => {
	const [workflow] = filesNamed(/\.github\/workflows\/[^/]+\.ya?ml$/);
	t.truthy(workflow);
	const parsed = parseYaml(readFileSync(workflow, 'utf-8'));
	const steps = Object.values(
		parsed.jobs as Record<string, {steps: {run?: string}[]}>,
	).flatMap(job => job.steps);
	const run = steps.find(step => step.run?.includes('nanocoder verify'))?.run;
	t.truthy(run, 'no step runs nanocoder verify');

	// GitHub fills the expressions in; any PR number will do here.
	const args = String(run)
		.replace(/\$\{\{[^}]*\}\}/g, '1')
		.trim()
		.split(/\s+/)
		.slice(2);
	let trustBypassed: boolean | undefined;
	const result = await runVerifyCli(
		args,
		{projectRoot: examplesDir},
		{
			// Stop right after argument parsing: nothing below it is under test.
			checkTrust: async (_directory, bypass) => {
				trustBypassed = bypass;
				return 'stopped after parsing';
			},
		},
	);

	t.is(result.output, 'stopped after parsing', result.output);
	t.true(trustBypassed, 'a fresh CI runner needs --trust-directory');
});

test('the small-model AGENTS.md loads as project instructions and stays short', t => {
	const [agentsMd] = filesNamed(/(^|\/)AGENTS\.md$/);
	const loaded = loadProjectInstructionFile(join(agentsMd, '..'));

	t.is(loaded?.name, 'AGENTS.md');
	// A small model's context is the budget: keep the file to about 400 tokens.
	t.true(
		readFileSync(agentsMd, 'utf-8').length < 1600,
		'AGENTS.md is too long for a small model',
	);
});
