import {constants} from 'node:fs';
import {access} from 'node:fs/promises';
import {resolve as resolvePath} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {JSONValue} from 'ai';
import {Box, Text} from 'ink';
import React from 'react';
import ToolMessage from '@/components/tool-message';
import {TIMEOUT_LSP_DIAGNOSTICS_MS} from '@/constants';
import {ThemeContext} from '@/hooks/useTheme';
import {DiagnosticSeverity, getLSPManager} from '@/lsp/index';
import {getSafeSessionCwd} from '@/services/session-cwd';
import {getWorkingRoots} from '@/services/working-directories';
import type {NanocoderToolExport, ToolExecuteResult} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {isValidFilePath, resolveFilePath} from '@/utils/fs/path-validation';
import {type DiagnosticInfo, getVSCodeServer} from '@/vscode/index';

/**
 * Convert an LSP document URI to a filesystem path for display.
 *
 * Uses `fileURLToPath` so Windows drive letters (`file:///C:/src/app.ts`),
 * UNC authorities (`file://server/share/app.ts`) and percent-encoding are
 * handled correctly. Non-file URIs, and file URIs the current platform can't
 * represent, are returned unchanged.
 */
export function uriToPath(uri: string, options?: {windows?: boolean}): string {
	if (!uri.startsWith('file://')) {
		return uri;
	}
	try {
		return fileURLToPath(uri, options);
	} catch {
		return uri;
	}
}

interface GetDiagnosticsArgs {
	path?: string;
}

/**
 * Structured, model-friendly representation of a single diagnostic. Sent to
 * the model as JSON (alongside the human-readable text) so it can reason over
 * exact locations and severities rather than re-parsing a formatted string.
 */
type StructuredDiagnostic = {
	file: string;
	line: number; // 1-based
	character: number; // 1-based
	severity: 'error' | 'warning' | 'info' | 'hint';
	source?: string;
	message: string;
};

function lspSeverity(
	severity: DiagnosticSeverity | undefined,
): StructuredDiagnostic['severity'] {
	switch (severity) {
		case DiagnosticSeverity.Error:
			return 'error';
		case DiagnosticSeverity.Warning:
			return 'warning';
		case DiagnosticSeverity.Information:
			return 'info';
		default:
			return 'hint';
	}
}

function vscodeSeverity(severity: string): StructuredDiagnostic['severity'] {
	const s = severity.toLowerCase();
	if (s === 'error') return 'error';
	if (s === 'warning') return 'warning';
	if (s === 'information' || s === 'info') return 'info';
	return 'hint';
}

/** Build a structured tool result from the formatted text + diagnostic list. */
function diagnosticsResult(
	llmContent: string,
	diagnostics: StructuredDiagnostic[],
) {
	return {
		llmContent,
		// JSON-serializable by construction; the cast satisfies the JSONValue
		// contract without an index signature on the named type.
		structured: {diagnostics} as unknown as JSONValue,
	};
}

// Request diagnostics from VS Code with timeout
async function getVSCodeDiagnostics(
	filePath?: string,
): Promise<DiagnosticInfo[] | null> {
	const server = await getVSCodeServer();

	// Convert to absolute path for VS Code
	const absPath = filePath ? resolvePath(filePath) : undefined;

	return new Promise(resolve => {
		const timeout = setTimeout(() => {
			resolve(null);
		}, TIMEOUT_LSP_DIAGNOSTICS_MS);

		// Register callback for this specific request
		server.onCallbacks({
			onDiagnosticsResponse: diagnostics => {
				clearTimeout(timeout);
				resolve(diagnostics);
			},
		});

		server.requestDiagnostics(absPath);
	});
}

// Format VS Code diagnostics to string
function formatVSCodeDiagnostics(
	diagnostics: DiagnosticInfo[],
	filePath?: string,
): string {
	if (diagnostics.length === 0) {
		return filePath
			? `No diagnostics found for ${filePath}`
			: 'No diagnostics found.';
	}

	// Group by file
	const byFile = new Map<string, DiagnosticInfo[]>();
	for (const diag of diagnostics) {
		const path = diag.filePath;
		if (!byFile.has(path)) {
			byFile.set(path, []);
		}
		const fileDiagnostics = byFile.get(path);
		if (fileDiagnostics) {
			fileDiagnostics.push(diag);
		}
	}

	const lines: string[] = [];

	if (filePath) {
		lines.push(`Diagnostics for ${filePath} (from VS Code):`);
		lines.push('');
	} else {
		lines.push('Diagnostics from VS Code:');
		lines.push('');
	}

	for (const [file, fileDiags] of byFile) {
		if (!filePath) {
			lines.push(`\n${file}:`);
		}

		for (const diag of fileDiags) {
			const severity = diag.severity.toUpperCase();
			const line = diag.line + 1;
			const char = diag.character + 1;
			const source = diag.source ? `[${diag.source}] ` : '';
			const prefix = filePath ? '' : '  ';

			lines.push(
				`${prefix}${severity} at line ${line}:${char}: ${source}${diag.message}`,
			);
		}
	}

	return lines.join('\n');
}

