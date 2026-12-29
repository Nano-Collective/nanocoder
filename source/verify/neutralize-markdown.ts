const ZERO_WIDTH_SPACE = '\u200B';

/**
 * Makes model-written text safe to post on GitHub: `@name` stops notifying
 * people, and images stop loading from addresses the reviewed change chose.
 * Both stay readable.
 *
 * Code blocks are not exempt. Deciding what GitHub will treat as code means
 * matching its parser exactly, and text that guesses wrong would notify.
 */
export function neutralizeMarkdown(text: string): string {
	return (
		text
			// GitHub looks for mentions after decoding entities.
			.replace(/&(?:#0*64|#x0*40|commat);/gi, '@')
			.replace(/(?<![A-Za-z0-9])@(?=[A-Za-z0-9])/g, `@${ZERO_WIDTH_SPACE}`)
			.replace(/!(?=\[)/g, `!${ZERO_WIDTH_SPACE}`)
			.replace(
				/<(?=(?:img|image|picture|source|video|audio|svg)\b)/gi,
				`<${ZERO_WIDTH_SPACE}`,
			)
	);
}
