/**
 * HTML/PDF/DOCX to Markdown conversion for `fetch_url` and document reads.
 *
 * This replaces `@nanocollective/get-md`, whose `cheerio` dependency brings
 * `domutils@3` and `parse5@7`, both with open advisories. The pipeline here
 * uses maintained, advisory-free packages and produces the same markdown
 * shape callers expect: readability-extracted content, GitHub-flavoured
 * Turndown markdown and YAML front matter with page metadata.
 */
import {Readability} from '@mozilla/readability';
import {Window} from 'happy-dom-without-node';
import mammoth from 'mammoth';
import {PDFParse} from 'pdf-parse';
import TurndownService from 'turndown';
import {gfm} from 'turndown-plugin-gfm';

export interface HtmlConversionOptions {
	baseUrl?: string;
}

interface DocumentMetadata {
	title?: string;
	author?: string;
	excerpt?: string;
	siteName?: string;
	publishedTime?: string;
	language?: string;
	canonicalUrl?: string;
	wordCount?: number;
	readingTime?: number;
}

function resolveUrl(baseUrl: string | undefined, value: string): string {
	if (!baseUrl) {
		return value;
	}
	try {
		return new URL(value, baseUrl).href;
	} catch {
		return value;
	}
}

function metaContent(
	document: {
		querySelector(
			selector: string,
		): {getAttribute(name: string): string | null} | null;
	},
	selector: string,
): string | undefined {
	const value = document.querySelector(selector)?.getAttribute('content');
	return value?.trim() || undefined;
}

function textOf(
	document: {
		querySelector(selector: string): {textContent: string | null} | null;
	},
	selector: string,
): string | undefined {
	return document.querySelector(selector)?.textContent?.trim() || undefined;
}

function extractMetadata(
	document: {
		querySelector(selector: string): {
			textContent: string | null;
			getAttribute(name: string): string | null;
		} | null;
	},
	baseUrl: string | undefined,
): DocumentMetadata {
	const title =
		metaContent(document, 'meta[property="og:title"]') ??
		metaContent(document, 'meta[name="twitter:title"]') ??
		textOf(document, 'title') ??
		textOf(document, 'h1');

	const author =
		metaContent(document, 'meta[name="author"]') ??
		metaContent(document, 'meta[property="article:author"]') ??
		textOf(document, '[rel="author"]') ??
		textOf(document, '.author, .byline, .author-name');

	const excerpt =
		metaContent(document, 'meta[property="og:description"]') ??
		metaContent(document, 'meta[name="description"]') ??
		metaContent(document, 'meta[name="twitter:description"]');

	const siteName =
		metaContent(document, 'meta[property="og:site_name"]') ??
		metaContent(document, 'meta[name="application-name"]');

	const publishedTime =
		metaContent(document, 'meta[property="article:published_time"]') ??
		document
			.querySelector('time[datetime]')
			?.getAttribute('datetime')
			?.trim() ??
		metaContent(document, 'meta[itemprop="datePublished"]');

	const language =
		document.querySelector('html')?.getAttribute('lang')?.trim() ??
		metaContent(document, 'meta[http-equiv="content-language"]');

	const canonicalAttr =
		document
			.querySelector('link[rel="canonical"]')
			?.getAttribute('href')
			?.trim() ?? metaContent(document, 'meta[property="og:url"]');
	const canonicalUrl = canonicalAttr
		? resolveUrl(baseUrl, canonicalAttr)
		: baseUrl;

	return {
		title,
		author,
		excerpt,
		siteName,
		publishedTime,
		language,
		canonicalUrl,
	};
}

