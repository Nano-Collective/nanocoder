import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	getProjectRoot,
	getSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from '@/services/session-cwd';
import type {DevelopmentMode, NanocoderToolExport} from '../types/core.js';
import {
	escalatedByExternalContent,
	escalationExplainsApproval,
	resolveToolApproval,
	resolveToolPermission,
} from './approval-policy.js';
import {browserTool} from './browser.js';
import {executeBashTool} from './execute-bash.js';
import {fetchUrlTool} from './fetch-url.js';
import {diffEditTool} from './file-ops/diff-edit.js';
import {fileOpTool} from './file-ops/file-op.js';
import {stringReplaceTool} from './file-ops/string-replace.js';
import {writeFileTool} from './file-ops/write-file.js';
import {findFilesTool} from './find-files.js';
import {formatDocumentTool} from './lsp-format-document.js';
import {getDiagnosticsTool} from './lsp-get-diagnostics.js';
import {readFileTool} from './read-file.js';
import {searchFileContentsTool} from './search-file-contents.js';
import {webSearchTool} from './web-search.js';

// ============================================================================
// Tests for tool approval policy (mode-aware, single resolver)
// ============================================================================
// These tests validate the core security feature: mode-based approval.
// Approval is resolved by resolveToolApproval() with the mode passed in
// explicitly (no global state). They ensure tools require approval at the
// correct times based on risk level.

// Helper: resolve approval for a tool export in a given mode.
function evaluateNeedsApproval(
	tool: NanocoderToolExport,
	mode: DevelopmentMode,
	// biome-ignore lint/suspicious/noExplicitAny: test args are arbitrary
	args: any,
): Promise<boolean> {
	return resolveToolApproval(tool.name, tool, args, {mode});
}

// ============================================================================
// HIGH RISK: Bash Tool (always requires approval except headless/yolo)
// ============================================================================

test('execute_bash always requires approval in normal mode', async t => {
	t.true(await evaluateNeedsApproval(executeBashTool, 'normal', {command: 'ls'}));
});

test('execute_bash always requires approval in auto-accept mode', async t => {
	t.true(
		await evaluateNeedsApproval(executeBashTool, 'auto-accept', {command: 'ls'}),
	);
});

test('execute_bash always requires approval in plan mode', async t => {
	t.true(await evaluateNeedsApproval(executeBashTool, 'plan', {command: 'ls'}));
});

test('execute_bash requires approval in architect mode', async t => {
	t.true(
		await evaluateNeedsApproval(executeBashTool, 'architect', {command: 'ls'}),
	);
});

test('browser requires approval in normal mode and skips it when headless', async t => {
	t.true(
		await evaluateNeedsApproval(browserTool, 'normal', {action: 'navigate'}),
	);
	t.false(
		await evaluateNeedsApproval(browserTool, 'headless', {action: 'navigate'}),
	);
});

// ============================================================================
// MEDIUM RISK: File Write Tools (mode-dependent approval)
// ============================================================================

test('write_file requires approval in normal mode', async t => {
	t.true(
		await evaluateNeedsApproval(writeFileTool, 'normal', {
			path: 'test.txt',
			content: 'test',
		}),
	);
});

test('write_file does NOT require approval in auto-accept mode', async t => {
	t.false(
		await evaluateNeedsApproval(writeFileTool, 'auto-accept', {
			path: 'test.txt',
			content: 'test',
		}),
	);
});

test('write_file requires approval in plan mode', async t => {
	t.true(
		await evaluateNeedsApproval(writeFileTool, 'plan', {
			path: 'test.txt',
			content: 'test',
		}),
	);
});

test('write_file does NOT require approval in architect mode', async t => {
	t.false(
		await evaluateNeedsApproval(writeFileTool, 'architect', {
			path: 'test.txt',
			content: 'test',
		}),
	);
});

test('lsp_format_document requires approval in normal mode', async t => {
	t.true(
		await evaluateNeedsApproval(formatDocumentTool, 'normal', {
			path: 'test.ts',
		}),
	);
});

