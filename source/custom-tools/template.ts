/**
 * Mustache-flavoured template rendering for custom tool script bodies.
 *
 * Supported syntax:
 *   {{ name }}                — shell-quoted substitution of `args[name]`
 *   {{# name }}…{{/ name }}   — section: included only when `args[name]` is
 *                                truthy. Inside the section, `{{ name }}`
 *                                expands to the (still shell-quoted) value.
 *   {{^ name }}…{{/ name }}   — inverted section: included only when
 *                                `args[name]` is falsy/empty (the complement
 *                                of `{{# name }}`).
 *
 * Scalar values are passed through the quote function for the selected shell.
 * Arrays are joined into a single space-separated string with each element
 * individually quoted.
 */

import {expandSections} from '@/utils/template-sections';

/**
 * Wrap a string in POSIX-safe single quotes.
 *
 * The only character that can't appear inside single-quoted strings is
 * another single quote, so we close the quote, escape it, and reopen.
 *
 *   "  ;rm -rf /;  "  →  "'  ;rm -rf /;  '"
 *   "it's a test"     →  "'it'\\''s a test'"
 */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wrap a string in cmd.exe-safe double quotes.
 *
 * Percent expansion cannot be escaped reliably in a command string, and
 * newlines would introduce another command. Reject those values instead of
 * silently changing them. Other cmd metacharacters stay literal inside the
 * surrounding double quotes.
 *
 * The program's argument parser reads backslashes that come right before a
 * quote as escapes, so `"C:\dir\"` would swallow its closing quote and merge
 * with the next argument. Those backslash runs are doubled; backslashes
 * anywhere else are literal and stay as they are.
 */
export function cmdQuote(value: string): string {
	if (/[\0%\r\n]/.test(value)) {
		throw new Error(
			'cmd.exe arguments cannot contain percent signs, carriage returns, newlines, or null bytes',
		);
	}
	// One pass that counts backslashes, so a long run of them stays linear.
	let escaped = '';
	let slashes = 0;
	for (const ch of value) {
		if (ch === '\\') {
			slashes++;
			continue;
		}
		escaped +=
			ch === '"' ? '\\'.repeat(slashes * 2) + '""' : '\\'.repeat(slashes) + ch;
		slashes = 0;
	}
	escaped += '\\'.repeat(slashes * 2);
	return `"${escaped}"`;
}

/**
 * Render an argument value as a shell-safe token (or token list, for arrays).
 */
export function renderValue(
	value: unknown,
	quote: (value: string) => string = shellQuote,
): string {
	if (value === null || value === undefined) return '';
	if (Array.isArray(value)) {
		return value.map(v => quote(stringify(v))).join(' ');
	}
	return quote(stringify(value));
}

function stringify(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean')
		return String(value);
	return JSON.stringify(value);
}

/**
 * Whether an argument should activate a `{{# name }}…{{/ name }}` section.
 * Empty strings, empty arrays, zero, false, null, and undefined are all
 * treated as "not provided".
 */
function isTruthyArg(value: unknown): boolean {
	if (value === null || value === undefined) return false;
	if (typeof value === 'string') return value.length > 0;
	if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
	if (typeof value === 'boolean') return value;
	if (Array.isArray(value)) return value.length > 0;
	return true;
}

/**
 * Render a template body against a bag of arguments.
 *
 * Sections are expanded first (recursively), then plain substitutions. This
 * lets section bodies contain `{{ name }}` references to the gating var.
 */
export function renderBody(
	body: string,
	args: Record<string, unknown>,
	quote: (value: string) => string = shellQuote,
): string {
	const afterSections = expandSections(body, name => isTruthyArg(args[name]));
	return expandSubstitutions(afterSections, args, quote);
}

