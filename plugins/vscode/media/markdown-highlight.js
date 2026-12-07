/**
 * marked configuration for the chat panel: syntax highlighting for fenced code
 * blocks, and rendering that keeps raw HTML, remote images and scripting links
 * in untrusted text inert.
 *
 * marked already turns a still-open fence into `<pre><code class="language-x">`
 * while a reply streams, so this is a set of renderer hooks rather than a
 * streaming special case: every `marked.parse()` in chat-panel.js (streaming
 * text, finished text, thought bubbles, user messages) picks it up.
 * Kept out of chat-panel.js (one big DOM-bound IIFE) so it can be unit tested
 * in Node. Loaded as a plain script after marked and highlight.min.js; see
 * markdown-highlight.spec.ts.
 */
(function (root) {
	'use strict';

	function escapeHtml(text) {
		return text
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	/**
	 * Highlight `code` as `lang`, or escape it as plain text when the language
	 * is not one the bundle knows. While a reply streams, the language is typed
	 * a letter at a time ("p", "py", "pyth"), so an unknown name is the normal
	 * case, not an error. Always returns HTML-safe markup.
	 *
	 * @param {{getLanguage: Function, highlight: Function}|undefined} hljs
	 * @param {string} code
	 * @param {string} lang
	 * @returns {string}
	 */
	function highlightCode(hljs, code, lang) {
		if (hljs && lang && hljs.getLanguage(lang)) {
			try {
				return hljs.highlight(code, {language: lang, ignoreIllegals: true}).value;
			} catch (e) {
				// Fall through to plain text; a highlighter bug must not blank the reply.
			}
		}
		return escapeHtml(code);
	}

	var LINK_SCHEMES = ['http', 'https', 'mailto'];

	/**
	 * Whether `href` may be a link target: relative, or one of LINK_SCHEMES.
	 * Anything with a colon before its first `/` or `?` counts as having a
	 * scheme, and browsers drop whitespace and control characters from URLs,
	 * so obfuscated forms such as `java\tscript:` are rejected as well.
	 *
	 * @param {string} href
	 * @returns {boolean}
	 */
	function isSafeHref(href) {
		var value = String(href || '').replace(/[\u0000-\u0020\u007f]/g, '');
		var scheme = /^([^/?]*):/.exec(value);
		return !scheme || LINK_SCHEMES.indexOf(scheme[1].toLowerCase()) !== -1;
	}

	/**
	 * Inline tokens with every image replaced by its alt text (or URL), for link
	 * text: images render as links, and a link inside a link is invalid HTML.
	 *
	 * @param {Array<object>} tokens
	 * @returns {Array<object>}
	 */
	function imagesAsText(tokens) {
		return (tokens || []).map(function (token) {
			if (token.type === 'image') {
				var label = token.text || token.href;
				return {type: 'text', raw: label, text: label};
			}
			if (!token.tokens) return token;
			return Object.assign({}, token, {tokens: imagesAsText(token.tokens)});
		});
	}

	/**
	 * Configure `marked` for the chat panel. Replies, thoughts and user prompts
	 * are untrusted text that ends up in innerHTML, so raw HTML in them is shown
	 * as text, images become links (nothing is fetched until the user opens
	 * one) and only relative, http(s) and mailto links are kept. When hljs is
	 * available fenced code is highlighted too; the markup matches marked's own
	 * (`<pre><code class="language-x">`), so existing styling and "copy code"
	 * keep working. Does nothing when marked failed to load.
	 *
	 * @param {{use: Function}|undefined} marked
	 * @param {{getLanguage: Function, highlight: Function}|undefined} hljs
	 */
	function configureMarkdown(marked, hljs) {
		if (!marked) return;
		var renderer = {
			html: function (token) {
				// Delegating to the text renderer reuses marked's own escaping.
				var text = this.text({type: 'text', raw: token.raw, text: token.text});
				return token.block ? '<p>' + text.replace(/\n+$/, '') + '</p>\n' : text;
			},
			text: function (token) {
				// marked emits text following an inline <pre>, <code>, <kbd> or
				// <script> tag verbatim. That tag is shown as text now, so what
				// follows it has to be escaped like any other text.
				if (token.escaped && !token.tokens) {
					return this.text({type: 'text', raw: token.raw, text: token.text});
				}
				return false;
			},
			link: function (token) {
				var body = this.parser.parseInline(imagesAsText(token.tokens));
				if (!isSafeHref(token.href)) return body;
				// marked leaves `&` in hrefs unescaped, so the browser would decode
				// an entity such as `&#58;` into a scheme after the check above.
				var out = '<a href="' + escapeHtml(token.href) + '"';
				if (token.title) out += ' title="' + escapeHtml(token.title) + '"';
				return out + '>' + body + '</a>';
			},
			image: function (token) {
				return this.link({
					href: token.href,
					title: token.title,
					tokens: imagesAsText([token]),
				});
			},
		};
		if (hljs) {
			renderer.code = function (token) {
				var lang = (token.lang || '').match(/^\S*/)[0];
				var body = highlightCode(hljs, token.text.replace(/\n$/, ''), lang);
				var cls = lang ? ' class="language-' + escapeHtml(lang) + '"' : '';
				return '<pre><code' + cls + '>' + body + '\n</code></pre>\n';
			};
		}
		marked.use({renderer: renderer});
	}

	root.NanocoderMarkdownHighlight = {
		highlightCode: highlightCode,
		configureMarkdown: configureMarkdown,
	};
})(typeof globalThis !== 'undefined' ? globalThis : this);
