import {renderAsteriskEmphasis} from './emphasis.js';

// Strip markdown formatting from text (for width calculations)
export function stripMarkdown(text: string): string {
	let result = text;
	// Remove inline code
	result = result.replace(/`([^`]+)`/g, '$1');
	// Remove bold and italic using the same CommonMark asterisk rules as parseMarkdown
	result = renderAsteriskEmphasis(
		result,
		inner => inner,
		inner => inner,
	);
	// Remove links
	result = result.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
	return result;
}
