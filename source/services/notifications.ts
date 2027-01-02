import childProcess, {execSync} from 'child_process';
import {existsSync} from 'fs';
import {basename, dirname, join} from 'path';
import {fileURLToPath} from 'url';
import type {NotificationMethod, NotificationsConfig} from '@/types/config';
import {notifyInfo} from '@/utils/message-queue-core';

export type NotificationEvent =
	| 'toolConfirmation'
	| 'questionPrompt'
	| 'generationComplete'
	| 'triggeredRunComplete'
	| 'ciFailureDetected'
	| 'ciInvestigationComplete';

const DEFAULT_CONFIG: NotificationsConfig = {
	enabled: false,
	events: {
		toolConfirmation: true,
		questionPrompt: true,
		generationComplete: true,
		triggeredRunComplete: true,
		ciFailureDetected: true,
		ciInvestigationComplete: true,
	},
};

let _config: NotificationsConfig = DEFAULT_CONFIG;

// Merge over the defaults so a partial `events` block (or none at all, or a
// preferences file saved before a newer event existed) keeps the unlisted
// events on instead of silently disabling them.
export function setNotificationsConfig(config: NotificationsConfig): void {
	_config = {
		...DEFAULT_CONFIG,
		...config,
		events: {...DEFAULT_CONFIG.events, ...config.events},
	};
}

export function getNotificationsConfig(): NotificationsConfig {
	return _config;
}

const EVENT_MESSAGES: Record<
	NotificationEvent,
	{title: (projectName: string) => string; message: string}
> = {
	toolConfirmation: {
		title: projectName => `Tool Confirmation Required in ${projectName}`,
		message: 'Nanocoder is waiting for you to approve a tool call.',
	},
	questionPrompt: {
		title: projectName => `Question From Agent in ${projectName}`,
		message: 'Nanocoder has a question and is waiting for your response.',
	},
	generationComplete: {
		title: projectName => `Response Ready in ${projectName}`,
		message: 'Nanocoder has finished generating a response.',
	},
	triggeredRunComplete: {
		title: projectName => `Triggered Run Completed in ${projectName}`,
		message: 'A skill subscription fired and its target finished running.',
	},
	ciFailureDetected: {
		title: projectName => `CI Failure Detected in ${projectName}`,
		message: 'A CI run failed. Investigating…',
	},
	ciInvestigationComplete: {
		title: projectName => `CI Investigation Complete in ${projectName}`,
		message:
			'Nanocoder finished diagnosing a CI failure — see the daemon log or PR comment.',
	},
};

// Resolve the icon path relative to this module's location
let _iconPath: string | null | undefined;
function getIconPath(): string | null {
	if (_iconPath !== undefined) {
		return _iconPath;
	}
	try {
		const __filename = fileURLToPath(import.meta.url);
		const __dirname = dirname(__filename);
		// assets/ ships in the npm package; plugins/ only exists in a checkout.
		const candidates = [
			join(__dirname, '../../assets/nanocoder-icon.png'),
			join(__dirname, '../../plugins/vscode/media/icon.png'),
		];
		_iconPath = candidates.find(candidate => existsSync(candidate)) ?? null;
	} catch {
		_iconPath = null;
	}
	return _iconPath;
}

// Check for terminal-notifier in PATH (cached)
let _terminalNotifierPath: string | null | undefined;
let _terminalNotifierHinted = false;

/** @internal Test helper to override or reset the cached terminal-notifier path */
export function setTerminalNotifierPathForTests(
	path: string | null | undefined,
): void {
	_terminalNotifierPath = path;
}

function getTerminalNotifierPath(): string | null {
	if (_terminalNotifierPath !== undefined) {
		return _terminalNotifierPath;
	}
	try {
		_terminalNotifierPath = execSync('which terminal-notifier', {
			encoding: 'utf-8',
			timeout: 2000,
			stdio: ['pipe', 'pipe', 'pipe'],
		}).trim();
	} catch {
		_terminalNotifierPath = null;
	}
	return _terminalNotifierPath;
}

export function buildDarwinNotificationArgs(
	title: string,
	message: string,
	sound = false,
): string[] {
	const soundClause = sound ? ' sound name "default"' : '';
	const script = `on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)${soundClause}\nend run`;
	return ['-e', script, title, message];
}

