import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {Fixture} from './harness';

const revision = '4e2740540609ed469e33f37464cefeb8c970155e';
export const terminalBenchPack = `terminal-bench-lite-hello-world-${revision}`;

export async function loadTerminalBench(root: string) {
	const git = (args: string[]) =>
		execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
	if (
		git(['rev-parse', 'HEAD']) !== revision ||
		git(['status', '--porcelain', '--', 'hello-world'])
	) {
		throw new Error(`Check out clean Terminal-Bench Lite revision ${revision}`);
	}
	const instruction = await fs.readFile(
		path.join(root, 'hello-world', 'instruction.md'),
		'utf8',
	);
	if (!instruction.includes('/app/hello.txt'))
		throw new Error('Unexpected Terminal-Bench instruction');
	const fixtureHash = createHash('sha256')
		.update(terminalBenchPack)
		.update(instruction)
		.digest('hex')
		.slice(0, 12);
	const dir = await fs.mkdtemp(
		path.join(os.tmpdir(), 'nanocoder-terminal-bench-'),
	);
	const fixture: Fixture = {
		dir,
		name: 'hello-world',
		category: 'terminal-bench-lite',
		prompt: instruction.replaceAll('/app/hello.txt', 'hello.txt'),
		expectedChanges: ['hello.txt'],
		assertions: [
			{
				kind: 'file-content-matches',
				path: 'hello.txt',
				pattern: '^\\s*Hello, world!\\s*$',
			},
		],
	};
	return {fixture, fixtureHash};
}