function extractArticle(
	html: string,
	baseUrl: string | undefined,
): {contentHtml: string; metadata: DocumentMetadata} {
	const window = new Window({url: baseUrl || 'https://example.com'});
	const document = window.document;

	// Readability expects the markup as body content so a leading <title> or
	// <html> wrapper does not become the document title and demote headings.
	// This is the same DOM setup `@nanocollective/get-md` used.
	// nosemgrep: javascript.browser.security.insecure-document-method.insecure-document-method
	document.body.innerHTML = html;

	const metadata = extractMetadata(document, baseUrl);
	let contentHtml = html;

	try {
		const reader = new Readability(
			document as unknown as ConstructorParameters<typeof Readability>[0],
			{charThreshold: 500, keepClasses: true},
		);
		const article = reader.parse();
		if (article?.content?.trim()) {
			contentHtml = article.content;
			metadata.title = article.title?.trim() || metadata.title;
			metadata.author = article.byline?.trim() || metadata.author;
			metadata.excerpt = article.excerpt?.trim() || metadata.excerpt;
			metadata.siteName = article.siteName?.trim() || metadata.siteName;
		}
	} catch {
		// Readability is best-effort; fall back to converting the page as-is.
	}

	return {contentHtml, metadata};
}

function nodeName(node: unknown): string {
	const name = (node as {nodeName?: unknown}).nodeName;
	return typeof name === 'string' ? name.toUpperCase() : '';
}

function attribute(node: unknown, name: string): string | null {
	const getAttribute = (
		node as {getAttribute?: (name: string) => string | null}
	).getAttribute;
	return typeof getAttribute === 'function'
		? getAttribute.call(node, name)
		: null;
}

function createTurndown(baseUrl: string | undefined): TurndownService {
	const turndown = new TurndownService({
		headingStyle: 'atx',
		hr: '---',
		bulletListMarker: '-',
		codeBlockStyle: 'fenced',
		fence: '```',
		emDelimiter: '*',
		strongDelimiter: '**',
		linkStyle: 'inlined',
		linkReferenceStyle: 'full',
	});

	turndown.use(gfm);
	for (const tag of [
		'script',
		'style',
		'noscript',
		'iframe',
		'canvas',
		'svg',
		'form',
		'button',
		'select',
		'textarea',
	]) {
		turndown.remove(tag as unknown as Parameters<TurndownService['remove']>[0]);
	}

	if (baseUrl) {
		turndown.addRule('resolveLinks', {
			filter: node =>
				nodeName(node) === 'A' && Boolean(attribute(node, 'href')),
			replacement: (content, node) => {
				const href = resolveUrl(baseUrl, attribute(node, 'href') ?? '');
				const title = attribute(node, 'title');
				return `[${content}](${href}${title ? ` "${title}"` : ''})`;
			},
		});

		turndown.addRule('resolveImages', {
			filter: node =>
				nodeName(node) === 'IMG' && Boolean(attribute(node, 'src')),
			replacement: (_content, node) => {
				const src = resolveUrl(baseUrl, attribute(node, 'src') ?? '');
				const alt = attribute(node, 'alt') ?? '';
				const title = attribute(node, 'title');
				return `![${alt}](${src}${title ? ` "${title}"` : ''})`;
			},
		});
	}

	return turndown;
}

function normalizeMarkdown(markdown: string): string {
	const normalized = markdown.replace(/\n{3,}/g, '\n\n').trim();
	return normalized ? `${normalized}\n` : '';
}

function markdownWordStats(markdown: string): {
	wordCount: number;
	readingTime: number;
} {
	let contentOnly = markdown;
	if (contentOnly.startsWith('---')) {
		const frontmatterEnd = contentOnly.indexOf('---', 3);
		if (frontmatterEnd !== -1) {
			contentOnly = contentOnly.substring(frontmatterEnd + 3).trim();
		}
	}
	contentOnly = contentOnly
		.replace(/```[\s\S]*?```/g, '')
		.replace(/`[^`]+`/g, '')
		.replace(/https?:\/\/[^\s)]+/g, '')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/!\[([^\]]*)\]\([^)]+\)/g, '');

	const wordCount = contentOnly.trim().split(/\s+/).filter(Boolean).length;
	return {wordCount, readingTime: Math.ceil(wordCount / 250)};
}

function addFrontmatter(markdown: string, metadata: DocumentMetadata): string {
	const yaml = ['---'];
	for (const [key, value] of Object.entries(metadata)) {
		if (value === undefined || value === null || value === '') {
			continue;
		}
		const yamlValue =
			typeof value === 'string' && /[:\n\r]/.test(value)
				? `"${value.replace(/"/g, '\\"')}"`
				: String(value);
		yaml.push(`${key}: ${yamlValue}`);
	}
	yaml.push('---');
	return `${yaml.join('\n')}\n\n${markdown}`;
}