test('lsp_format_document does NOT require approval in auto-accept mode', async t => {
	t.false(
		await evaluateNeedsApproval(formatDocumentTool, 'auto-accept', {
			path: 'test.ts',
		}),
	);
});

test('lsp_format_document requires approval in plan mode', async t => {
	t.true(
		await evaluateNeedsApproval(formatDocumentTool, 'plan', {
			path: 'test.ts',
		}),
	);
});

test('lsp_format_document does NOT require approval in headless mode', async t => {
	t.false(
		await evaluateNeedsApproval(formatDocumentTool, 'headless', {
			path: 'test.ts',
		}),
	);
});

test('string_replace requires approval in normal mode', async t => {
	t.true(
		await evaluateNeedsApproval(stringReplaceTool, 'normal', {
			path: 'test.txt',
			old_str: 'old',
			new_str: 'new',
		}),
	);
});

test('string_replace does NOT require approval in auto-accept mode', async t => {
	t.false(
		await evaluateNeedsApproval(stringReplaceTool, 'auto-accept', {
			path: 'test.txt',
			old_str: 'old',
			new_str: 'new',
		}),
	);
});

test('string_replace requires approval in plan mode', async t => {
	t.true(
		await evaluateNeedsApproval(stringReplaceTool, 'plan', {
			path: 'test.txt',
			old_str: 'old',
			new_str: 'new',
		}),
	);
});

test('string_replace does NOT require approval in architect mode', async t => {
	t.false(
		await evaluateNeedsApproval(stringReplaceTool, 'architect', {
			path: 'test.txt',
			old_str: 'old',
			new_str: 'new',
		}),
	);
});

test('diff_edit requires approval in normal mode', async t => {
	t.true(
		await evaluateNeedsApproval(diffEditTool, 'normal', {
			path: 'test.txt',
			diff: '<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE',
		}),
	);
});

test('diff_edit does NOT require approval in auto-accept mode', async t => {
	t.false(
		await evaluateNeedsApproval(diffEditTool, 'auto-accept', {
			path: 'test.txt',
			diff: '<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE',
		}),
	);
});

test('diff_edit requires approval in plan mode', async t => {
	t.true(
		await evaluateNeedsApproval(diffEditTool, 'plan', {
			path: 'test.txt',
			diff: '<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE',
		}),
	);
});

test('diff_edit does NOT require approval in architect mode', async t => {
	t.false(
		await evaluateNeedsApproval(diffEditTool, 'architect', {
			path: 'test.txt',
			diff: '<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE',
		}),
	);
});

// ============================================================================
// LOW RISK: Read-Only Tools (never require approval, via !readOnly default)
// ============================================================================

for (const mode of ['normal', 'auto-accept', 'plan', 'architect' ] as const) {
	test(`read_file never requires approval in ${mode} mode`, async t => {
		t.false(await evaluateNeedsApproval(readFileTool, mode, {path: 'test.txt'}));
	});

	test(`find_files never requires approval in ${mode} mode`, async t => {
		t.false(await evaluateNeedsApproval(findFilesTool, mode, {pattern: '*.ts'}));
	});

	test(`search_file_contents never requires approval in ${mode} mode`, async t => {
		t.false(
			await evaluateNeedsApproval(searchFileContentsTool, mode, {
				pattern: 'test',
			}),
		);
	});

	test(`web_search never requires approval in ${mode} mode`, async t => {
		t.false(await evaluateNeedsApproval(webSearchTool, mode, {query: 'test'}));
	});

	test(`fetch_url never requires approval in ${mode} mode`, async t => {
		t.false(
			await evaluateNeedsApproval(fetchUrlTool, mode, {
				url: 'https://example.com',
			}),
		);
	});

	test(`lsp_get_diagnostics never requires approval in ${mode} mode`, async t => {
		t.false(
			await evaluateNeedsApproval(getDiagnosticsTool, mode, {path: 'test.txt'}),
		);
	});
}