// ---------------------------------------------------------------------------
// Placeholder context check
//
// A substituted value is safe only where the shell reads the quoting we add.
// Put a placeholder inside "…" and our single quotes become literal while
// $(…) in the value still runs; inside '…' our quotes close the author's and
// the value lands unquoted; in a comment or here-document a newline in the
// value starts a new command. Rendering can't fix those from the inside, so
// a body that puts a placeholder there is rejected when the tool loads.
// ---------------------------------------------------------------------------

type BodyToken =
	| {kind: 'char'; c: string}
	| {kind: 'value'; name: string}
	| {kind: 'section'; sigil: '#' | '^' | '/'; name: string};

const TOKEN_RE = /\{\{\s*([#^/]?)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}|[\s\S]/g;

function tokenizeBody(body: string): BodyToken[] {
	const tokens: BodyToken[] = [];
	for (const match of body.matchAll(TOKEN_RE)) {
		const name = match[2];
		if (name === undefined) {
			tokens.push({kind: 'char', c: match[0]});
		} else if (match[1]) {
			tokens.push({
				kind: 'section',
				sigil: match[1] as '#' | '^' | '/',
				name,
			});
		} else {
			tokens.push({kind: 'value', name});
		}
	}
	return tokens;
}

/** Characters after which a `#` starts a POSIX comment. */
const WORD_BREAK = /[\s;&|()<>]/;

/**
 * One level of POSIX quoting. `code` is shell code (the top level, `$(...)`
 * or a backtick substitution, ended by `end`); `depth` counts nested parens
 * in code and braces in `${...}`. `arithmetic` also covers `[[ ... ]]`.
 */
interface PosixFrame {
	kind: 'code' | 'single' | 'ansi' | 'double' | 'param' | 'arithmetic';
	end?: ')' | '`' | '))' | ']' | ']]';
	depth: number;
}

const POSIX_REASON: Record<string, string> = {
	single:
		"is inside a '...' string, so the value's own quotes close it and the value ends up unquoted",
	ansi: "is inside a $'...' string, so the value's own quotes close it and the value ends up unquoted",
	double:
		'is inside a "..." string, where the quotes added around the value are literal and $(...) or backticks in the value still run',
	param:
		'is inside a ${...} expansion, where the quotes added around the value are not reliable',
	comment:
		'is inside a # comment, where a newline in the value would end the comment and run the rest',
	heredoc:
		'is inside a here-document, where $(...) in the value runs and a line in the value can end the document early',
	backslash:
		'follows a backslash, which escapes the opening quote added around the value',
	dollar: "follows a $, which turns the value's quoting into $'...' escapes",
	arithmetic:
		'is inside an arithmetic expression or [[ ]] test, where an array subscript like a[$(cmd)] still runs a command even though the value is quoted',
};

// Where the shell reads the next word as a command name.
const COMMAND_START =
	'(?:^|[\\n;|&(`{!]|\\b(?:then|do|else|elif|if|while|until|builtin|command|time)\\s)[ \\t]*';
const LET_ARGS = new RegExp(`${COMMAND_START}let\\s([^;\\n|&]*)`, 'g');
const INTEGER_DECLARATION = new RegExp(
	`${COMMAND_START}(?:(?:declare|typeset|local|export|readonly)\\s(?:[^;\\n|&]*\\s)?-\\w*i\\w*|integer)\\s([^;\\n|&]*)`,
	'g',
);
const SUBSCRIPT_ASSIGNMENT = new RegExp(
	`${COMMAND_START}[A-Za-z_]\\w*\\[([^\\]\\n]*)\\]\\+?=`,
	'g',
);

/**
 * Commands that evaluate their words as arithmetic without the `$(( ))` the
 * main scan looks for: `let`, an assignment to an integer variable, and an
 * array subscript. Returns the first placeholder in one. Works on the body as
 * text, each placeholder standing in as `\0name\0`.
 */
function arithmeticCommandName(tokens: BodyToken[]): string | undefined {
	const text = tokens
		.map(token => {
			if (token.kind === 'char') return token.c;
			return token.kind === 'value' ? `\0${token.name}\0` : '';
		})
		.join('');
	const nameIn = (words = '') => words.split('\0')[1];

	for (const pattern of [LET_ARGS, INTEGER_DECLARATION, SUBSCRIPT_ASSIGNMENT]) {
		for (const match of text.matchAll(pattern)) {
			const name = nameIn(match[1]);
			if (name) return name;
		}
	}
	// `declare -i n` makes every later `n=...` arithmetic too.
	for (const match of text.matchAll(INTEGER_DECLARATION)) {
		for (const variable of (match[1] ?? '').match(/[A-Za-z_]\w*/g) ?? []) {
			// `variable` is a shell identifier, so it holds no regex syntax.
			// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
			const assignment = new RegExp(
				`(?:^|[\\s;|&(\`])${variable}\\+?=([^\\s;|&]*)`,
				'g',
			);
			for (const assigned of text.matchAll(assignment)) {
				const name = nameIn(assigned[1]);
				if (name) return name;
			}
		}
	}
	return undefined;
}

function posixProblem(tokens: BodyToken[]): string | undefined {
	const evaluated = arithmeticCommandName(tokens);
	const stack: PosixFrame[] = [{kind: 'code', depth: 0}];
	const sections: Array<{name: string; signature: string}> = [];
	const pendingHeredocs: Array<{delimiter: string; stripTabs: boolean}> = [];
	let prev = '\n';
	let i = 0;

	const top = () => stack[stack.length - 1] as PosixFrame;
	const signature = () => stack.map(frame => frame.kind).join('>');
	const charAt = (index: number) => {
		const token = tokens[index];
		return token?.kind === 'char' ? token.c : undefined;
	};
	// `$(( … ))`, `$[ … ]`, `(( … ))` and `[[ … ]]` evaluate what they contain:
	// an array subscript such as `a[$(cmd)]` runs `cmd` even though the value
	// would otherwise be quoted, so a placeholder anywhere inside one is
	// rejected. Returns how many characters open one here, having entered it.
	const enterArithmetic = (onlyDollar: boolean): number => {
		const at = (length: number) =>
			Array.from({length}, (_, offset) => charAt(i + offset) ?? '').join('');
		let end: PosixFrame['end'];
		if (at(3) === '$((') end = '))';
		else if (at(2) === '$[') end = ']';
		else if (!onlyDollar && WORD_BREAK.test(prev)) {
			if (at(2) === '((') end = '))';
			else if (/^\[\[\s/.test(at(3))) end = ']]';
		}
		if (!end) return 0;
		stack.push({kind: 'arithmetic', end, depth: 0});
		return end === '))' && charAt(i) === '$' ? 3 : 2;
	};

	const fail = (name: string, reason: string) => {
		const base = `Placeholder {{ ${name} }} ${POSIX_REASON[reason]}.`;
		if (reason === 'arithmetic') {
			return `${base} Assign the value to a variable first (${name}={{ ${name} }}), validate it is a plain number, then use "$${name}" inside the expression.`;
		}
		return `${base} Values are already quoted for the shell, so don't wrap a placeholder in quotes. Use it bare, or assign it first (${name}={{ ${name} }}) and use "$${name}".`;
	};

	if (evaluated) return fail(evaluated, 'arithmetic');

	// Skip the bodies of here-documents that start on the line just ended.
	const skipHeredocs = (): string | undefined => {
		while (pendingHeredocs.length > 0) {
			const {delimiter, stripTabs} = pendingHeredocs.shift() as {
				delimiter: string;
				stripTabs: boolean;
			};
			for (;;) {
				if (i >= tokens.length) return undefined;
				let line = '';
				while (i < tokens.length && charAt(i) !== '\n') {
					const token = tokens[i] as BodyToken;
					if (token.kind === 'value') return fail(token.name, 'heredoc');
					if (token.kind === 'char') line += token.c;
					i++;
				}
				i++; // the newline
				const text = stripTabs ? line.replace(/^\t+/, '') : line;
				if (text === delimiter) break;
			}
		}
		return undefined;
	};

	while (i < tokens.length) {
		const token = tokens[i] as BodyToken;
		const frame = top();

		if (token.kind === 'section') {
			if (token.sigil === '/') {
				const open = sections.pop();
				if (open && open.signature !== signature()) {
					return `Section {{# ${open.name} }}...{{/ ${open.name} }} opens and closes in different quoting contexts, so including or leaving it out changes how the rest of the body is quoted. Keep quotes balanced inside a section.`;
				}
			} else {
				sections.push({name: token.name, signature: signature()});
			}
			i++;
			continue;
		}

		if (token.kind === 'value') {
			if (stack.some(({kind}) => kind === 'arithmetic')) {
				return fail(token.name, 'arithmetic');
			}
			if (frame.kind !== 'code') return fail(token.name, frame.kind);
			if (prev === '$') return fail(token.name, 'dollar');
			prev = "'";
			i++;
			continue;
		}

		const c = token.c;
		const next = charAt(i + 1);
		const escaped = tokens[i + 1];
		if (c === '\\' && frame.kind !== 'single' && escaped?.kind === 'value') {
			return fail(
				escaped.name,
				frame.kind === 'code' ? 'backslash' : frame.kind,
			);
		}

		if (frame.kind === 'single') {
			if (c === "'") stack.pop();
		} else if (frame.kind === 'ansi') {
			if (c === '\\') i++;
			else if (c === "'") stack.pop();
		} else if (frame.kind === 'param') {
			if (c === '{') frame.depth++;
			else if (c === '}' && frame.depth-- === 0) stack.pop();
		} else if (frame.kind === 'double') {
			const opened = enterArithmetic(true);
			if (opened > 0) {
				i += opened;
				prev = '(';
				continue;
			}
			if (c === '\\') {
				i++;
			} else if (c === '"') {
				stack.pop();
			} else if (c === '`') {
				stack.push({kind: 'code', end: '`', depth: 0});
			} else if (c === '$' && next === '(') {
				stack.push({kind: 'code', end: ')', depth: 0});
				i++;
			} else if (c === '$' && next === '{') {
				stack.push({kind: 'param', depth: 0});
				i++;
			}
		} else {
			// Shell code: top level, $(...) or `...`.
			if (c === '\\') {
				i += 2;
				prev = 'x';
				continue;
			}
			if (frame.kind === 'arithmetic') {
				const {end = ''} = frame;
				if (end === ']]') {
					// Only as a word of its own: `[[:space:]]` in a pattern isn't it.
					if (c === ']' && next === ']' && WORD_BREAK.test(prev)) {
						stack.pop();
						i += 2;
						prev = ']';
						continue;
					}
				} else if (c === (end === ']' ? '[' : '(')) {
					frame.depth++;
				} else if (c === end[0]) {
					if (frame.depth > 0) {
						frame.depth--;
					} else if (end === ']' || next === ')') {
						stack.pop();
						i += end.length;
						prev = c;
						continue;
					}
				}
			}
			const opened = enterArithmetic(frame.kind === 'arithmetic');
			if (opened > 0) {
				i += opened;
				prev = '(';
				continue;
			}
			if (c === "'") {
				stack.push({kind: prev === '$' ? 'ansi' : 'single', depth: 0});
			} else if (c === '"') {
				stack.push({kind: 'double', depth: 0});
			} else if (c === '`') {
				if (frame.end === '`') stack.pop();
				else stack.push({kind: 'code', end: '`', depth: 0});
			} else if (c === '$' && next === '(') {
				stack.push({kind: 'code', end: ')', depth: 0});
				i += 2;
				prev = '(';
				continue;
			} else if (c === '$' && next === '{') {
				stack.push({kind: 'param', depth: 0});
				i += 2;
				prev = '{';
				continue;
			} else if (frame.kind === 'arithmetic') {
				// No subshells, comments or here-documents in here.
			} else if (c === '(') {
				frame.depth++;
			} else if (c === ')') {
				if (frame.depth > 0) frame.depth--;
				else if (frame.end === ')') stack.pop();
			} else if (c === '#' && WORD_BREAK.test(prev)) {
				while (i < tokens.length && charAt(i) !== '\n') {
					const inComment = tokens[i] as BodyToken;
					if (inComment.kind === 'value') {
						return fail(inComment.name, 'comment');
					}
					i++;
				}
				continue;
			} else if (
				c === '<' &&
				next === '<' &&
				prev !== '<' &&
				charAt(i + 2) !== '<'
			) {
				i += 2;
				const stripTabs = charAt(i) === '-';
				if (stripTabs) i++;
				while (charAt(i) === ' ' || charAt(i) === '\t') i++;
				let delimiter = '';
				while (i < tokens.length) {
					const part = tokens[i] as BodyToken;
					if (part.kind === 'value') return fail(part.name, 'heredoc');
					if (part.kind !== 'char' || /[\s;&|()<>]/.test(part.c)) break;
					if (part.c !== "'" && part.c !== '"' && part.c !== '\\') {
						delimiter += part.c;
					}
					i++;
				}
				if (delimiter) pendingHeredocs.push({delimiter, stripTabs});
				prev = 'x';
				continue;
			} else if (c === '\n' && pendingHeredocs.length > 0) {
				i++;
				prev = '\n';
				const problem = skipHeredocs();
				if (problem) return problem;
				continue;
			}
		}

		prev = c;
		i++;
	}

	return undefined;
}

function cmdProblem(tokens: BodyToken[]): string | undefined {
	let quoted = false;
	const sections: Array<{name: string; quoted: boolean}> = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] as BodyToken;
		if (token.kind === 'section') {
			if (token.sigil !== '/') {
				sections.push({name: token.name, quoted});
				continue;
			}
			const open = sections.pop();
			if (open && open.quoted !== quoted) {
				return `Section {{# ${open.name} }}...{{/ ${open.name} }} opens and closes in different quoting contexts, so including or leaving it out changes how the rest of the body is quoted. Keep quotes balanced inside a section.`;
			}
			continue;
		}
		if (token.kind === 'value') {
			if (quoted) {
				return `Placeholder {{ ${token.name} }} is inside a "..." string, where the quotes added around the value close it and the value ends up unquoted. Values are already quoted for cmd.exe, so use the placeholder bare.`;
			}
			continue;
		}
		if (token.c === '"') {
			quoted = !quoted;
		} else if (token.c === '^' && !quoted) {
			const escaped = tokens[i + 1];
			if (escaped?.kind === 'value') {
				return `Placeholder {{ ${escaped.name} }} follows a ^, which escapes the opening quote added around the value. Use the placeholder bare.`;
			}
			i++;
		}
	}
	return undefined;
}

/**
 * Find a placeholder whose substituted value the shell would not read as one
 * quoted word. Returns a message for the first one, or undefined when every
 * placeholder is safe. `shell` is the dialect the body will run under;
 * `declared`, when given, limits the check to the tool's parameter names.
 */
export function findUnsafePlaceholder(
	body: string,
	shell: 'posix' | 'cmd',
	declared?: readonly string[],
): string | undefined {
	// A placeholder for an undeclared name always renders empty (the handler
	// drops undeclared arguments), so it can't carry a value anywhere.
	const names = declared ? new Set(declared) : undefined;
	const tokens = tokenizeBody(body).filter(
		token => token.kind !== 'value' || !names || names.has(token.name),
	);
	return shell === 'cmd' ? cmdProblem(tokens) : posixProblem(tokens);
}

function expandSubstitutions(
	body: string,
	args: Record<string, unknown>,
	quote: (value: string) => string,
): string {
	return body.replace(
		/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g,
		(_match, name: string) => {
			if (!(name in args)) return '';
			return renderValue(args[name], quote);
		},
	);
}
