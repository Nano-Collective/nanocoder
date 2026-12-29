import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'ava';

console.log('\nextract-changelog.spec.ts');

const scriptPath = fileURLToPath(
	new URL('./extract-changelog.js', import.meta.url),
);

// GitHub's limit for a release body, and the room release.yml needs for the
// contributors, install and compare-link text around the notes.
const GITHUB_BODY_LIMIT = 125_000;
const WORKFLOW_HEADROOM = 20_000;

function extract(section: string, version = '2.0.0') {
	const root = mkdtempSync(join(tmpdir(), 'nanocoder-changelog-'));
	try {
		writeFileSync(
			join(root, 'package.json'),
			JSON.stringify({
				version,
				repository: {url: 'git+https://github.com/example/tool.git'},
			}),
		);
		writeFileSync(
			join(root, 'CHANGELOG.md'),
			`# tool\n\n# ${version}\n\n${section}\n\n# 1.0.0\n\n- Older entry\n`,
		);
		const result = spawnSync(process.execPath, [scriptPath], {
			env: {...process.env, CHANGELOG_ROOT: root},
			encoding: 'utf-8',
		});
		return {
			status: result.status,
			body: result.stdout.trimEnd(),
			stderr: result.stderr,
		};
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
}

test('a section that fits is printed unchanged', t => {
	const section = '- One\n- Two\n\n  More about two.';
	const {status, body} = extract(section);
	t.is(status, 0);
	t.is(body, section);
});

test('a long section is cut between entries and links to the changelog at the tag', t => {
	const entry = (n: number) =>
		`- Entry ${n} ${'x'.repeat(300)}\n\n  - nested ${n}\n\n  \`\`\`sh\n- not an entry\n  \`\`\``;
	const entries = Array.from({length: 600}, (_, n) => entry(n));
	const {status, body} = extract(entries.join('\n'));

	t.is(status, 0);
	t.true(body.length < GITHUB_BODY_LIMIT - WORKFLOW_HEADROOM);
	const [kept, notice] = body.split('\n\n**These notes');
	t.true(
		notice?.includes(
			'(https://github.com/example/tool/blob/v2.0.0/CHANGELOG.md)',
		),
	);
	const count = kept?.match(/^- Entry /gm)?.length ?? 0;
	t.true(count > 100);
	t.is(kept, entries.slice(0, count).join('\n'));
});

test('the cap counts bytes, so multi-byte text stays under the limit too', t => {
	const {body} = extract(
		Array.from({length: 900}, (_, n) => `- ${n} ${'界🎉'.repeat(50)}`).join(
			'\n',
		),
	);
	t.true(Buffer.byteLength(body) <= GITHUB_BODY_LIMIT - WORKFLOW_HEADROOM);
	t.false(body.includes('\uFFFD'));
	t.true(body.endsWith('CHANGELOG.md).'));
});

test('one entry longer than the limit is cut at a line outside a code block', t => {
	const {body} = extract(
		`- Huge\n${'  text line\n'.repeat(3000)}  \`\`\`\n${'  code\n'.repeat(20_000)}  \`\`\``,
	);
	t.true(body.startsWith('- Huge\n  text line'));
	t.false(body.includes('```'));
	t.true(body.endsWith('CHANGELOG.md).'));
});

test('an empty section still fails', t => {
	const {status, stderr} = extract('', '3.0.0');
	t.is(status, 1);
	t.true(stderr.includes('is empty'));
});