function withWordStats(markdown: string, metadata: DocumentMetadata): string {
	const {wordCount, readingTime} = markdownWordStats(markdown);
	return addFrontmatter(markdown, {
		...metadata,
		wordCount,
		readingTime,
	});
}

const PAGE_MARKER_RE = /^\s*-{2,}\s*\d+\s+of\s+\d+\s*-{2,}\s*$/gim;

function stripPageMarkers(text: string): string {
	return text.replace(PAGE_MARKER_RE, '');
}

function extractPdfMetadata(info: unknown): DocumentMetadata {
	if (!info || typeof info !== 'object') {
		return {};
	}
	const data = info as Record<string, unknown>;
	const readString = (value: unknown): string | undefined =>
		typeof value === 'string' && value.trim() ? value.trim() : undefined;

	const metadata: DocumentMetadata = {};
	const title = readString(data.Title);
	if (title) metadata.title = title;
	const author = readString(data.Author);
	if (author) metadata.author = author;

	const rawDate = readString(data.CreationDate);
	if (rawDate) {
		const match = rawDate.match(
			/D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/,
		);
		if (match) {
			const [
				,
				year,
				month = '01',
				day = '01',
				hour = '00',
				min = '00',
				sec = '00',
			] = match;
			const date = new Date(
				Date.UTC(
					Number(year),
					Number(month) - 1,
					Number(day),
					Number(hour),
					Number(min),
					Number(sec),
				),
			);
			if (!Number.isNaN(date.getTime())) {
				metadata.publishedTime = date.toISOString();
			}
		}
	}

	return metadata;
}

export async function convertHtmlToMarkdown(
	html: string,
	options: HtmlConversionOptions = {},
): Promise<string> {
	const {contentHtml, metadata} = extractArticle(html, options.baseUrl);
	const turndown = createTurndown(options.baseUrl);
	const markdown = normalizeMarkdown(turndown.turndown(contentHtml));
	if (!markdown) {
		return '';
	}
	return withWordStats(markdown, metadata);
}

export async function convertPdfToMarkdown(input: Uint8Array): Promise<string> {
	const parser = new PDFParse({data: Buffer.from(input)});
	let text: string;
	let metadata: DocumentMetadata = {};

	try {
		const result = await parser.getText();
		const pages = Array.isArray(result.pages)
			? result.pages.map(page => page.text ?? '')
			: [result.text ?? ''];
		text = pages.map(stripPageMarkers).join('\n').trim();

		try {
			const info = await parser.getInfo();
			metadata = extractPdfMetadata((info as {info?: unknown})?.info);
		} catch {
			// Document metadata is optional.
		}
	} catch (error) {
		throw new Error(
			`Failed to parse PDF: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	if (!text) {
		return '';
	}
	const markdown = normalizeMarkdown(text);
	return withWordStats(markdown, metadata);
}

export async function convertDocxToMarkdown(
	input: Uint8Array,
): Promise<string> {
	let html: string;
	try {
		const result = await mammoth.convertToHtml({
			buffer: Buffer.from(input),
		});
		html = result.value;
	} catch (error) {
		throw new Error(
			`Failed to parse DOCX: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const turndown = createTurndown(undefined);
	const markdown = normalizeMarkdown(turndown.turndown(html));
	if (!markdown) {
		return '';
	}
	return withWordStats(markdown, {});
}

export async function convertDocumentToMarkdown(
	buffer: Buffer | Uint8Array,
): Promise<string> {
	const bytes = Buffer.from(buffer);
	if (bytes.subarray(0, 4).toString() === '%PDF') {
		return convertPdfToMarkdown(bytes);
	}
	if (bytes.subarray(0, 2).toString('latin1') === 'PK') {
		return convertDocxToMarkdown(bytes);
	}
	throw new Error(
		'Unsupported binary format: expected a PDF (%PDF) or DOCX (ZIP) buffer.',
	);
}