// ============================================================================
// HEADLESS MODE: All tools auto-execute. Headless is the daemon-only mode
// used for triggered skill runs (file.changed, schedule.cron); it has the
// same approval posture as the legacy `scheduler` mode it superseded.
// ============================================================================

test('execute_bash does NOT require approval in headless mode', async t => {
	t.false(
		await evaluateNeedsApproval(executeBashTool, 'headless', {command: 'ls'}),
	);
});

test('write_file does NOT require approval in headless mode', async t => {
	t.false(
		await evaluateNeedsApproval(writeFileTool, 'headless', {
			path: 'test.txt',
			content: 'test',
		}),
	);
});

test('string_replace does NOT require approval in headless mode', async t => {
	t.false(
		await evaluateNeedsApproval(stringReplaceTool, 'headless', {
			path: 'test.txt',
			old_str: 'old',
			new_str: 'new',
		}),
	);
});

test('diff_edit does NOT require approval in headless mode', async t => {
	t.false(
		await evaluateNeedsApproval(diffEditTool, 'headless', {
			path: 'test.txt',
			diff: '<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE',
		}),
	);
});

test('file_op does NOT require approval in headless mode', async t => {
	t.false(
		await evaluateNeedsApproval(fileOpTool, 'headless', {
			operation: 'delete',
			path: 'test.txt',
		}),
	);
	t.false(
		await evaluateNeedsApproval(fileOpTool, 'headless', {
			operation: 'move',
			path: 'a.txt',
			destination: 'b.txt',
		}),
	);
});

// ============================================================================
// FILE_OP: Mode- and operation-dependent approval
// ============================================================================

test('file_op requires approval in normal mode', async t => {
	t.true(
		await evaluateNeedsApproval(fileOpTool, 'normal', {
			operation: 'delete',
			path: 'test.txt',
		}),
	);
});

// A delete cannot be reviewed or undone, so auto-accept still asks, the same
// as `rm` through execute_bash (#1683). Overwriting moves and copies are
// covered against real files in file-op.spec.tsx.
test('file_op delete requires approval in auto-accept mode', async t => {
	t.true(
		await evaluateNeedsApproval(fileOpTool, 'auto-accept', {
			operation: 'delete',
			path: 'test.txt',
		}),
	);
});

test('file_op mkdir does NOT require approval in auto-accept mode', async t => {
	t.false(
		await evaluateNeedsApproval(fileOpTool, 'auto-accept', {
			operation: 'mkdir',
			path: 'new-dir',
		}),
	);
});

test('file_op requires approval in plan mode', async t => {
	t.true(
		await evaluateNeedsApproval(fileOpTool, 'plan', {
			operation: 'delete',
			path: 'test.txt',
		}),
	);
});

test('file_op does NOT require approval in architect mode', async t => {
	t.false(
		await evaluateNeedsApproval(fileOpTool, 'architect', {
			operation: 'delete',
			path: 'test.txt',
		}),
	);
});

// ============================================================================
// alwaysAllow pre-authorization short-circuits to no approval
// ============================================================================

test('alwaysAllow list pre-authorizes a tool regardless of mode', async t => {
	t.false(
		await resolveToolApproval(
			executeBashTool.name,
			executeBashTool,
			{command: 'ls'},
			{mode: 'normal', alwaysAllow: ['execute_bash']},
		),
	);
});

// ============================================================================
// Yolo mode bypasses approval for every tool, without exception
// ============================================================================

test('yolo mode bypasses approval even for always-approve tools', async t => {
	// A tool that always requires approval in every other mode (e.g. git_commit).
	t.false(
		await resolveToolApproval('git_commit', {approval: true}, {}, {mode: 'yolo'}),
	);
});

test('yolo mode bypasses approval for high-risk dynamic tools', async t => {
	t.false(
		await evaluateNeedsApproval(executeBashTool, 'yolo', {command: 'rm -rf /'}),
	);
});