// Handler function
const executeGetDiagnostics = async (
	args: GetDiagnosticsArgs,
): Promise<ToolExecuteResult> => {
	// Prefer VS Code diagnostics when connected
	const server = await getVSCodeServer();
	const hasConnections = server.hasConnections();

	if (hasConnections) {
		const vscodeDiags = await getVSCodeDiagnostics(args.path);
		if (vscodeDiags !== null) {
			const text = formatVSCodeDiagnostics(vscodeDiags, args.path);
			if (vscodeDiags.length === 0) return text;
			return diagnosticsResult(
				text,
				vscodeDiags.map(d => ({
					file: d.filePath,
					line: d.line + 1,
					character: d.character + 1,
					severity: vscodeSeverity(d.severity),
					...(d.source ? {source: d.source} : {}),
					message: d.message,
				})),
			);
		}
		// Fall through to LSP if VS Code request failed
	}

	// Fall back to local LSP
	const lspManager = await getLSPManager();

	if (!lspManager.hasFinishedStartup()) {
		return 'No diagnostics source available. Either connect VS Code with --vscode flag, or install a language server.';
	}

	// If path is provided, get diagnostics for that file
	if (args.path) {
		// Check if we have LSP support for this file type
		if (!lspManager.hasLanguageSupport(args.path)) {
			// A crashed server is not the same as an unsupported file type: say
			// so, rather than suggesting the type was never covered.
			const reason = lspManager.getUnavailableReason(args.path);
			if (reason) {
				return `No diagnostics available for ${args.path}: ${reason}`;
			}
			return `No language server available for file type: ${args.path}. Try running with --vscode flag to use VS Code's TypeScript diagnostics.`;
		}

		// Open the document if not already open
		await lspManager.openDocument(args.path);

		// Get diagnostics
		const diagnostics = await lspManager.getDiagnostics(args.path);

		if (diagnostics.length === 0) {
			if (lspManager.diagnosticsUnanswered(args.path)) {
				return `The language server has not reported on ${args.path} yet, so it is unknown whether the file has problems. Try again shortly, or check it with the project's own build or lint command.`;
			}
			return `No diagnostics found for ${args.path}`;
		}

		// Format diagnostics
		const lines: string[] = [`Diagnostics for ${args.path}:`, ''];

		for (const diag of diagnostics) {
			const severity =
				diag.severity === DiagnosticSeverity.Error
					? 'ERROR'
					: diag.severity === DiagnosticSeverity.Warning
						? 'WARNING'
						: diag.severity === DiagnosticSeverity.Information
							? 'INFO'
							: 'HINT';

			const line = diag.range.start.line + 1;
			const char = diag.range.start.character + 1;
			const source = diag.source ? `[${diag.source}] ` : '';

			lines.push(
				`${severity} at line ${line}:${char}: ${source}${diag.message}`,
			);
		}

		return diagnosticsResult(
			lines.join('\n'),
			diagnostics.map(diag => ({
				file: args.path as string,
				line: diag.range.start.line + 1,
				character: diag.range.start.character + 1,
				severity: lspSeverity(diag.severity),
				...(diag.source ? {source: diag.source} : {}),
				message: diag.message,
			})),
		);
	}

	// Get all diagnostics from all open documents
	const allDiagnostics = lspManager.getAllDiagnostics();

	if (allDiagnostics.length === 0) {
		return 'No diagnostics found in any open documents.';
	}

	const lines: string[] = ['Diagnostics from all open documents:', ''];
	const structured: StructuredDiagnostic[] = [];

	for (const {uri, diagnostics} of allDiagnostics) {
		const path = uriToPath(uri);
		lines.push(`\n${path}:`);

		for (const diag of diagnostics) {
			const severity =
				diag.severity === DiagnosticSeverity.Error
					? 'ERROR'
					: diag.severity === DiagnosticSeverity.Warning
						? 'WARNING'
						: diag.severity === DiagnosticSeverity.Information
							? 'INFO'
							: 'HINT';

			const line = diag.range.start.line + 1;
			const char = diag.range.start.character + 1;
			const source = diag.source ? `[${diag.source}] ` : '';

			lines.push(
				`  ${severity} at line ${line}:${char}: ${source}${diag.message}`,
			);
			structured.push({
				file: path,
				line,
				character: char,
				severity: lspSeverity(diag.severity),
				...(diag.source ? {source: diag.source} : {}),
				message: diag.message,
			});
		}
	}

	return diagnosticsResult(lines.join('\n'), structured);
};

