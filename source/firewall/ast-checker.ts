import type {FirewallViolation} from '@/types/firewall';

const SOURCE_FILE_PATTERN = /\.[cm]?[jt]sx?$/i;
const TEST_FILE_PATTERN =
	/(?:\.(?:spec|test)|(?:^|[\\/])__tests__[\\/].*)\.[cm]?[jt]sx?$/i;

export function isTestFile(filePath: string): boolean {
	return TEST_FILE_PATTERN.test(filePath);
}

/**
 * Strips comments and string literals across lines while preserving character offsets and line breaks.
 * Processes comments and strings with a single tokenizer pass so that URLs inside strings (e.g. 'http://x')
 * do not treat subsequent code as comments.
 */
function stripCommentsAndStrings(code: string): string {
	let result = '';
	let i = 0;
	const len = code.length;

	while (i < len) {
		const ch = code[i];
		const next = code[i + 1];

		// Single-line comment: // ...
		if (ch === '/' && next === '/') {
			while (i < len && code[i] !== '\n' && code[i] !== '\r') {
				result += ' ';
				i++;
			}
			continue;
		}

		// Multi-line block comment: /* ... */
		if (ch === '/' && next === '*') {
			result += '  ';
			i += 2;
			while (i < len) {
				if (code[i] === '*' && code[i + 1] === '/') {
					result += '  ';
					i += 2;
					break;
				}
				result += code[i] === '\n' ? '\n' : code[i] === '\r' ? '\r' : ' ';
				i++;
			}
			continue;
		}

		// String literals: double quote, single quote, template literal backtick
		if (ch === '"' || ch === "'" || ch === '`') {
			const quote = ch;
			result += ' ';
			i++;
			while (i < len) {
				if (code[i] === '\\') {
					result += '  ';
					i += 2;
					continue;
				}
				// Single and double quotes cannot span across newlines (prevents stray apostrophes e.g. in JSX or regexes from swallowing lines)
				if (quote !== '`' && (code[i] === '\n' || code[i] === '\r')) {
					break;
				}
				if (code[i] === quote) {
					result += ' ';
					i++;
					break;
				}
				result += code[i] === '\n' ? '\n' : code[i] === '\r' ? '\r' : ' ';
				i++;
			}
			continue;
		}

		result += ch;
		i++;
	}

	return result;
}

function stripCommentsOnly(code: string): string {
	return code
		.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\r\n]/g, ' '))
		.replace(/\/\/.*$/gm, match => match.replace(/[^\r\n]/g, ' '));
}

function normalizeWhitespace(str: string): string {
	return str.replace(/\s+/g, ' ').trim();
}

// ============================================================================
// Rule 1: Explicit Any Detection
// ============================================================================

interface AnyOccurrence {
	line: number;
	anchor: string;
	text: string;
}

function extractAnyAnchor(
	line: string,
	matchIndex: number,
	matchText: string,
): string {
	const before = line.slice(0, matchIndex).trim();
	// Check if there is an identifier preceding ': any' or 'as any'
	const idMatch = /([a-zA-Z0-9_$]+)\s*[:=]?\s*$/.exec(before);
	if (idMatch && idMatch[1]) {
		return `${idMatch[1]}:${matchText.trim()}`;
	}
	// Check if there is a variable declaration on this line
	const varMatch = /(?:const|let|var)\s+([a-zA-Z0-9_$]+)/.exec(line);
	if (varMatch && varMatch[1]) {
		return `${varMatch[1]}:${matchText.trim()}`;
	}
	return matchText.trim();
}

