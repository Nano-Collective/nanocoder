import React from 'react';
import type {SettingsTabId} from '@/app/components/settings-constants';
import {CustomCommandExecutor} from '@/custom-commands/executor';
import {CustomCommandLoader} from '@/custom-commands/loader';
import type {Session} from '@/session/session-manager';
import type {CheckpointListItem} from './checkpoint';
import type {CustomCommand} from './commands';
import type {AIProviderConfig, TuneConfig} from './config';
import type {
	ApiCallRecord,
	ApiUsageSnapshot,
	DevelopmentMode,
	ImageAttachment,
	Message,
} from './core';
import type {UpdateInfo} from './utils';

export interface MessageSubmissionOptions {
	customCommandCache: Map<string, CustomCommand>;
	customCommandLoader: CustomCommandLoader | null;
	customCommandExecutor: CustomCommandExecutor | null;
	onClearMessages: () => Promise<void>;
	onClearCounterIncrement?: () => void;
	onRenameSession: (name: string) => void;
	onFlushSession?: () => Promise<string | null>;
	commandArgs?: string[];
	onEnterModelSelectionMode: () => void;
	onEnterModelDatabaseMode: () => void;
	onEnterSettingsMode: (tab?: SettingsTabId) => void;
	onEnterExplorerMode: () => void;
	onEnterIdeSelectionMode: () => void;
	onEnterTune: () => void;
	onEnterCheckpointLoadMode: (
		checkpoints: CheckpointListItem[],
		currentMessageCount: number,
	) => void;
	onEnterSessionSelectorMode?: (showAll?: boolean) => void;
	onResumeSession?: (
		session: Session,
		action?: 'resume' | 'fork',
	) => void | Promise<void>;
	onDeleteSession?: (sessionId: string) => void | Promise<void>;
	onSetSessionPinned?: (
		sessionId: string,
		pinned: boolean,
	) => void | Promise<void>;
	onShowStatus: () => void;
	onHandleChatMessage: (
		message: string,
		displayValue?: string,
		images?: ImageAttachment[],
		historyMessages?: Message[],
		replaceFrom?: number,
	) => Promise<void>;
	/**
	 * Runs the `user-prompt-submit` hook on the text a custom command or MCP
	 * prompt expanded to, just before it goes to `onHandleChatMessage`. Resolves
	 * to the text to send (with hook context folded in), or `null` when a hook
	 * blocked it.
	 */
	gateExpandedPrompt?: (prompt: string) => Promise<string | null>;
	onSwitchModel?: (provider: string, model: string) => Promise<boolean>;
	onSwitchMode?: (mode: DevelopmentMode) => void;
	onAddToChatQueue: (component: React.ReactNode) => void;
	setLiveComponent: (component: React.ReactNode) => void;
	setBtwPanel?: (component: React.ReactNode) => void;
	setLiveComponentCapturesInput: (value: boolean) => void;
	setIsToolExecuting: (value: boolean) => void;
	onCommandComplete?: () => void;
	setMessages: (messages: Message[]) => void;
	appendMessages?: (messages: Message[]) => void;
	messages: Message[];
	provider: string;
	providerConfig: AIProviderConfig | null;
	client: import('./core').LLMClient | null;
	model: string;
	theme: string;
	updateInfo: UpdateInfo | null;
	getMessageTokens: (message: Message) => number;
	tune?: TuneConfig;
	developmentMode?: DevelopmentMode;
	lastApiUsage?: ApiUsageSnapshot | null;
	apiCallHistory?: ApiCallRecord[];
	/** Record an out-of-band API call (e.g. /btw) so /usage and stats stay honest. */
	onApiCallComplete?: (record: ApiCallRecord) => void;
	sessionId?: string;
}
