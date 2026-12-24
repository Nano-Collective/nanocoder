import test from 'ava';
import {
	convertDocumentToMarkdown,
	convertDocxToMarkdown,
	convertHtmlToMarkdown,
	convertPdfToMarkdown,
} from '@/utils/document-converter';
import {withPreservedProcess} from '@/utils/preserve-process';
import {buildMinimalPdf} from '@/test-utils/minimal-pdf';

test('convertHtmlToMarkdown renders GitHub-flavoured markdown with metadata', async t => {
	const html = `<!doctype html>
<html lang="en">
<head>
	<title>Example page</title>
	<meta name="description" content="A short description">
	<link rel="canonical" href="/canonical">
</head>
<body>
	<main>
		<h1>Title</h1>
		<p>Some <strong>bold</strong> text with a <a href="/guide">link</a>.</p>
		<ul><li>one</li><li>two</li></ul>
		<pre><code class="language-js">const answer = 42;</code></pre>
		<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
	</main>
</body>
</html>`;

	const markdown = await withPreservedProcess(() =>
		convertHtmlToMarkdown(html, {baseUrl: 'https://example.test/docs/page'}),
	);

	t.regex(markdown, /^---\n/);
	t.regex(markdown, /title: Example page/);
	t.regex(markdown, /excerpt: A short description/);
	t.regex(markdown, /canonicalUrl: "https:\/\/example\.test\/canonical"/);
	t.regex(markdown, /wordCount: \d+/);
	t.regex(markdown, /readingTime: \d+/);
	t.regex(markdown, /Title/);
	t.regex(markdown, /\*\*bold\*\*/);
	t.regex(markdown, /\[link\]\(https:\/\/example\.test\/guide\)/);
	t.regex(markdown, /```js\nconst answer = 42;\n```/);
	t.regex(markdown, /\| A \| B \|/);
});

test('convertHtmlToMarkdown survives deeply nested markup and lone surrogates', async t => {
	const nested = `${'<div>'.repeat(100)}<p>deep content</p>${'</div>'.repeat(100)}`;
	const malformed = `<p>${'\uD800'.repeat(200)}still here</p>`;

	for (const html of [nested, malformed]) {
		const markdown = await withPreservedProcess(() =>
			convertHtmlToMarkdown(html),
		);
		t.true(markdown.length > 0);
	}
});

test('convertHtmlToMarkdown resolves image URLs against the page URL', async t => {
	const markdown = await withPreservedProcess(() =>
		convertHtmlToMarkdown(
			'<p><img src="diagram.png" alt="Architecture"></p>',
			{baseUrl: 'https://example.test/docs/guide.html'},
		),
	);
	t.regex(
		markdown,
		/!\[Architecture\]\(https:\/\/example\.test\/docs\/diagram\.png\)/,
	);
});

test('convertPdfToMarkdown extracts document text', async t => {
	const markdown = await convertPdfToMarkdown(buildMinimalPdf('Hello World'));
	t.regex(markdown, /Hello World/);
	t.regex(markdown, /wordCount: \d+/);
});

test('convertDocumentToMarkdown reads a DOCX document', async t => {
	const markdown = await convertDocxToMarkdown(buildMinimalDocx('Hello DOCX'));
	t.regex(markdown, /Hello DOCX/);
});

test('convertDocumentToMarkdown rejects unsupported binary formats', async t => {
	await t.throwsAsync(
		convertDocumentToMarkdown(Buffer.from('not a document')),
		{message: /Unsupported binary format/},
	);
});

test('convertDocumentToMarkdown detects PDF and DOCX signatures', async t => {
	const pdf = await convertDocumentToMarkdown(buildMinimalPdf('Detected PDF'));
	t.regex(pdf, /Detected PDF/);
	const docx = await convertDocumentToMarkdown(buildMinimalDocx('Detected DOCX'));
	t.regex(docx, /Detected DOCX/);
});

function buildMinimalDocx(text: string): Buffer {
	const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
	<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
	<Default Extension="xml" ContentType="application/xml"/>
	<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
	const relationships = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
	<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
	const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
	<w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body>
</w:document>`;

	return buildZip([
		{name: '[Content_Types].xml', data: Buffer.from(contentTypes)},
		{name: '_rels/.rels', data: Buffer.from(relationships)},
		{name: 'word/document.xml', data: Buffer.from(document)},
	]);
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let index = 0; index < 256; index++) {
		let value = index;
		for (let bit = 0; bit < 8; bit++) {
			value =
				value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		}
		table[index] = value >>> 0;
	}
	return table;
})();

function crc32(data: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files: Array<{name: string; data: Buffer}>): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;

	for (const file of files) {
		const name = Buffer.from(file.name);
		const crc = crc32(file.data);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(file.data.length, 18);
		local.writeUInt32LE(file.data.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		localParts.push(local, name, file.data);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(file.data.length, 20);
		central.writeUInt32LE(file.data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);
		centralParts.push(central, name);

		offset += local.length + name.length + file.data.length;
	}

	const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(0, 4);
	end.writeUInt16LE(0, 6);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(centralSize, 12);
	end.writeUInt32LE(offset, 16);
	end.writeUInt16LE(0, 20);

	return Buffer.concat([...localParts, ...centralParts, end]);
}
