// Refuse recursive force deletes from execute_bash.
// Drop this file into .nanocoder/plugins/ in a trusted project.
//
// A convenience guard, not a security control: it reads the command text, so
// a variable, an alias, `find -delete` or a script file gets past it. Use the
// OS sandbox (nanocoder.sandbox) when you need a real boundary.

/** Does one `rm` word list ask for both a recursive and a forced delete? */
function isRecursiveForce(args) {
	let recursive = false;
	let force = false;
	for (const word of args) {
		if (word === '--') break;
		if (word === '--recursive') recursive = true;
		else if (word === '--force') force = true;
		else if (/^-[a-zA-Z]+$/.test(word)) {
			if (/[rR]/.test(word)) recursive = true;
			if (word.includes('f')) force = true;
		}
	}
	return recursive && force;
}

function isRecursiveForceDelete(command) {
	// Each simple command on the line, split at ; & | and newlines.
	for (const part of command.split(/[;&|\n]+/)) {
		const words = part.trim().split(/\s+/);
		for (let i = 0; i < words.length; i++) {
			const isRm = words[i] === 'rm' || words[i].endsWith('/rm');
			// `git rm` only unstages or deletes tracked files: leave it alone.
			if (
				isRm &&
				words[i - 1] !== 'git' &&
				isRecursiveForce(words.slice(i + 1))
			) {
				return true;
			}
		}
	}
	return false;
}

/** @type {import('@nanocollective/nanocoder/dist/sdk/plugin.js').NanocoderPlugin} */
export default {
	apiVersion: 1,
	name: 'no-rm-rf',
	hooks: {
		'tool.execute.before': ({toolName, toolArgs}) => {
			if (toolName !== 'execute_bash') return;
			if (isRecursiveForceDelete(String(toolArgs.command ?? ''))) {
				return {
					block:
						'rm -rf is not allowed here. Delete the specific files, or ask the user to do it.',
				};
			}
		},
	},
};