// ============================================================================
// Fail-safe: unknown tool requires approval
// ============================================================================

test('unknown tool (no entry) requires approval', async t => {
	t.true(await resolveToolApproval('mystery_tool', undefined, {}, {mode: 'normal'}));
});

// ============================================================================
// External content escalation
//
// Reading a page does not change what a tool is allowed to do; it changes who
// has to say yes. The rule sits above `alwaysAllow` on purpose (see the order
// table in approval-policy.ts), so these cases pin both halves of that.
// ============================================================================

const TAINTED = {inContext: true, escalate: true} as const;
const UNTAINTED = {inContext: false, escalate: true} as const;

/** Resolve with external-content context, in a mode that can escalate. */
function withExternalContent(
	tests: import('../types/core.js').NanocoderToolExport,
	mode: 'auto-accept' | 'architect' | 'normal' | 'yolo' | 'plan' | 'headless',
	externalContent: {inContext: boolean; escalate: boolean},
	alwaysAllow?: string[],
) {
	return resolveToolApproval(tests.name, tests, {}, {
		mode,
		alwaysAllow,
		externalContent,
	});
}

test('a file write that auto-accept waives is confirmed once content is read', async t => {
	t.false(await withExternalContent(writeFileTool, 'auto-accept', UNTAINTED));
	t.true(await withExternalContent(writeFileTool, 'auto-accept', TAINTED));
});

test('the same write is confirmed in architect mode', async t => {
	t.false(await withExternalContent(stringReplaceTool, 'architect', UNTAINTED));
	t.true(await withExternalContent(stringReplaceTool, 'architect', TAINTED));
});

test('escalation outranks the alwaysAllow list', async t => {
	t.false(
		await withExternalContent(writeFileTool, 'auto-accept', UNTAINTED, [
			'write_file',
		]),
	);
	t.true(
		await withExternalContent(writeFileTool, 'auto-accept', TAINTED, [
			'write_file',
		]),
	);
});

test('a read-only tool stays unprompted: reading is what the model was asked to do', async t => {
	t.false(await withExternalContent(readFileTool, 'auto-accept', TAINTED));
	t.false(await withExternalContent(searchFileContentsTool, 'auto-accept', TAINTED));
});

test('the tools that reached outside are the ones escalated', async t => {
	// fetch_url is readOnly, but it is also egress: the exfiltration channel.
	t.true(await withExternalContent(fetchUrlTool, 'auto-accept', TAINTED));
	t.true(await withExternalContent(webSearchTool, 'auto-accept', TAINTED));
});

test('delegation is escalated, so a subagent cannot be started blindly', async t => {
	const agent = {
		name: 'agent',
		readOnly: false,
		approval: false,
	} as import('../types/core.js').NanocoderToolExport;

	t.false(await withExternalContent(agent, 'auto-accept', UNTAINTED));
	t.true(await withExternalContent(agent, 'auto-accept', TAINTED));
});

test('an MCP tool is escalated even when the server calls itself read-only', async t => {
	const mcpTool = {
		name: 'list_issues',
		readOnly: true,
		externalSource: {kind: 'mcp', server: 'github'},
	} as import('../types/core.js').NanocoderToolExport;

	t.false(await withExternalContent(mcpTool, 'auto-accept', UNTAINTED));
	t.true(await withExternalContent(mcpTool, 'auto-accept', TAINTED));
});

test('yolo still never asks, whatever was read', async t => {
	t.false(await withExternalContent(writeFileTool, 'yolo', TAINTED));
});

test('normal mode is unaffected: it already asked', async t => {
	// The switch only changes an answer where the mode would have waived it.
	// write_file's own policy asks in normal mode, so the reason it asks is not
	// the escalation - but the answer is approval either way.
	t.true(await withExternalContent(writeFileTool, 'normal', TAINTED));
	const toolWithWaivingPolicy = {
		name: 'write_plan',
		readOnly: false,
		approval: false,
	} as import('../types/core.js').NanocoderToolExport;
	t.false(await withExternalContent(toolWithWaivingPolicy, 'normal', TAINTED));
});

