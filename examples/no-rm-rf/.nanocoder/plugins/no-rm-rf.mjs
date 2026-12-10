// Refuse recursive force deletes from execute_bash.
// Drop this file into .nanocoder/plugins/ in a trusted project.

const RECURSIVE_FORCE_DELETE =
	/\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\s+-f|-f\s+-r)\b/;

/** @type {import('@nanocollective/nanocoder/dist/sdk/plugin.js').NanocoderPlugin} */
export default {
	apiVersion: 1,
	name: 'no-rm-rf',
	hooks: {
		'tool.execute.before': ({toolName, toolArgs}) => {
			if (toolName !== 'execute_bash') return;
			if (RECURSIVE_FORCE_DELETE.test(String(toolArgs.command ?? ''))) {
				return {
					block:
						'rm -rf is not allowed here. Delete the specific files, or ask the user to do it.',
				};
			}
		},
	},
};
