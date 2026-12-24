import type {
	AgentSideConnection,
	PermissionOption,
	RequestPermissionResponse,
	ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import type {AcpSession} from '@/acp/acp-session';
import type {AcpToolCallMeta} from '@/acp/acp-tool-call';
import {getFileMutationCheckpointWarning} from '@/tools/approval-policy';
import {
	addSessionApprovalRule,
	formatSessionApprovalRule,
	suggestSessionApprovalRule,
} from '@/tools/runtime/session-approval-rules';
import type {ToolCall} from '@/types/core';

const ALLOW_OPTION: PermissionOption = {
	optionId: 'allow',
	name: 'Allow',
	kind: 'allow_once',
};

/** "Don't ask again this session", the same session approval the TUI prompt grants. */
const ALLOW_SESSION_OPTION_ID = 'allow-session';

const DENY_OPTION: PermissionOption = {
	optionId: 'deny',
	name: 'Deny',
	kind: 'reject_once',
};

export async function requestToolPermission(
	session: AcpSession,
	toolCall: ToolCall,
	conn: AgentSideConnection,
	meta?: AcpToolCallMeta,
	abortSignal?: AbortSignal,
	requestMeta?: Record<string, unknown>,
	/**
	 * Why this prompt is up, when the answer is not self-evident - reading
	 * external content escalated the call. Appended to the card title, which is
	 * the only text this protocol lets a server attach to a permission request.
	 */
	escalationReason?: string,
	/**
	 * Whether the tool is registered. An unknown name still reaches this prompt
	 * (it fails when run), and must not be offered a session approval.
	 */
	knownTool = true,
): Promise<'approved' | 'denied' | 'cancelled'> {
	const title = meta?.title ?? toolCall.function.name;
	const checkpointWarning = getFileMutationCheckpointWarning(
		toolCall.function.name,
		toolCall.function.arguments,
	);
	const content = [...(meta?.content ?? [])];
	if (checkpointWarning) {
		content.push({
			type: 'content',
			content: {type: 'text', text: checkpointWarning},
		});
	}
	// Offered on the same terms as the TUI prompt: never for an escalated call,
	// a change outside the project, or an irreversible call.
	const sessionRule = suggestSessionApprovalRule(
		toolCall.function.name,
		toolCall.function.arguments,
		{
			escalated: escalationReason !== undefined,
			outsideCheckpoint: checkpointWarning !== undefined,
			knownTool,
		},
	);
	const options: PermissionOption[] = sessionRule
		? [
				ALLOW_OPTION,
				{
					optionId: ALLOW_SESSION_OPTION_ID,
					name: `Allow ${formatSessionApprovalRule(sessionRule)} for this session`,
					kind: 'allow_always',
				},
				DENY_OPTION,
			]
		: [ALLOW_OPTION, DENY_OPTION];
	const toolCallUpdate: ToolCallUpdate = {
		toolCallId: toolCall.id,
		title: escalationReason ? `${title} (${escalationReason})` : title,
		kind: meta?.kind,
		rawInput: toolCall.function.arguments,
		status: 'pending',
		content: content.length > 0 ? content : undefined,
		locations: meta && meta.locations.length > 0 ? meta.locations : undefined,
	};

	const requestPromise = conn.requestPermission({
		sessionId: session.sessionId,
		options,
		toolCall: toolCallUpdate,
		...(requestMeta ? {_meta: requestMeta} : {}),
	});

	let response: RequestPermissionResponse;
	if (abortSignal) {
		response = await Promise.race([
			requestPromise,
			new Promise<RequestPermissionResponse>(resolve => {
				if (abortSignal.aborted) {
					resolve({outcome: {outcome: 'cancelled'}});
				} else {
					abortSignal.addEventListener('abort', () => {
						resolve({outcome: {outcome: 'cancelled'}});
					});
				}
			}),
		]);
	} else {
		response = await requestPromise;
	}

	if (response.outcome.outcome === 'cancelled') {
		return 'cancelled';
	}

	if (
		response.outcome.outcome === 'selected' &&
		response.outcome.optionId === 'allow'
	) {
		return 'approved';
	}

	if (
		response.outcome.outcome === 'selected' &&
		response.outcome.optionId === ALLOW_SESSION_OPTION_ID &&
		sessionRule
	) {
		// Added in the session's own context, so it never reaches another
		// session's calls.
		addSessionApprovalRule(sessionRule);
		return 'approved';
	}

	return 'denied';
}