function findAnyOccurrencesLexical(code: string): AnyOccurrence[] {
	const cleaned = stripCommentsAndStrings(code);
	const lines = cleaned.split('\n');
	const origLines = code.split('\n');
	const occurrences: AnyOccurrence[] = [];

	const anyPattern =
		/(?::\s*any\b(?!\s*\[)|as\s+any\b(?!\s*\[)|[,<]\s*any\s*[,>]|(?<!\|)\|\s*any\b(?!\s*[[(.])|\bany\s*\[\s*\])/g;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		let match = anyPattern.exec(line);
		while (match !== null) {
			const anchor = extractAnyAnchor(
				origLines[i] ?? '',
				match.index,
				match[0],
			);
			occurrences.push({
				line: i + 1,
				anchor,
				text: match[0],
			});
			match = anyPattern.exec(line);
		}
	}

	return occurrences;
}

/**
 * Detects newly introduced `any` types in TypeScript/JavaScript files.
 * Identifies syntax nodes/anchors rather than raw aggregate counts.
 */
export function detectAnyTypeInjections(
	filePath: string,
	oldContent: string,
	newContent: string,
): FirewallViolation[] {
	if (!SOURCE_FILE_PATTERN.test(filePath) || oldContent.length === 0) {
		return [];
	}

	const oldAnys = findAnyOccurrencesLexical(oldContent);
	const newAnys = findAnyOccurrencesLexical(newContent);

	const oldAnchorCounts = new Map<string, number>();
	for (const a of oldAnys) {
		oldAnchorCounts.set(a.anchor, (oldAnchorCounts.get(a.anchor) || 0) + 1);
	}

	const newAnchorCounts = new Map<string, number>();
	const newlyInjected: AnyOccurrence[] = [];

	for (const a of newAnys) {
		const seen = newAnchorCounts.get(a.anchor) || 0;
		const available = oldAnchorCounts.get(a.anchor) || 0;
		if (seen >= available) {
			newlyInjected.push(a);
		}
		newAnchorCounts.set(a.anchor, seen + 1);
	}

	// If total count did not increase and no net-new identifiers were annotated with 'any',
	// permit the edit (e.g. modifying other expressions on an existing line with 'any').
	if (newAnys.length <= oldAnys.length) {
		const hasNetNewIdentifiers = newlyInjected.some(
			a => !oldAnchorCounts.has(a.anchor),
		);
		if (!hasNetNewIdentifiers) {
			return [];
		}
	}

	if (newlyInjected.length > 0) {
		const lineList = Array.from(new Set(newlyInjected.map(a => a.line))).join(
			', ',
		);
		return [
			{
				rule: 'block_any_types',
				filePath,
				message: `Injected ${newlyInjected.length} explicit 'any' type annotation(s).`,
				details: `Line(s): ${lineList}. Explicit 'any' types degrade type safety and are blocked by firewall.`,
			},
		];
	}

	return [];
}

// ============================================================================
// Rule 2: Deleted Test Block Detection
// ============================================================================

interface TestTitle {
	title: string;
	/** `test.skip`, `it.todo`, `xit`: listed, but it no longer runs. */
	skipped: boolean;
}

function extractTestTitlesLexical(code: string): TestTitle[] {
	const cleaned = stripCommentsOnly(code);
	const titles: TestTitle[] = [];

	// The optional group is the table of `test.each([...])('title', ...)`.
	const testPattern =
		/\b(x?(?:test|it)(?:\.[a-zA-Z0-9_$]+)*)(?:\s*\((?:[^()'"`]|'[^'\n]*'|"[^"\n]*"|\([^()]*\))*\)|\s*`[^`]*`)?\s*\(\s*(['"`])(.*?)\2/g;

	for (const match of cleaned.matchAll(testPattern)) {
		titles.push({
			title: (match[3] ?? '').trim(),
			skipped: /^x|\.(?:skip|todo)\b/.test(match[1] ?? ''),
		});
	}

	return titles;
}

/** Each title in `before` missing from `after`, once per missing copy. */
function missingTitles(before: TestTitle[], after: TestTitle[]): string[] {
	const remaining = new Map<string, number>();
	for (const {title} of after) {
		remaining.set(title, (remaining.get(title) ?? 0) + 1);
	}
	return before
		.filter(({title}) => {
			const left = remaining.get(title) ?? 0;
			remaining.set(title, left - 1);
			return left <= 0;
		})
		.map(({title}) => title);
}

/**
 * Detects deleted and newly skipped test blocks in test files, preserving
 * multiplicity for duplicate titles.
 */
export function detectDeletedTestBlocks(
	filePath: string,
	oldContent: string,
	newContent: string,
): FirewallViolation[] {
	if (!isTestFile(filePath)) {
		return [];
	}

	const oldTitles = extractTestTitlesLexical(oldContent);
	const newTitles = extractTestTitlesLexical(newContent);
	const violations: FirewallViolation[] = [];

	const deletedTitles = missingTitles(oldTitles, newTitles);
	if (deletedTitles.length > 0) {
		violations.push({
			rule: 'protect_test_cases',
			filePath,
			message: `Detected deletion of ${deletedTitles.length} test case(s).`,
			details: `Deleted tests: ${deletedTitles.map(t => `"${t}"`).join(', ')}. Removing unit tests is blocked by firewall.`,
		});
	}

	const running = (titles: TestTitle[]) => titles.filter(t => !t.skipped);
	const skippedTitles = missingTitles(running(oldTitles), running(newTitles));
	for (const title of deletedTitles) {
		const index = skippedTitles.indexOf(title);
		if (index !== -1) skippedTitles.splice(index, 1);
	}
	if (skippedTitles.length > 0) {
		violations.push({
			rule: 'protect_test_cases',
			filePath,
			message: `Detected ${skippedTitles.length} test case(s) turned into skipped ones.`,
			details: `Skipped tests: ${skippedTitles.map(t => `"${t}"`).join(', ')}. Disabling unit tests is blocked by firewall.`,
		});
	}

	return violations;
}

// ============================================================================
// Rule 3: Export Signature Modification & Removal Detection
// ============================================================================

interface ExportedItem {
	kind: string;
	name: string;
	signature: string;
}

/**
 * The end of the type that starts at `start`. Without semicolons a type alias
 * ends at the first line break that neither side continues, so what follows it
 * (a function body, say) is not read as part of the type. `withStrings` is the
 * same code with its string literals kept: blanked out, `| 'a'` looks unfinished.
 */
function typeEnd(code: string, withStrings: string, start: number): number {
	let depth = 0;
	for (let i = start; i < code.length; i++) {
		const ch = code[i] as string;
		if ('({[<'.includes(ch)) depth++;
		else if (')}]'.includes(ch) || (ch === '>' && code[i - 1] !== '=')) depth--;
		else if (depth > 0) continue;
		else if (ch === ';') return i;
		else if (ch === '\n') {
			const unfinished = /(?:[=|&?:,]|=>|\b(?:extends|keyof|typeof))\s*$/;
			const continues = /^\s*(?:[|&?:.[]|=>|extends\b)/;
			if (
				!unfinished.test(withStrings.slice(start, i)) &&
				!continues.test(code.slice(i))
			) {
				return i;
			}
		}
	}
	return code.length;
}

/**
 * The parameters and return type of an arrow function assigned at `start`
 * (`= async (a: number): string =>`), or undefined for any other value.
 */
function arrowSignature(code: string, start: number): string | undefined {
	const head = /^\s*=(?!>)\s*(?:async\b\s*)?(?=[<(]|[\w$]+\s*=>)/.exec(
		code.slice(start, start + 200),
	);
	if (!head) return undefined;
	const from = start + head[0].length;
	let inReturnType = false;
	let depth = 0;
	for (let i = from; i < code.length; i++) {
		const ch = code[i] as string;
		if (depth === 0 && ch === '=' && code[i + 1] === '>') {
			return normalizeWhitespace(code.slice(from, i));
		}
		if (depth === 0 && ch === ':') inReturnType = true;
		if ('({[<'.includes(ch)) {
			depth++;
		} else if (')}]'.includes(ch) || (ch === '>' && code[i - 1] !== '=')) {
			depth--;
			// `(a + b) * c` is a value: only `=>`, a return type, or the
			// parameters after `<T>` can follow here.
			if (
				depth === 0 &&
				!inReturnType &&
				!/^\s*(?:=>|:|\()/.test(code.slice(i + 1, i + 200))
			) {
				return undefined;
			}
		}
		if (depth < 0 || (depth === 0 && ch === ';')) return undefined;
	}
	return undefined;
}

function extractExportSignaturesLexical(
	code: string,
): Map<string, ExportedItem[]> {
	const signatures = new Map<string, ExportedItem[]>();
	const cleaned = stripCommentsAndStrings(code);
	const withStrings = stripCommentsOnly(code);

	// 1. Interfaces (contract includes members)
	const interfacePattern =
		/(?:^|\n)[ \t]*export\s+(?:interface)\s+([a-zA-Z0-9_$]+)(?:<[\s\S]*?>)?(?:\s+extends\s+[^{]+)?\s*\{([\s\S]*?)\}/g;
	let match = interfacePattern.exec(cleaned);
	while (match !== null) {
		const name = match[1];
		const header = normalizeWhitespace(match[0]);
		const existing = signatures.get(name) || [];
		existing.push({kind: 'interface', name, signature: header});
		signatures.set(name, existing);
		match = interfacePattern.exec(cleaned);
	}

	// 2. Type aliases (contract includes alias target)
	const typePattern =
		/(?:^|\n)[ \t]*export\s+(?:type)\s+([a-zA-Z0-9_$]+)(?=\s*[<=])/g;
	match = typePattern.exec(cleaned);
	while (match !== null) {
		const name = match[1];
		const header = normalizeWhitespace(
			cleaned.slice(
				match.index,
				typeEnd(cleaned, withStrings, typePattern.lastIndex),
			),
		);
		const existing = signatures.get(name) || [];
		existing.push({kind: 'type', name, signature: header});
		signatures.set(name, existing);
		match = typePattern.exec(cleaned);
	}

	// 3. Enums (contract includes member names)
	const enumPattern =
		/(?:^|\n)[ \t]*export\s+(?:const\s+)?(?:enum)\s+([a-zA-Z0-9_$]+)\s*\{([\s\S]*?)\}/g;
	match = enumPattern.exec(cleaned);
	while (match !== null) {
		const name = match[1];
		const header = normalizeWhitespace(match[0]);
		const existing = signatures.get(name) || [];
		existing.push({kind: 'enum', name, signature: header});
		signatures.set(name, existing);
		match = enumPattern.exec(cleaned);
	}

	// 4. Functions & classes (contract is signature header before body {)
	const fnClassPattern =
		/(?:^|\n)[ \t]*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|abstract\s+class)\s+([a-zA-Z0-9_$]+)([\s\S]*?)(?=[{;]|$)/g;
	match = fnClassPattern.exec(cleaned);
	while (match !== null) {
		const name = match[1];
		const header = normalizeWhitespace(match[0]);
		const existing = signatures.get(name) || [];
		existing.push({kind: 'def', name, signature: header});
		signatures.set(name, existing);
		match = fnClassPattern.exec(cleaned);
	}

	// 5. Variables (const/let/var)
	const varPattern =
		/(?:^|\n)[ \t]*export\s+(?:const|let|var)\s+([a-zA-Z0-9_$]+)(?:\s*:\s*([^=;\n]+))?/g;
	match = varPattern.exec(cleaned);
	while (match !== null) {
		const name = match[1];
		const type = match[2] ? normalizeWhitespace(match[2]) : 'inferred';
		const existing = signatures.get(name) || [];
		const arrow = arrowSignature(cleaned, varPattern.lastIndex);
		existing.push({
			kind: 'var',
			name,
			signature: `var ${name}: ${type}${arrow === undefined ? '' : ` = ${arrow} =>`}`,
		});
		signatures.set(name, existing);
		match = varPattern.exec(cleaned);
	}

	// 6. Export blocks: export { a, b as c }
	const blockPattern = /(?:^|\n)[ \t]*export\s+\{([\s\S]*?)\}/g;
	match = blockPattern.exec(cleaned);
	while (match !== null) {
		if (match[1]) {
			const items = match[1].split(',');
			for (const item of items) {
				const trimmed = item.trim();
				if (!trimmed) continue;
				const parts = trimmed.split(/\s+as\s+/);
				const expName = (parts[1] || parts[0]).trim();
				if (expName) {
					const existing = signatures.get(expName) || [];
					existing.push({
						kind: 'named',
						name: expName,
						signature: `export { ${trimmed} }`,
					});
					signatures.set(expName, existing);
				}
			}
		}
		match = blockPattern.exec(cleaned);
	}

	// 7. The default export, whatever its form
	if (/(?:^|\n)[ \t]*export\s+default\b/.test(cleaned)) {
		signatures.set('default', [
			...(signatures.get('default') ?? []),
			{kind: 'default', name: 'default', signature: 'export default'},
		]);
	}

	// 8. Re-exports: export * from './x'. The module name is a string, so it is
	// read from the original code at the same offset.
	const starPattern =
		/(?:^|\n)[ \t]*export\s+(?:type\s+)?\*(?:\s+as\s+[a-zA-Z0-9_$]+)?\s+from\b/g;
	for (const star of cleaned.matchAll(starPattern)) {
		const end = star.index + star[0].length;
		const from = /^\s*(['"])(.*?)\1/.exec(code.slice(end))?.[2] ?? '';
		const name = `${normalizeWhitespace(star[0]).replace(/^export /, '')} ${from}`;
		signatures.set(name, [{kind: 'star', name, signature: name}]);
	}

	return signatures;
}

/**
 * Detects deleted, removed, or signature-modified exported symbols from TypeScript/JavaScript files.
 * Ignores implementation-body-only modifications while strictly protecting public signatures.
 */
export function detectExportSignatureModifications(
	filePath: string,
	oldContent: string,
	newContent: string,
): FirewallViolation[] {
	if (!SOURCE_FILE_PATTERN.test(filePath)) {
		return [];
	}

	// Skip test files for export signature check
	if (isTestFile(filePath)) {
		return [];
	}

	const oldSigs = extractExportSignaturesLexical(oldContent);
	const newSigs = extractExportSignaturesLexical(newContent);

	const removedSymbols: string[] = [];
	const changedSignatures: Array<{name: string; from: string; to: string}> = [];

	for (const [name, oldItems] of oldSigs.entries()) {
		const newItems = newSigs.get(name);
		if (!newItems || newItems.length === 0) {
			removedSymbols.push(name);
			continue;
		}

		const oldSigSummary = oldItems
			.map(i => i.signature)
			.sort()
			.join(' | ');
		const newSigSummary = newItems
			.map(i => i.signature)
			.sort()
			.join(' | ');

		if (oldSigSummary !== newSigSummary) {
			changedSignatures.push({
				name,
				from: oldSigSummary,
				to: newSigSummary,
			});
		}
	}

	const violations: FirewallViolation[] = [];

	if (removedSymbols.length > 0) {
		violations.push({
			rule: 'preserve_export_signatures',
			filePath,
			message: `Detected removal of ${removedSymbols.length} exported symbol(s).`,
			details: `Removed export(s): ${removedSymbols.map(e => `'${e}'`).join(', ')}. Breaking exported API contracts is blocked by firewall.`,
		});
	}

	if (changedSignatures.length > 0) {
		const detailsList = changedSignatures
			.map(c => `'${c.name}': from '${c.from}' to '${c.to}'`)
			.join('; ');
		violations.push({
			rule: 'preserve_export_signatures',
			filePath,
			message: `Detected contract modification in ${changedSignatures.length} exported signature(s).`,
			details: `Changed export signature(s): ${detailsList}. Altering public API types or parameters is blocked by firewall.`,
		});
	}

	return violations;
}