const getDiagnosticsCoreTool = tool({
	description:
		'Get errors and warnings for a file or project from the language server. Returns type errors, linting issues, and other diagnostics. Use this to check for problems before or after making code changes.',
	inputSchema: jsonSchema<GetDiagnosticsArgs>({
		type: 'object',
		properties: {
			path: {
				type: 'string',
				description:
					'Path to the file to check. If omitted, returns diagnostics for the entire project.',
			},
		},
		required: [],
	}),
	execute: async (args, _options) => {
		return await executeGetDiagnostics(args);
	},
});

// Formatter component
const GetDiagnosticsFormatter = React.memo(
	({args, result}: {args: GetDiagnosticsArgs; result?: string}) => {
		const themeContext = React.useContext(ThemeContext);
		if (!themeContext) {
			throw new Error(
				'GetDiagnosticsFormatter must be used within a ThemeProvider',
			);
		}
		const {colors} = themeContext;

		// Count diagnostics from result
		const errorCount = (result?.match(/ERROR/g) || []).length;
		const warningCount = (result?.match(/WARNING/g) || []).length;

		const messageContent = (
			<Box flexDirection="column">
				<Text color={colors.tool}>⚒ get_diagnostics</Text>

				{args.path ? (
					<Box>
						<Text color={colors.secondary}>Path: </Text>
						<Text wrap="truncate-end" color={colors.text}>
							{args.path}
						</Text>
					</Box>
				) : (
					<Box>
						<Text color={colors.secondary}>Scope: </Text>
						<Text color={colors.text}>All open documents</Text>
					</Box>
				)}

				{result && (
					<Box>
						<Text color={colors.secondary}>Found: </Text>
						<Text color={errorCount > 0 ? colors.error : colors.text}>
							{errorCount} errors
						</Text>
						<Text color={colors.secondary}>, </Text>
						<Text color={warningCount > 0 ? colors.warning : colors.text}>
							{warningCount} warnings
						</Text>
					</Box>
				)}
			</Box>
		);

		return <ToolMessage message={messageContent} hideBox={true} />;
	},
);

const getDiagnosticsFormatter = (
	args: GetDiagnosticsArgs,
	result?: string,
): React.ReactElement => {
	return <GetDiagnosticsFormatter args={args} result={result} />;
};

const getDiagnosticsValidator = async (
	args: GetDiagnosticsArgs,
): Promise<{valid: true} | {valid: false; error: string}> => {
	// If no path is provided, we're getting diagnostics for all open documents - always valid
	if (!args.path) {
		return {valid: true};
	}

	// Same project boundary as read_file: the language server is handed the
	// file's contents, so a path outside the project must not reach it.
	const cwd = getSafeSessionCwd();
	const root = getWorkingRoots();
	if (!isValidFilePath(args.path, root)) {
		return {
			valid: false,
			error: `Invalid file path: "${args.path}". Path must be within the project directory.`,
		};
	}
	let absPath: string;
	try {
		absPath = resolveFilePath(args.path, cwd, root);
	} catch (error) {
		return {
			valid: false,
			error: `Path validation failed: ${formatError(error)}`,
		};
	}

	// Validate that the file exists

	try {
		await access(absPath, constants.F_OK);
		return {valid: true};
	} catch (error: unknown) {
		if (
			error &&
			typeof error === 'object' &&
			'code' in error &&
			error.code === 'ENOENT'
		) {
			return {
				valid: false,
				error: `File "${args.path}" does not exist. Please verify the file path and try again.`,
			};
		}
		const errorMessage = formatError(error);
		return {
			valid: false,
			error: `Cannot access file "${args.path}": ${errorMessage}`,
		};
	}
};

export const getDiagnosticsTool: NanocoderToolExport = {
	name: 'lsp_get_diagnostics' as const,
	tool: getDiagnosticsCoreTool,
	formatter: getDiagnosticsFormatter,
	validator: getDiagnosticsValidator,
	readOnly: true,
};
