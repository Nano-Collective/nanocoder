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

/**
 * One redaction rule. `replace` is a replacement string or a function, so a
 * rule can keep the part of the match that makes the line readable (the
 * `Bearer` scheme, the name of an assignment) and mask only the credential.
 */
interface RedactionRule {
	pattern: RegExp;
	replace?: string | ((substring: string, ...args: string[]) => string);
}

const SECRET_PATTERNS: readonly RedactionRule[] = [
	// PEM private key blocks (RSA, EC, OPENSSH, PGP, plain).
	{
		pattern:
			/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
	},
	// GitHub tokens: classic/OAuth/app/refresh, and fine-grained PATs.
	{pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g},
	{pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g},
	// OpenAI / Anthropic style keys (sk-..., sk-ant-..., sk-proj-...).
	{pattern: /\bsk-[A-Za-z0-9_-]{16,}/g},
	// AWS access key ids.
	{pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g},
	// Slack bot/user/app tokens.
	{pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g},
	// Google API keys: AIza plus exactly 35 key characters.
	{pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g},
	// GitLab personal, deploy, runner, trigger and service-account tokens.
	{pattern: /\bgl(?:pat|dt|rt|ptt|soat)-[0-9A-Za-z_-]{20,}/g},
	// Stripe secret and restricted keys, live and test.
	{pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/g},
	// JWTs: base64url header and payload that both decode to a JSON object
	// (`{"` encodes as `eyJ`), plus a signature.
	{pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g},
	// npm automation tokens.
	{pattern: /\bnpm_[A-Za-z0-9]{36}\b/g},
	// Hugging Face user access tokens.
	{pattern: /\bhf_[A-Za-z0-9]{30,}\b/g},
	// Twilio API key SIDs: SK followed by exactly 32 hex characters. The word
	// boundary keeps an identifier such as `task<32 hex>` out.
	{pattern: /\bSK[0-9a-fA-F]{32}\b/g},
	// SendGrid API keys: SG.<22>.<43>.
	{pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g},
	// Azure storage account keys: base64, with up to two padding characters.
	// The name is kept because `AccountKey=…` is what identifies the line.
	{
		pattern: /\b(AccountKey\s*=\s*)[A-Za-z0-9+/]{40,}={0,2}/g,
		replace: (_match, name) => `${name}${REDACTED}`,
	},
	// `Authorization: Bearer <token>`. Only the credential is masked, so the
	// line still reads as an auth header. 16 characters is longer than any
	// ordinary word, so prose that merely mentions the scheme is untouched.
	{
		pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
		replace: (_match, scheme) => `${scheme} ${REDACTED}`,
	},
	// `Authorization: Basic <base64 of user:password>`. Tied to the header name
	// because "basic" is an ordinary word.
	{
		pattern:
			/\b(Authorization["']?\s*[:=]\s*["']?Basic)\s+[A-Za-z0-9+/_-]{6,}={0,2}/gi,
		replace: (_match, header) => `${header} ${REDACTED}`,
	},
	// An AWS secret access key written next to its name, with `=` or `:`.
	{
		pattern:
			/\baws_?secret_?access_?key(["']?\s*[:=]\s*["']?)[A-Za-z0-9/+=]{40}\b/gi,
		replace: (_match, separator) =>
			`aws_secret_access_key${separator}${REDACTED}`,
	},
	// The password in a URL that carries credentials, as in
	// `postgres://user:password@host`. The user and host stay readable: that is
	// what makes the leaked line diagnosable without the credential in it. The
	// password runs to the last `@` before the path, since it can hold one.
	{
		pattern: /(?<=\/\/[^\s/:@]*:)[^\s/]+(?=@)/g,
	},
];

// `PASS`, `PASSWD` and `CREDENTIALS` cover `DB_PASS` and `AWS_CREDENTIALS`,
// which the longer words alone miss. They must be a whole part of the name so
// `BYPASS_CACHE` is left alone. `PWD` and `AUTH` count only as the last part of
// a longer name (`DB_PWD`, `NPM_AUTH`): bare `PWD` is the working directory, so
// masking it would hide every absolute path in a report, and `AUTH` anywhere
// would match `GIT_AUTHOR_NAME`. `PGPASS` and `SMTPPASS` have no separator.
export const SECRET_ENV_NAME =
	/TOKEN|KEY|SECRET|PASSWORD|(?:^|_)(?:PASS|PASSWD|CREDENTIALS?)(?:_|$)|_(?:PWD|AUTH)$|(?:PG|SMTP)PASS$/i;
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
	for (const rule of SECRET_PATTERNS) {
		// Split rather than pass a union: `String.replace` has separate
		// overloads for a string and for a replacer function.
		result =
			typeof rule.replace === 'function'
				? result.replace(rule.pattern, rule.replace)
				: result.replace(rule.pattern, rule.replace ?? REDACTED);
	}
	return result;
}