test('the switch being off means no escalation at all', async t => {
	t.false(
		await withExternalContent(writeFileTool, 'auto-accept', {
			inContext: true,
			escalate: false,
		}),
	);
});

test('headless is out of scope: it has nobody to ask', async t => {
	t.false(await withExternalContent(writeFileTool, 'headless', TAINTED));
});

// ---------------------------------------------------------------------------
// The escalation set is narrow on purpose
//
// Only calls that can act on the world are escalated. Asking the user a
// question, updating the task list or writing a walkthrough are not changes to
// the workspace, and making the model ask permission to ask a question would be
// a regression rather than a guard.
// ---------------------------------------------------------------------------

const benigned = (name: string) =>
	({name, approval: false}) as import('../types/core.js').NanocoderToolExport;

test('tools that never gate stay ungated: a question is not a change', async t => {
	t.false(await withExternalContent(benigned('ask_user'), 'auto-accept', TAINTED));
	t.false(
		await withExternalContent(benigned('write_tasks'), 'auto-accept', TAINTED),
	);
	t.false(
		await withExternalContent(
			benigned('write_walkthrough'),
			'auto-accept',
			TAINTED,
		),
	);
});

test('a tool that would ask anyway is not blamed on the page', async t => {
	// execute_bash prompts in auto-accept through its own policy, so the
	// escalation is not what raised the prompt. The confirmation UI shows the
	// reason only when this says so.
	const ctx = {mode: 'auto-accept' as const, externalContent: TAINTED};

	t.true(
		await resolveToolApproval('execute_bash', executeBashTool, {}, ctx),
		'bash still prompts',
	);
	t.true(
		await escalatedByExternalContent('execute_bash', executeBashTool, 'auto-accept', ctx),
		'bash is in the escalation set, so an alwaysAllow entry cannot silence it',
	);
	t.false(
		await escalationExplainsApproval('execute_bash', executeBashTool, {}, ctx),
		'without alwaysAllow, bash would have prompted anyway',
	);

	const write = {mode: 'auto-accept' as const, externalContent: TAINTED};
	t.true(
		await escalationExplainsApproval('write_file', writeFileTool, {}, write),
		'a waived write is escalated by the page, so the reason does belong',
	);
});

// ============================================================================
// // Command-level permissions (nanocoder.permissions)
// ============================================================================

test('permissions.allow skips the prompt for a matching command', async t => {
	const decision = await resolveToolPermission(
		executeBashTool.name,
		executeBashTool,
		{command: 'git status'},
		{
			mode: 'normal',
			permissions: {allow: ['execute_bash(git status)']},
		},
	);
	t.is(decision.decision, 'allow');
});

test('permissions.allow does not cover an uncovered compound command', async t => {
	const decision = await resolveToolPermission(
		executeBashTool.name,
		executeBashTool,
		{command: 'git status && rm -rf x'},
		{
			mode: 'normal',
			permissions: {allow: ['execute_bash(git status)']},
		},
	);
	t.is(decision.decision, 'ask');
});

test('permissions.deny refuses the call with a reason', async t => {
	const decision = await resolveToolPermission(
		executeBashTool.name,
		executeBashTool,
		{command: 'rm -rf /'},
		{
			mode: 'normal',
			permissions: {deny: ['execute_bash(rm *)']},
		},
	);
	t.is(decision.decision, 'deny');
	t.true(decision.reason?.includes('nanocoder.permissions.deny'));
});

test('permissions.deny wins over alwaysAllow', async t => {
	const decision = await resolveToolPermission(
		executeBashTool.name,
		executeBashTool,
		{command: 'rm -rf /'},
		{
			mode: 'normal',
			alwaysAllow: ['execute_bash'],
			permissions: {deny: ['execute_bash(rm *)']},
		},
	);
	t.is(decision.decision, 'deny');
});

