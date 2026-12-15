import test from 'ava';
import {runCompletionCli} from './cli';
import {
	renderBashCompletion,
	renderFishCompletion,
	renderZshCompletion,
} from './render';
import {COMMANDS} from '../cli-args';
import {KNOWN_RUN_FLAGS} from '../run-prompt-args';
import {COMPLETION_FLAGS, COMPLETION_SHELLS, COMPLETION_SUBCOMMANDS} from './spec';

console.log(`\ncli.spec.ts`);

function scriptFor(shell: (typeof COMPLETION_SHELLS)[number]): string {
	const result = runCompletionCli([shell]);
	return result.output;
}

test.serial('completion without a shell argument fails with usage', t => {
	const result = runCompletionCli([]);
	t.is(result.exitCode, 1);
	t.is(result.stream, 'stderr');
	t.true(result.output.includes('shell argument is required'));
	t.true(result.output.includes('Usage: nanocoder completion'));
});

test.serial('completion with an unknown shell fails with usage', t => {
	const result = runCompletionCli(['pwsh']);
	t.is(result.exitCode, 1);
	t.is(result.stream, 'stderr');
	t.true(result.output.includes('unknown shell "pwsh"'));
	t.true(result.output.includes('bash, zsh, fish'));
});

test.serial('completion --help prints usage to stdout', t => {
	const result = runCompletionCli(['--help']);
	t.is(result.exitCode, 0);
	t.is(result.stream, 'stdout');
	t.true(result.output.includes('Usage: nanocoder completion'));
	t.true(result.output.includes('bash    Print the bash completion script'));
});

test.serial('completion prints a bash script registering the completer', t => {
	const result = runCompletionCli(['bash']);
	t.is(result.exitCode, 0);
	t.is(result.stream, 'stdout');
	t.true(result.output.includes('complete -F _nanocoder nanocoder'));
	t.true(result.output.includes('_nanocoder()'));
});

test.serial('completion prints a zsh script with a compdef header', t => {
	const result = runCompletionCli(['zsh']);
	t.is(result.exitCode, 0);
	t.is(result.stream, 'stdout');
	t.true(result.output.startsWith('#compdef nanocoder'));
	t.true(result.output.includes('compdef _nanocoder nanocoder'));
});

test.serial('completion prints a fish script registering the completer', t => {
	const result = runCompletionCli(['fish']);
	t.is(result.exitCode, 0);
	t.is(result.stream, 'stdout');
	t.true(result.output.includes('complete -c nanocoder'));
});

// Boundary-aware matchers: `--mode` must not match a future `--mode-foo`,
// `-c` must not match `--context-max`, `run` must not match `runner`.
function longFlagPattern(
	shell: (typeof COMPLETION_SHELLS)[number],
	name: string,
): RegExp {
	return shell === 'fish'
		? new RegExp(`-l ${name}(?!\\w)`)
		: new RegExp(`--${name}(?![\\w-])`);
}

function shortFlagPattern(
	shell: (typeof COMPLETION_SHELLS)[number],
	short: string,
): RegExp {
	return shell === 'fish'
		? new RegExp(`-s ${short}(?!\\w)`)
		: new RegExp(`-${short}(?!\\w)`);
}

test.serial('every spec flag is offered by every shell script', t => {
	for (const shell of COMPLETION_SHELLS) {
		const script = scriptFor(shell);
		for (const flag of COMPLETION_FLAGS) {
			t.true(
				longFlagPattern(shell, flag.name).test(script),
				`${shell}: missing --${flag.name}`,
			);
			if (flag.short) {
				t.true(
					shortFlagPattern(shell, flag.short).test(script),
					`${shell}: missing short flag -${flag.short}`,
				);
			}
		}
	}
});

test.serial('every spec subcommand and child token is offered by every shell', t => {
	for (const shell of COMPLETION_SHELLS) {
		const script = scriptFor(shell);
		const tokens = COMPLETION_SUBCOMMANDS.flatMap(s => [
			s.name,
			...(s.children ?? []),
		]);
		for (const token of tokens) {
			t.true(
				new RegExp(`\\b${token}\\b`).test(script),
				`${shell}: missing ${token}`,
			);
		}
	}
});

