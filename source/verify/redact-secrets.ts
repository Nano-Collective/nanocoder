/**
 * Best-effort secret redaction for text the harness posts publicly.
 *
 * The CI investigator and PR reviewer write their output from
 * attacker-controllable input (CI logs, PR diffs). A prompt injection, or an
 * honest quote of a leaked log line, could carry a credential into a PR
 * comment. This pass masks the common token shapes plus the literal values
 * of secret-looking variables in this process's environment. It is a safety
 * net, not a guarantee: anything it does not recognise passes through.
 */

export const REDACTED = '[REDACTED]';

const SECRET_PATTERNS: readonly RegExp[] = [
	// PEM private key blocks (RSA, EC, OPENSSH, PGP, plain).
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
	// GitHub tokens: classic/OAuth/app/refresh, and fine-grained PATs.
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
	// OpenAI / Anthropic style keys (sk-..., sk-ant-..., sk-proj-...).
	/\bsk-[A-Za-z0-9_-]{16,}/g,
	// AWS access key ids.
	/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
	// Slack bot/user/app tokens.
	/\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
	// Google API keys: AIza plus exactly 35 key characters.
	/\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
	// GitLab personal, deploy, runner, trigger and service-account tokens.
	/\bgl(?:pat|dt|rt|ptt|soat)-[0-9A-Za-z_-]{20,}/g,
	// Stripe secret and restricted keys, live and test.
	/\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/g,
	// JWTs: base64url header and payload that both decode to a JSON object
	// (`{"` encodes as `eyJ`), plus a signature.
	/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	// HTTP Authorization header. Keep the scheme so the log stays readable.
	// Use horizontal whitespace only so a line break cannot make a bare
	// "Bearer" at EOL mask the start of the next line. Require a non-letter in
	// the token so prose like "Bearer authentication scheme" is left alone;
	// drop the i flag for the same reason.
	/(?<=Bearer[ \t])(?=[A-Za-z0-9._~+\/=-]{0,15}[0-9._~+\/=-])[A-Za-z0-9._~+\/=-]{16,}/g,
	// npm and Hugging Face access tokens.
	/\bnpm_[A-Za-z0-9]{20,}\b/g,
	/\bhf_[A-Za-z0-9]{20,}\b/g,
	// AWS secret access key: 40 base64-ish characters after the field name.
	/(?<=aws_secret_access_key\s*[:=]\s*)[A-Za-z0-9\/+=]{40}(?![A-Za-z0-9\/+=])/gi,
	// Azure Storage account key: long base64 value after the field name.
	/(?<=AccountKey\s*[:=]\s*)[A-Za-z0-9\/+=]{40,}/gi,
	// Password component of a URL credentials block (scheme://user:pass@host).
	// Keeps the scheme, user and host; masks only the password. The password may
	// itself contain @ or /, so consume greedily up to the last @ that is
	// followed by a host and end-of-authority (port, path, query, fragment or
	// whitespace). Non-whitespace only, so one log line cannot mask the next,
	// and bounded so a long line without spaces cannot make the scan quadratic.
	// The user may be empty (redis://:pw@host). A port followed by a path
	// (host:443/@scope/pkg) is not a password.
	/(?<=:\/\/[^:@\s\/]*:)(?!\d+(?:[\/?#]|$))[^\s]{1,256}(?=@[^\s@\/]+(?::\d+)?(?:[\/?#]|\s|$))/g,
	// Twilio API key (SK + 32 hex) and SendGrid API key (SG.<id>.<secret>).
	/\bSK[0-9a-f]{32}\b/g,
	/\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

// The original short list is a substring match; the additions are anchored to
// word boundaries so ordinary names such as PASSAGE are not treated as secrets.
// TOKEN/KEY/SECRET/PASSWORD keep their historical substring behaviour.
// PWD and AUTH are deliberately absent: PWD is the current directory in every
// shell (masking it breaks file paths in reports), and AUTH matches values like
// AUTH_URL that are not secrets.
const SECRET_ENV_NAME =
	/TOKEN|KEY|SECRET|PASSWORD|(?:^|_)(?:PASS|CREDENTIAL)(?:_|$)/i;
const MIN_ENV_SECRET_LENGTH = 8;

/**
 * Values of env vars whose names look secret, plus any extra literal values
 * the caller already knows are secret, longest first so a value that contains
 * another is masked whole.
 */
function secretLiteralValues(
	env: NodeJS.ProcessEnv,
	extraValues: readonly string[],
): string[] {
	const values = new Set<string>();
	for (const [name, value] of Object.entries(env)) {
		if (!value || value.length < MIN_ENV_SECRET_LENGTH) continue;
		if (!SECRET_ENV_NAME.test(name)) continue;
		values.add(value);
	}
	for (const value of extraValues) {
		if (value.length >= MIN_ENV_SECRET_LENGTH) values.add(value);
	}
	return [...values].sort((a, b) => b.length - a.length);
}

/**
 * `extraValues` are masked literally, alongside the secret-looking env values,
 * for secrets that do not live in the environment (for example an API key
 * written straight into agents.config.json). Values shorter than 8 characters
 * are ignored, as for env values, so a short one cannot mask ordinary text.
 */
export function redactSecrets(
	text: string,
	env: NodeJS.ProcessEnv = process.env,
	extraValues: readonly string[] = [],
): string {
	let result = text;
	for (const value of secretLiteralValues(env, extraValues)) {
		result = result.replaceAll(value, REDACTED);
	}
	for (const pattern of SECRET_PATTERNS) {
		result = result.replace(pattern, REDACTED);
	}
	return result;
}