function sendDarwin(title: string, message: string): void {
	const tnPath = getTerminalNotifierPath();

	if (tnPath) {
		const args = ['-title', title, '-message', message];
		const iconPath = getIconPath();
		if (iconPath) {
			args.push('-contentImage', iconPath);
		}
		if (_config.sound) {
			args.push('-sound', 'default');
		}
		childProcess.execFile(tnPath, args, () => {});
		return;
	}

	// Hint once that terminal-notifier gives a better experience
	if (!_terminalNotifierHinted) {
		_terminalNotifierHinted = true;
		notifyInfo(
			'Install terminal-notifier for better notifications: brew install terminal-notifier',
		);
	}

	// Fallback to osascript with out-of-band arguments
	const args = buildDarwinNotificationArgs(title, message, _config.sound);
	childProcess.execFile('osascript', args, () => {});
}

function sendLinux(title: string, message: string): void {
	const args: string[] = [];
	const iconPath = getIconPath();
	if (iconPath) {
		args.push('-i', iconPath);
	}
	args.push(title, message);
	childProcess.execFile('notify-send', args, () => {});
}

const WINDOWS_NOTIFICATION_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = [System.Drawing.SystemIcons]::Information
$notify.BalloonTipTitle = $env:NANOCODER_NOTIFICATION_TITLE
$notify.BalloonTipText = $env:NANOCODER_NOTIFICATION_MESSAGE
$notify.Visible = $true
$notify.ShowBalloonTip(5000)
Start-Sleep -Seconds 1
$notify.Dispose()
`.trim();

const WINDOWS_NOTIFICATION_ENCODED_COMMAND = Buffer.from(
	WINDOWS_NOTIFICATION_SCRIPT,
	'utf16le',
).toString('base64');

export function buildWindowsNotificationPayload(
	title: string,
	message: string,
): {
	command: string;
	args: string[];
	options: {
		windowsHide: boolean;
		env: NodeJS.ProcessEnv;
	};
} {
	return {
		command: 'powershell',
		args: [
			'-NoProfile',
			'-NonInteractive',
			'-EncodedCommand',
			WINDOWS_NOTIFICATION_ENCODED_COMMAND,
		],
		options: {
			windowsHide: true,
			// Explicitly spread process.env: passing custom `env` disables implicit
			// environment inheritance in child_process, and powershell.exe needs
			// standard system vars like SystemRoot, PATH, and TEMP to run.
			env: {
				...process.env,
				NANOCODER_NOTIFICATION_TITLE: title,
				NANOCODER_NOTIFICATION_MESSAGE: message,
			},
		},
	};
}

function sendWindows(title: string, message: string): void {
	const payload = buildWindowsNotificationPayload(title, message);
	childProcess.execFile(
		payload.command,
		payload.args,
		payload.options,
		() => {},
	);
}

const ESC = '\u001b';
const BEL = '\u0007';
const ST = `${ESC}\\`;

// The bell and the OSC sequences are delivered by the terminal emulator itself,
// so they still land over SSH or inside tmux where the desktop notifier daemons
// are not reachable. They go to process.stdout, the stream Ink renders to, in
// one write: they are non-printing, so landing between frames leaves them
// intact.
function writeToTerminal(data: string): void {
	if (!process.stdout.isTTY) {
		return;
	}
	try {
		process.stdout.write(data);
	} catch {
		// stdout can already be closed during shutdown - a missed notification is harmless
	}
}

function ringTerminalBell(): void {
	writeToTerminal(BEL);
}

type TerminalProtocol = 'osc9' | 'osc777' | 'osc99';

// First match wins. Terminals that speak both OSC 9 and OSC 777 get OSC 777
// because it carries a separate title.
const TERMINAL_PROTOCOLS: ReadonlyArray<{
	variable: string;
	pattern: RegExp;
	protocol: TerminalProtocol;
}> = [
	{variable: 'KITTY_WINDOW_ID', pattern: /./, protocol: 'osc99'},
	{variable: 'TERM', pattern: /^xterm-kitty$/, protocol: 'osc99'},
	{
		variable: 'TERM_PROGRAM',
		pattern: /^(WezTerm|ghostty)$/,
		protocol: 'osc777',
	},
	{
		variable: 'TERM',
		pattern: /^(foot|rxvt-unicode|xterm-ghostty)/,
		protocol: 'osc777',
	},
	{variable: 'TERM_PROGRAM', pattern: /^iTerm\.app$/, protocol: 'osc9'},
	{variable: 'WT_SESSION', pattern: /./, protocol: 'osc9'},
];

function detectTerminalProtocol(env: NodeJS.ProcessEnv): TerminalProtocol {
	return (
		TERMINAL_PROTOCOLS.find(({variable, pattern}) =>
			pattern.test(env[variable] ?? ''),
		)?.protocol ?? 'osc9'
	);
}

const TERMINAL_SEQUENCES: Record<
	TerminalProtocol,
	(title: string, message: string) => string
> = {
	osc9: (title, message) => `${ESC}]9;${title}: ${message}${BEL}`,
	osc777: (title, message) => `${ESC}]777;notify;${title};${message}${BEL}`,
	// d=0 marks the title chunk unfinished, so the body chunk with the same id
	// joins the same notification.
	osc99: (title, message) =>
		`${ESC}]99;i=1:d=0;${title}${ST}${ESC}]99;i=1:p=body;${message}${ST}`,
};

// Removes C0, DEL and C1 controls, so title and message text cannot end the
// sequence early or start one of its own.
function stripControlCharacters(text: string): string {
	return text.replace(/\p{Cc}/gu, '');
}

export function buildTerminalNotification(
	title: string,
	message: string,
	env: NodeJS.ProcessEnv,
): string {
	const sequence = TERMINAL_SEQUENCES[detectTerminalProtocol(env)](
		stripControlCharacters(title),
		stripControlCharacters(message),
	);
	if (!env.TMUX) {
		return sequence;
	}
	// tmux passthrough: every ESC inside the wrapped sequence is doubled.
	return `${ESC}Ptmux;${sequence.replaceAll(ESC, `${ESC}${ESC}`)}${ST}`;
}

function sendTerminalNotification(title: string, message: string): void {
	writeToTerminal(buildTerminalNotification(title, message, process.env));
}

function runNotificationCommand(title: string, message: string): void {
	if (!_config.command) {
		return;
	}
	childProcess.exec(
		_config.command,
		{
			env: {
				...process.env,
				NANOCODER_NOTIFICATION_TITLE: title,
				NANOCODER_NOTIFICATION_MESSAGE: message,
			},
		},
		() => {},
	);
}

function sendNativeNotification(title: string, message: string): void {
	switch (process.platform) {
		case 'darwin':
			sendDarwin(title, message);
			break;
		case 'linux':
			sendLinux(title, message);
			break;
		case 'win32':
			sendWindows(title, message);
			break;
	}
}

type DeliveryMethod = Exclude<NotificationMethod, 'auto'>;

const DELIVERY: Record<
	DeliveryMethod,
	(title: string, message: string) => void
> = {
	os: sendNativeNotification,
	terminal: sendTerminalNotification,
	bell: ringTerminalBell,
	command: runNotificationCommand,
};

// The OS notifiers fire on the machine nanocoder runs on, which over SSH is
// not the one the user is looking at. An unknown method from a hand-edited
// preferences file falls back to `auto`.
export function resolveNotificationMethod(
	method: NotificationMethod | undefined,
	env: NodeJS.ProcessEnv,
): DeliveryMethod {
	if (method && method !== 'auto' && Object.hasOwn(DELIVERY, method)) {
		return method;
	}
	return env.SSH_CONNECTION || env.SSH_TTY ? 'terminal' : 'os';
}

export function sendNotification(event: NotificationEvent): void {
	if (!_config.enabled) {
		return;
	}

	if (!_config.events?.[event]) {
		return;
	}

	const custom = _config.customMessages?.[event];
	const projectName = basename(process.cwd());
	const title = custom?.title ?? EVENT_MESSAGES[event].title(projectName);
	const message = custom?.message ?? EVENT_MESSAGES[event].message;

	// Daemon-side observability: the daemon redirects stdout to its log,
	// so this lets `nanocoder daemon logs` confirm whether a notification
	// was actually dispatched (vs. silently suppressed by config). In the
	// TUI, stdout is captured by Ink so this is harmless.
	if (process.env.NANOCODER_DAEMON_PROCESS) {
		console.log(`Notification fired: event=${event} title="${title}"`);
	}

	const method = resolveNotificationMethod(_config.method, process.env);
	if (_config.bell && method !== 'bell') {
		ringTerminalBell();
	}

	DELIVERY[method](title, message);
}
