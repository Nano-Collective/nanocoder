import {notifyError} from '@/utils/message-queue-core';

// `$$`, `${VAR}`, `${VAR:-default}` and `$VAR`, in that order. Exported so the
// credential scanner reads references exactly as they are expanded.
export const ENV_REFERENCE_PATTERN =
	/\$\$|\$\{([A-Z_][A-Z0-9_]*)(?::-(.*?))?\}|\$([A-Z_][A-Z0-9_]*)/g;

// Config files are read several times per start; report each missing variable once.
const reportedMissing = new Set<string>();

// Expand environment variable references in a string
function expandEnvVar(str: string): string {
	if (typeof str !== 'string') {
		return str;
	}

	return str.replace(
		ENV_REFERENCE_PATTERN,
		(
			match: string,
			bracedVarName: string | undefined,
			defaultValue: string | undefined,
			unbracedVarName: string | undefined,
		) => {
			if (match === '$$') {
				return '$';
			}

			const varName = bracedVarName || unbracedVarName;
			if (!varName) return '';

			const envValue = process.env[varName];

			// Like the shell's `${VAR:-default}`, the default applies when VAR is
			// unset or empty. Bare `$VAR` and `${VAR}` keep an empty value.
			if (defaultValue !== undefined && !envValue) {
				return defaultValue.replace(/\$\$/g, '$');
			}

			if (envValue !== undefined) {
				return envValue;
			}

			if (!reportedMissing.has(varName)) {
				reportedMissing.add(varName);
				notifyError(
					`Environment variable ${varName} not found in config, using empty string`,
				);
			}

			return '';
		},
	);
}

// Recursively substitute environment variables in objects, arrays, and strings
export function substituteEnvVars<T>(value: T): T {
	if (value === null || value === undefined) {
		return value;
	}

	if (typeof value === 'string') {
		return expandEnvVar(value) as T;
	}

	if (Array.isArray(value)) {
		return value.map((item: unknown) => substituteEnvVars(item)) as T;
	}

	if (typeof value === 'object') {
		const result: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(value)) {
			// Skip __proto__ to prevent prototype pollution when parsing user JSON
			if (key === '__proto__') continue;
			result[key] = substituteEnvVars(val);
		}

		return result as T;
	}

	return value;
}
