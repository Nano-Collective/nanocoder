const CI_OFF_VALUES = new Set(['', '0', 'false']);

/**
 * Whether the process runs in CI. `CI` has no fixed value (runners set `true`,
 * `1` or their own name), so anything but an explicit "off" counts.
 */
export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
	return (
		!CI_OFF_VALUES.has((env.CI ?? '').trim().toLowerCase()) ||
		Boolean(
			env.GITHUB_ACTIONS ||
				env.GITLAB_CI ||
				env.BUILDKITE ||
				env.CIRCLECI ||
				env.JENKINS_URL,
		)
	);
}
