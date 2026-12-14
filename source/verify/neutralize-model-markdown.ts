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
const HTML_TAG_OPEN = /<(?=[A-Za-z/!?])/g;
const MENTION = /(?<![\w@/.])@(?=[A-Za-z0-9])/g;
// GitHub decodes these to a literal @ and then parses a mention, so they need the same break.
const ENTITY_AT = /&(?:#0*64|#x0*40|commat);/gi;
const ZERO_WIDTH_SPACE = '​';

/**
 * Code that GitHub renders literally: a backtick fence (closed by a run of at
 * least the same length) starting at a line start, or a single-line code span
 * delimited by single backticks. Anything that does not match is treated as
 * prose, which is the safe default.
 */
const CODE_REGION =
	/^ {0,3}(`{3,})[^`\n]*\n[\s\S]*?\n {0,3}\1`*[ \t]*$|(?<![\\`])`[^`\n]+(?<!\\)`(?!`)/gm;

function neutralizeProse(text: string): string {
	return text
		.replace(
			INLINE_IMAGE,
			(_match, url: string) => `\`${url.replace(/`/g, '')}\``,
		)
		.replace(IMAGE_OPEN, '!\\[')
		.replace(HTML_TAG_OPEN, '&lt;')
		.replace(ENTITY_AT, match => `${match}${ZERO_WIDTH_SPACE}`)
		.replace(MENTION, `@${ZERO_WIDTH_SPACE}`);
}

export function neutralizeModelMarkdown(text: string): string {
	// Mask tag openers before looking for code regions. An HTML block disables
	// Markdown fences in GitHub comments, so a fence inside <div>...</div> would
	// otherwise be mistaken for code and leave an active <img> untouched. The
	// replacement is one UTF-16 code unit, preserving offsets into the original.
	const markdownForRegions = text.replace(HTML_TAG_OPEN, '\uE000');
	let out = '';
	let last = 0;
	for (const match of markdownForRegions.matchAll(CODE_REGION)) {
		const index = match.index ?? 0;
		out +=
			neutralizeProse(text.slice(last, index)) +
			text.slice(index, index + match[0].length);
		last = index + match[0].length;
	}
	return out + neutralizeProse(text.slice(last));
}