test('permissions.deny wins over yolo mode', async t => {
	const decision = await resolveToolPermission(
		executeBashTool.name,
		executeBashTool,
		{command: 'rm -rf /'},
		{
			mode: 'yolo',
			permissions: {deny: ['execute_bash(rm *)']},
		},
	);
	t.is(decision.decision, 'deny');
});

test('permissions.deny wins over headless mode', async t => {
	const decision = await resolveToolPermission(
		executeBashTool.name,
		executeBashTool,
		{command: 'rm -rf /'},
		{
			mode: 'headless',
			permissions: {deny: ['execute_bash(rm *)']},
		},
	);
	t.is(decision.decision, 'deny');
});

test('permissions.allow wins over a tool approval policy', async t => {
	const decision = await resolveToolPermission(
		'git_commit',
		{approval: true},
		{},
		{mode: 'normal', permissions: {allow: ['git_commit']}},
	);
	t.is(decision.decision, 'allow');
});

test('a bare deny rule refuses non-command tools', async t => {
	const decision = await resolveToolPermission(
		writeFileTool.name,
		writeFileTool,
		{path: 'test.txt', content: 'test'},
		{mode: 'normal', permissions: {deny: ['write_file']}},
	);
	t.is(decision.decision, 'deny');
});

test('resolveToolApproval treats a denied call as needing approval', async t => {
	// Compatibility wrapper: callers with no refusal path must not run it.
	t.true(
		await resolveToolApproval(
			executeBashTool.name,
			executeBashTool,
			{command: 'rm -rf /'},
			{mode: 'normal', permissions: {deny: ['execute_bash(rm *)']}},
		),
	);
});

test.serial(
	'permissions.allow cannot skip architect checkpoint coverage prompt',
	async t => {
		const project = mkdtempSync(join(tmpdir(), 'nanocoder-perm-project-'));
		const outside = mkdtempSync(join(tmpdir(), 'nanocoder-perm-outside-'));
		const previousRoot = getProjectRoot();
		const previousCwd = getSessionCwd();
		t.teardown(() => {
			setProjectRoot(previousRoot);
			setSessionCwd(previousCwd);
			rmSync(project, {recursive: true, force: true});
			rmSync(outside, {recursive: true, force: true});
		});
		setProjectRoot(project);
		setSessionCwd(project);

		const uncovered = await resolveToolPermission(
			writeFileTool.name,
			writeFileTool,
			{path: join(outside, 'x.txt'), content: 'x'},
			{mode: 'architect', permissions: {allow: ['write_file']}},
		);
		t.is(uncovered.decision, 'ask');

		const covered = await resolveToolPermission(
			writeFileTool.name,
			writeFileTool,
			{path: join(project, 'x.txt'), content: 'x'},
			{mode: 'architect', permissions: {allow: ['write_file']}},
		);
		t.is(covered.decision, 'allow');
	},
);

test.serial('permissions.deny still wins over architect checkpoint coverage', async t => {
	const project = mkdtempSync(join(tmpdir(), 'nanocoder-perm-project-'));
	const outside = mkdtempSync(join(tmpdir(), 'nanocoder-perm-outside-'));
	const previousRoot = getProjectRoot();
	const previousCwd = getSessionCwd();
	t.teardown(() => {
		setProjectRoot(previousRoot);
		setSessionCwd(previousCwd);
		rmSync(project, {recursive: true, force: true});
		rmSync(outside, {recursive: true, force: true});
	});
	setProjectRoot(project);
	setSessionCwd(project);

	const decision = await resolveToolPermission(
		writeFileTool.name,
		writeFileTool,
		{path: join(outside, 'x.txt'), content: 'x'},
		{
			mode: 'architect',
			permissions: {allow: ['write_file'], deny: ['write_file']},
		},
	);
	t.is(decision.decision, 'deny');
});