test.serial('enum flag values are completed by every shell', t => {
	for (const shell of COMPLETION_SHELLS) {
		const script = scriptFor(shell);
		const valueLists = COMPLETION_FLAGS.flatMap(f =>
			f.values ? [f.values.join(' ')] : [],
		);
		for (const list of valueLists) {
			// Assert the exact value-set syntax each shell uses for flag
			// arguments, so the assertion cannot be satisfied by the value
			// names appearing in description prose.
			const token =
				shell === 'bash'
					? `"${list}"`
					: shell === 'zsh'
						? `(${list})`
						: `-a '${list}'`;
			t.true(script.includes(token), `${shell}: missing value set ${list}`);
		}
	}
});

test.serial('bash does not offer subcommands as arbitrary flag values', t => {
	const script = renderBashCompletion();
	for (const flag of COMPLETION_FLAGS.filter(f => f.takesValue)) {
		const patterns = [`--${flag.name}`, ...(flag.short ? [`-${flag.short}`] : [])];
		const reply = flag.values?.length
			? `COMPREPLY=( $(compgen -W "${flag.values.join(' ')}" -- "$cur") )`
			: 'COMPREPLY=()';
		const branch = `\t\t${patterns.join('|')})\n\t\t\t${reply}\n\t\t\treturn\n\t\t\t;;`;
		t.true(script.includes(branch), `missing value handling for ${patterns.join('/')}`);
	}
});

test.serial('scripts are rendered standalone for direct use', t => {
	t.true(renderBashCompletion().endsWith('complete -F _nanocoder nanocoder\n'));
	t.true(renderZshCompletion().startsWith('#compdef nanocoder'));
	t.true(renderFishCompletion().includes('complete -c nanocoder -f\n'));
});

test('every top-level command and run flag is in the completion spec', t => {
	// Drift guard: verify, review, skills, --mouse/--no-mouse and
	// --prompt-file were all accepted by the CLI but never tab-completed.
	const subcommands = new Set(COMPLETION_SUBCOMMANDS.map(s => s.name));
	for (const command of COMMANDS) {
		t.true(subcommands.has(command), `missing subcommand ${command}`);
	}
	const flags = new Set(
		COMPLETION_FLAGS.flatMap(f =>
			f.short ? [`--${f.name}`, `-${f.short}`] : [`--${f.name}`],
		),
	);
	for (const flag of KNOWN_RUN_FLAGS) {
		t.true(flags.has(flag), `missing flag ${flag}`);
	}
});

test.serial('subcommand flags are offered after their subcommand only', t => {
	for (const shell of COMPLETION_SHELLS) {
		const script = scriptFor(shell);
		for (const subcommand of COMPLETION_SUBCOMMANDS) {
			for (const flag of subcommand.flags ?? []) {
				t.true(
					longFlagPattern(shell, flag.name).test(script),
					`${shell}: missing --${flag.name} for ${subcommand.name}`,
				);
			}
		}
	}

	// The global list is what `nanocoder --<TAB>` offers, and the CLI rejects
	// these two at the top level.
	const globalFlags = (/local flags="([^"]*)"/.exec(scriptFor('bash'))?.[1] ?? '')
		.split(' ');
	t.false(globalFlags.includes('--status'));
	t.false(globalFlags.includes('--grant'));
	t.true(globalFlags.includes('--json'));

	t.regex(scriptFor('bash'), /trust\)\s+flags="--status --grant --revoke --list --json"/);
	t.regex(scriptFor('zsh'), /trust\)\s+_arguments [^\n]*--status[^\n]*--grant/);
	t.regex(
		scriptFor('fish'),
		/__fish_seen_subcommand_from trust' -l grant -r/,
	);
});

test('zsh offers the global flags again after a subcommand', t => {
	const script = scriptFor('zsh');
	const args = script.slice(script.indexOf('args)'));
	t.regex(args, /\*\)\s+_arguments [^\n]*--mode[^\n]*--plain/);
	t.true(args.search(/trust\)\s+_arguments/) < args.search(/\*\)\s+_arguments/));
});
