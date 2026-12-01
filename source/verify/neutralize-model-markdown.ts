/**
 * Makes model-written text safe to post as a GitHub comment.
 *
 * The reviewer and investigator write from attacker-controllable input, so a
 * prompt injection can make them emit Markdown that GitHub acts on: an image
 * whose URL carries data out (GitHub fetches it when the comment is viewed),
 * raw `<img>` HTML, or `@user` / `@org/team` mentions that notify people.
 * This turns images into plain code-span URLs, escapes the other image forms,
 * and breaks each mention with a zero-width space after the `@`.
 *
 * Code spans and fenced code blocks are left alone: GitHub does not render
 * images, HTML or mentions inside them, and rewriting them would corrupt
 * legitimate code such as `@Injectable()` decorators.
 */

const INLINE_IMAGE =
	/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const IMAGE_OPEN = /!\[/g;
const HTML_IMG = /<img\b/gi;
const MENTION = /(?<![\w@`/.])@(?=[A-Za-z0-9])/g;
const ZERO_WIDTH_SPACE = '​';

/**
 * Code that GitHub renders literally: a backtick fence (closed by a run of at
 * least the same length) starting at a line start, or a single-line code span
 * delimited by single backticks. Anything that does not match is treated as
 * prose, which is the safe default.
 */
const CODE_REGION =
	/^ {0,3}(`{3,})[^\n]*\n[\s\S]*?\n {0,3}\1`*[ \t]*$|(?<!`)`[^`\n]+`(?!`)/gm;

function neutralizeProse(text: string): string {
	return text
		.replace(INLINE_IMAGE, (_match, url: string) => `\`${url.replace(/`/g, '')}\``)
		.replace(IMAGE_OPEN, '!\\[')
		.replace(HTML_IMG, '&lt;img')
		.replace(MENTION, `@${ZERO_WIDTH_SPACE}`);
}

export function neutralizeModelMarkdown(text: string): string {
	let out = '';
	let last = 0;
	for (const match of text.matchAll(CODE_REGION)) {
		const index = match.index ?? 0;
		out += neutralizeProse(text.slice(last, index)) + match[0];
		last = index + match[0].length;
	}
	return out + neutralizeProse(text.slice(last));
}
