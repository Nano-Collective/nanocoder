import childProcess from 'child_process';
import test from 'ava';
import {
	buildDarwinNotificationArgs,
	buildTerminalNotification,
	buildWindowsNotificationPayload,
	getNotificationsConfig,
	resolveNotificationMethod,
	sendNotification,
	setNotificationsConfig,
	setTerminalNotifierPathForTests,
} from './notifications';
import type {NotificationsConfig} from '@/types/config';

console.log('\nnotifications.spec.ts');

const SSH_ENV_KEYS = ['SSH_CONNECTION', 'SSH_TTY'] as const;
const savedSshEnv: Record<(typeof SSH_ENV_KEYS)[number], string | undefined> = {
	SSH_CONNECTION: undefined,
	SSH_TTY: undefined,
};

test.beforeEach(() => {
	for (const key of SSH_ENV_KEYS) {
		savedSshEnv[key] = process.env[key];
		delete process.env[key];
	}
});

test.afterEach.always(() => {
	for (const key of SSH_ENV_KEYS) {
		if (savedSshEnv[key] === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = savedSshEnv[key];
		}
	}
});

// ============================================================================
// setNotificationsConfig / getNotificationsConfig Tests
// ============================================================================

test.serial('getNotificationsConfig returns default config initially', (t) => {
	const config = getNotificationsConfig();
	t.false(config.enabled);
	t.true(config.events?.toolConfirmation);
	t.true(config.events?.questionPrompt);
	t.true(config.events?.generationComplete);
});

test.serial('setNotificationsConfig updates config', (t) => {
	const custom: NotificationsConfig = {
		enabled: true,
		sound: true,
		events: {
			toolConfirmation: true,
			questionPrompt: false,
			generationComplete: true,
		},
	};
	setNotificationsConfig(custom);
	const config = getNotificationsConfig();
	t.true(config.enabled);
	t.true(config.sound);
	t.false(config.events?.questionPrompt);
});

test.serial(
	'setNotificationsConfig keeps default events missing from the config',
	(t) => {
		setNotificationsConfig({enabled: true});
		const config = getNotificationsConfig();
		t.true(config.events?.toolConfirmation);
		t.true(config.events?.questionPrompt);
		t.true(config.events?.generationComplete);
		t.true(config.events?.triggeredRunComplete);

		setNotificationsConfig({
			enabled: true,
			events: {questionPrompt: false},
		});
		const partial = getNotificationsConfig();
		t.false(partial.events?.questionPrompt);
		t.true(partial.events?.toolConfirmation);
		t.true(partial.events?.triggeredRunComplete);
	},
);

// ============================================================================
// sendNotification Tests
// ============================================================================

test.serial('sendNotification does nothing when disabled', (t) => {
	setNotificationsConfig({enabled: false});
	// Should not throw — silently returns
	t.notThrows(() => sendNotification('toolConfirmation'));
	t.notThrows(() => sendNotification('questionPrompt'));
	t.notThrows(() => sendNotification('generationComplete'));
});

test.serial('sendNotification does nothing when event is disabled', (t) => {
	setNotificationsConfig({
		enabled: true,
		events: {
			toolConfirmation: false,
			questionPrompt: false,
			generationComplete: false,
		},
	});
	t.notThrows(() => sendNotification('toolConfirmation'));
	t.notThrows(() => sendNotification('questionPrompt'));
	t.notThrows(() => sendNotification('generationComplete'));
});

test.serial(
	'sendNotification does not throw when enabled with valid event',
	(t) => {
		setNotificationsConfig({
			enabled: true,
			events: {
				toolConfirmation: true,
				questionPrompt: true,
				generationComplete: true,
			},
		});
		// These will attempt to fire native notifications (fire-and-forget)
		// so they should not throw regardless of platform
		t.notThrows(() => sendNotification('toolConfirmation'));
		t.notThrows(() => sendNotification('questionPrompt'));
		t.notThrows(() => sendNotification('generationComplete'));
	},
);

test.serial('sendNotification uses custom messages when provided', (t) => {
	setNotificationsConfig({
		enabled: true,
		events: {
			toolConfirmation: true,
		},
		customMessages: {
			toolConfirmation: {
				title: 'Custom Title',
				message: 'Custom message body',
			},
		},
	});
	// Should not throw — custom messages are used internally
	t.notThrows(() => sendNotification('toolConfirmation'));
});

test.serial('sendNotification handles undefined events gracefully', (t) => {
	setNotificationsConfig({
		enabled: true,
		// No events specified — should treat as falsy
	});
	t.notThrows(() => sendNotification('toolConfirmation'));
});

// ============================================================================
// macOS / Darwin Notification Tests
// ============================================================================

test.serial(
	'buildDarwinNotificationArgs generates static script and out-of-band arguments',
	(t) => {
		const title = 'Test Title with "quotes" & \\backslashes';
		const message = 'Line 1\nLine 2 with special $chars and `backticks` 🚀';

		const args = buildDarwinNotificationArgs(title, message, false);

		t.is(args[0], '-e');
		t.true(args[1].includes('on run argv'));
		t.true(
			args[1].includes(
				'display notification (item 2 of argv) with title (item 1 of argv)',
			),
		);
		t.false(args[1].includes('sound name'));
		t.is(args[2], title);
		t.is(args[3], message);
	},
);

test.serial(
	'buildDarwinNotificationArgs includes sound name clause when sound is true',
	(t) => {
		const args = buildDarwinNotificationArgs('Title', 'Message', true);
		t.true(args[1].includes('sound name "default"'));
	},
);

test.serial(
	'buildDarwinNotificationArgs safely preserves newlines, quotes, backslashes and unicode',
	(t) => {
		const testCases = [
			{
				title: 'Title with\nmultiple\nnewlines',
				message: 'Message with\r\nnewlines and \ttabs',
			},
			{
				title: 'Title with "double" and \'single\' quotes and `backticks`',
				message: 'Message with "double" and \'single\' quotes and `backticks`',
			},
			{
				title: 'Title with \\ backslashes \\\\ and $variables',
				message: 'Message with \\ backslashes \\\\ and $variables',
			},
			{
				title: '🚀 Emoji and Unicode 你好世界',
				message: 'Message with 🌟 emoji and Special Unicode: äöüß',
			},
		];

		for (const tc of testCases) {
			const args = buildDarwinNotificationArgs(tc.title, tc.message);
			t.is(args[2], tc.title);
			t.is(args[3], tc.message);
		}
	},
);

test.serial(
	'sendNotification on darwin invokes osascript with positional arguments when terminal-notifier is absent',
	(t) => {
		const originalPlatform = process.platform;
		const originalExecFile = childProcess.execFile;
		let executedCommand = '';
		let executedArgs: string[] = [];

		// Spy on childProcess.execFile
		// biome-ignore lint/suspicious/noExplicitAny: test stub
		(childProcess.execFile as any) = (
			command: string,
			args: string[],
			optionsOrCallback: any,
			callback?: any,
		) => {
			executedCommand = command;
			executedArgs = args;
			const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
			if (typeof cb === 'function') {
				cb(null, '', '');
			}
		};

		Object.defineProperty(process, 'platform', {
			value: 'darwin',
			configurable: true,
		});
		setTerminalNotifierPathForTests(null);

		try {
			setNotificationsConfig({
				enabled: true,
				sound: true,
				events: {generationComplete: true},
				customMessages: {
					generationComplete: {
						title: 'Darwin Title with\nnewlines & "quotes"',
						message: 'Darwin Message with\nnewlines & "quotes" 🚀',
					},
				},
			});

			t.notThrows(() => sendNotification('generationComplete'));

			t.is(executedCommand, 'osascript');
			t.is(executedArgs[0], '-e');
			t.true(executedArgs[1].includes('on run argv'));
			t.true(executedArgs[1].includes('sound name "default"'));
			t.is(executedArgs[2], 'Darwin Title with\nnewlines & "quotes"');
			t.is(executedArgs[3], 'Darwin Message with\nnewlines & "quotes" 🚀');
		} finally {
			setTerminalNotifierPathForTests(undefined);
			childProcess.execFile = originalExecFile;
			Object.defineProperty(process, 'platform', {
				value: originalPlatform,
				configurable: true,
			});
		}
	},
);

test.serial(
	'sendNotification on darwin invokes terminal-notifier when available',
	(t) => {
		const originalPlatform = process.platform;
		const originalExecFile = childProcess.execFile;
		let executedCommand = '';
		let executedArgs: string[] = [];

		// Spy on childProcess.execFile
		// biome-ignore lint/suspicious/noExplicitAny: test stub
		(childProcess.execFile as any) = (
			command: string,
			args: string[],
			optionsOrCallback: any,
			callback?: any,
		) => {
			executedCommand = command;
			executedArgs = args;
			const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
			if (typeof cb === 'function') {
				cb(null, '', '');
			}
		};

		Object.defineProperty(process, 'platform', {
			value: 'darwin',
			configurable: true,
		});
		setTerminalNotifierPathForTests('/opt/homebrew/bin/terminal-notifier');

		try {
			setNotificationsConfig({
				enabled: true,
				sound: true,
				events: {generationComplete: true},
				customMessages: {
					generationComplete: {
						title: 'Darwin Title with\nnewlines & "quotes"',
						message: 'Darwin Message with\nnewlines & "quotes" 🚀',
					},
				},
			});

			t.notThrows(() => sendNotification('generationComplete'));

			t.is(executedCommand, '/opt/homebrew/bin/terminal-notifier');
			t.true(executedArgs.includes('-title'));
			t.true(executedArgs.includes('Darwin Title with\nnewlines & "quotes"'));
			t.true(executedArgs.includes('-message'));
			t.true(executedArgs.includes('Darwin Message with\nnewlines & "quotes" 🚀'));
			t.true(executedArgs.includes('-sound'));
			t.true(executedArgs.includes('default'));
		} finally {
			setTerminalNotifierPathForTests(undefined);
			childProcess.execFile = originalExecFile;
			Object.defineProperty(process, 'platform', {
				value: originalPlatform,
				configurable: true,
			});
		}
	},
);

// ============================================================================
// Windows Notification Tests & Security Verification
// ============================================================================

test.serial(
	'buildWindowsNotificationPayload generates static script and out-of-band env vars',
	(t) => {
		const title = 'Test Title `whoami` & $env:TEMP';
		const message = 'Line 1\nLine 2 with "quotes" and \'single quotes\' 🚀';

		const payload = buildWindowsNotificationPayload(title, message);

		t.is(payload.command, 'powershell');
		t.is(payload.args[0], '-NoProfile');
		t.is(payload.args[1], '-NonInteractive');
		t.is(payload.args[2], '-EncodedCommand');
		t.true(payload.options.windowsHide);

		// Verify encoded script decodes properly and does not interpolate user strings
		const decodedScript = Buffer.from(payload.args[3], 'base64').toString(
			'utf16le',
		);
		t.true(decodedScript.includes('System.Windows.Forms.NotifyIcon'));
		t.true(decodedScript.includes('$env:NANOCODER_NOTIFICATION_TITLE'));
		t.true(decodedScript.includes('$env:NANOCODER_NOTIFICATION_MESSAGE'));

		// Verify title and message env vars are passed verbatim
		t.is(payload.options.env.NANOCODER_NOTIFICATION_TITLE, title);
		t.is(payload.options.env.NANOCODER_NOTIFICATION_MESSAGE, message);
	},
);

test.serial(
	'buildWindowsNotificationPayload safely preserves edge case characters in env vars',
	(t) => {
		const injectionTitles = [
			'`whoami`',
			'$(Get-Process)',
			'$env:USERPROFILE',
			"'; Remove-Item -Recurse C:\\; '",
			'Title with "double quotes" and \'single quotes\'',
			'Emoji 🚀 and Unicode 你好世界',
		];

		for (const title of injectionTitles) {
			const payload = buildWindowsNotificationPayload(title, 'sample message');

			// Payload env var must match exact literal text
			t.is(payload.options.env.NANOCODER_NOTIFICATION_TITLE, title);
		}
	},
);

test.serial(
	'sendNotification handles win32 platform gracefully and invokes static powershell command',
	(t) => {
		const originalPlatform = process.platform;
		const originalExecFile = childProcess.execFile;
		let executedCommand = '';
		let executedArgs: string[] = [];
		let executedOptions: {windowsHide?: boolean; env?: NodeJS.ProcessEnv} = {};

		// Spy on childProcess.execFile
		// biome-ignore lint/suspicious/noExplicitAny: test stub
		(childProcess.execFile as any) = (
			command: string,
			args: string[],
			options: any,
			callback: any,
		) => {
			executedCommand = command;
			executedArgs = args;
			executedOptions = options;
			if (typeof options === 'function') {
				options();
			} else if (typeof callback === 'function') {
				callback();
			}
		};

		Object.defineProperty(process, 'platform', {
			value: 'win32',
			configurable: true,
		});

		try {
			setNotificationsConfig({
				enabled: true,
				events: {generationComplete: true},
				customMessages: {
					generationComplete: {
						title: '`whoami`',
						message: 'Test message $(dir)',
					},
				},
			});

			t.notThrows(() => sendNotification('generationComplete'));

			t.is(executedCommand, 'powershell');
			t.is(executedArgs[0], '-NoProfile');
			t.is(executedArgs[1], '-NonInteractive');
			t.is(executedArgs[2], '-EncodedCommand');
			t.true(executedOptions.windowsHide);
			t.is(executedOptions.env?.NANOCODER_NOTIFICATION_TITLE, '`whoami`');
			t.is(
				executedOptions.env?.NANOCODER_NOTIFICATION_MESSAGE,
				'Test message $(dir)',
			);
		} finally {
			childProcess.execFile = originalExecFile;
			Object.defineProperty(process, 'platform', {
				value: originalPlatform,
				configurable: true,
			});
		}
	},
);

// ============================================================================
// Terminal Bell Tests
// ============================================================================

const BELL = '\x07';

function capturingStdout(isTTY: boolean): {get: () => string; restore: () => void} {
	const originalWrite = process.stdout.write.bind(process.stdout);
	const originalIsTTY = process.stdout.isTTY;
	let buffer = '';
	process.stdout.isTTY = isTTY;
	// biome-ignore lint/suspicious/noExplicitAny: matching Node's overloaded write signature
	(process.stdout.write as any) = (chunk: any) => {
		buffer += typeof chunk === 'string' ? chunk : chunk.toString();
		return true;
	};
	return {
		get: () => buffer,
		restore: () => {
			process.stdout.write = originalWrite;
			process.stdout.isTTY = originalIsTTY;
		},
	};
}

function bellFor(config: NotificationsConfig, isTTY = true): string {
	setNotificationsConfig(config);
	const stdout = capturingStdout(isTTY);
	try {
		sendNotification('generationComplete');
	} finally {
		stdout.restore();
	}
	return stdout.get();
}

test.serial('sendNotification rings the terminal bell when bell is enabled', (t) => {
	const written = bellFor({
		enabled: true,
		bell: true,
		events: {generationComplete: true},
	});
	t.true(written.includes(BELL));
});

test.serial('sendNotification does not ring the bell when bell is off', (t) => {
	const written = bellFor({
		enabled: true,
		events: {generationComplete: true},
	});
	t.false(written.includes(BELL));
});

test.serial('sendNotification does not ring the bell for a disabled event', (t) => {
	const written = bellFor({
		enabled: true,
		bell: true,
		events: {generationComplete: false},
	});
	t.false(written.includes(BELL));
});

test.serial('sendNotification does not ring the bell when notifications are disabled', (t) => {
	const written = bellFor({
		enabled: false,
		bell: true,
		events: {generationComplete: true},
	});
	t.false(written.includes(BELL));
});

test.serial('sendNotification does not ring the bell when stdout is not a TTY', (t) => {
	// Piped output (CI, redirected logs) must not collect stray control chars
	const written = bellFor(
		{enabled: true, bell: true, events: {generationComplete: true}},
		false,
	);
	t.false(written.includes(BELL));
});

// ============================================================================
// Linux & Daemon Notification Tests
// ============================================================================

test.serial('sendNotification on linux invokes notify-send', (t) => {
	const originalPlatform = process.platform;
	const originalExecFile = childProcess.execFile;
	let executedCommand = '';
	let executedArgs: string[] = [];

	// biome-ignore lint/suspicious/noExplicitAny: test stub
	(childProcess.execFile as any) = (
		command: string,
		args: string[],
		optionsOrCallback: any,
		callback?: any,
	) => {
		executedCommand = command;
		executedArgs = args;
		const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
		if (typeof cb === 'function') {
			cb(null, '', '');
		}
	};

	Object.defineProperty(process, 'platform', {
		value: 'linux',
		configurable: true,
	});

	try {
		setNotificationsConfig({
			enabled: true,
			events: {triggeredRunComplete: true},
		});

		t.notThrows(() => sendNotification('triggeredRunComplete'));
		t.is(executedCommand, 'notify-send');
		t.true(executedArgs.length >= 2);
	} finally {
		childProcess.execFile = originalExecFile;
		Object.defineProperty(process, 'platform', {
			value: originalPlatform,
			configurable: true,
		});
	}
});

test.serial('sendNotification logs to console when NANOCODER_DAEMON_PROCESS is set', (t) => {
	const prevEnv = process.env.NANOCODER_DAEMON_PROCESS;
	process.env.NANOCODER_DAEMON_PROCESS = 'true';
	const originalLog = console.log;
	let logged = '';
	console.log = (...args: unknown[]) => {
		logged += args.join(' ');
	};

	try {
		setNotificationsConfig({
			enabled: true,
			events: {generationComplete: true},
		});
		sendNotification('generationComplete');
		t.true(logged.includes('Notification fired: event=generationComplete'));
	} finally {
		console.log = originalLog;
		if (prevEnv === undefined) {
			delete process.env.NANOCODER_DAEMON_PROCESS;
		} else {
			process.env.NANOCODER_DAEMON_PROCESS = prevEnv;
		}
	}
});

// ============================================================================
// Delivery method & terminal escape sequence Tests
// ============================================================================

const ESC = '\x1b';
const ST = `${ESC}\\`;

const TERMINAL_ENV_KEYS = [
	'SSH_CONNECTION',
	'SSH_TTY',
	'TMUX',
	'TERM',
	'TERM_PROGRAM',
	'KITTY_WINDOW_ID',
	'WT_SESSION',
];

function withEnv<T>(overrides: Record<string, string>, run: () => T): T {
	const saved = Object.fromEntries(
		TERMINAL_ENV_KEYS.map(key => [key, process.env[key]]),
	);
	for (const key of TERMINAL_ENV_KEYS) {
		delete process.env[key];
	}
	Object.assign(process.env, overrides);
	try {
		return run();
	} finally {
		for (const key of TERMINAL_ENV_KEYS) {
			if (saved[key] === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = saved[key];
			}
		}
	}
}

function stubChildProcess(): {
	execFileCalls: string[];
	execCalls: {command: string; env?: NodeJS.ProcessEnv}[];
	restore: () => void;
} {
	const originalExecFile = childProcess.execFile;
	const originalExec = childProcess.exec;
	const execFileCalls: string[] = [];
	const execCalls: {command: string; env?: NodeJS.ProcessEnv}[] = [];
	// biome-ignore lint/suspicious/noExplicitAny: test stub
	(childProcess.execFile as any) = (command: string) => {
		execFileCalls.push(command);
	};
	// biome-ignore lint/suspicious/noExplicitAny: test stub
	(childProcess.exec as any) = (
		command: string,
		options: {env?: NodeJS.ProcessEnv},
	) => {
		execCalls.push({command, env: options?.env});
	};
	return {
		execFileCalls,
		execCalls,
		restore: () => {
			childProcess.execFile = originalExecFile;
			childProcess.exec = originalExec;
		},
	};
}

function deliver(
	config: Partial<NotificationsConfig>,
	env: Record<string, string> = {},
	isTTY = true,
): {written: string; execFileCalls: string[]; execCalls: ReturnType<typeof stubChildProcess>['execCalls']} {
	setNotificationsConfig({
		enabled: true,
		events: {generationComplete: true},
		customMessages: {generationComplete: {title: 'Title', message: 'Body'}},
		...config,
	});
	const stub = stubChildProcess();
	const stdout = capturingStdout(isTTY);
	try {
		withEnv(env, () => sendNotification('generationComplete'));
	} finally {
		stdout.restore();
		stub.restore();
	}
	return {
		written: stdout.get(),
		execFileCalls: stub.execFileCalls,
		execCalls: stub.execCalls,
	};
}

test.serial('resolveNotificationMethod keeps the OS notifier for a local auto session', (t) => {
	t.is(resolveNotificationMethod('auto', {}), 'os');
	t.is(resolveNotificationMethod(undefined, {}), 'os');
});

test.serial('resolveNotificationMethod prefers the terminal for auto over SSH', (t) => {
	t.is(resolveNotificationMethod('auto', {SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22'}), 'terminal');
	t.is(resolveNotificationMethod('auto', {SSH_TTY: '/dev/pts/1'}), 'terminal');
	t.is(resolveNotificationMethod(undefined, {SSH_TTY: '/dev/pts/1'}), 'terminal');
});

test.serial('resolveNotificationMethod honours an explicit method even over SSH', (t) => {
	const ssh = {SSH_TTY: '/dev/pts/1'};
	t.is(resolveNotificationMethod('os', ssh), 'os');
	t.is(resolveNotificationMethod('bell', ssh), 'bell');
	t.is(resolveNotificationMethod('command', ssh), 'command');
	t.is(resolveNotificationMethod('terminal', {}), 'terminal');
});

test.serial('resolveNotificationMethod treats an unknown method as auto', (t) => {
	// biome-ignore lint/suspicious/noExplicitAny: hand-edited preferences value
	t.is(resolveNotificationMethod('banana' as any, {}), 'os');
	// biome-ignore lint/suspicious/noExplicitAny: hand-edited preferences value
	t.is(resolveNotificationMethod('toString' as any, {SSH_TTY: '/dev/pts/1'}), 'terminal');
});

const OSC9 = `${ESC}]9;Title: Body\x07`;
const OSC777 = `${ESC}]777;notify;Title;Body\x07`;
const OSC99 = `${ESC}]99;i=1:d=0;Title${ST}${ESC}]99;i=1:p=body;Body${ST}`;

const protocolCases: [string, Record<string, string>, string][] = [
	['an unknown terminal', {TERM: 'xterm-256color'}, OSC9],
	['iTerm2', {TERM_PROGRAM: 'iTerm.app'}, OSC9],
	['Windows Terminal', {WT_SESSION: 'abc'}, OSC9],
	['Kitty by window id', {KITTY_WINDOW_ID: '1', TERM: 'xterm-256color'}, OSC99],
	['Kitty by TERM', {TERM: 'xterm-kitty'}, OSC99],
	['WezTerm', {TERM_PROGRAM: 'WezTerm'}, OSC777],
	['Ghostty', {TERM_PROGRAM: 'ghostty'}, OSC777],
	['foot', {TERM: 'foot'}, OSC777],
	['rxvt-unicode', {TERM: 'rxvt-unicode-256color'}, OSC777],
];

for (const [name, env, expected] of protocolCases) {
	test.serial(`buildTerminalNotification picks the sequence for ${name}`, (t) => {
		t.is(buildTerminalNotification('Title', 'Body', env), expected);
	});
}

test.serial('buildTerminalNotification wraps the sequence in tmux passthrough', (t) => {
	t.is(
		buildTerminalNotification('Title', 'Body', {TMUX: '/tmp/tmux-1000/default,1,0'}),
		`${ESC}Ptmux;${ESC}${ESC}]9;Title: Body\x07${ST}`,
	);
	t.is(
		buildTerminalNotification('Title', 'Body', {
			TMUX: '/tmp/tmux-1000/default,1,0',
			KITTY_WINDOW_ID: '1',
		}),
		`${ESC}Ptmux;${OSC99.replaceAll(ESC, `${ESC}${ESC}`)}${ST}`,
	);
});

test.serial('buildTerminalNotification strips control characters from title and body', (t) => {
	const sequence = buildTerminalNotification(
		`Evil${ESC}]0;pwned\x07Title`,
		'Line 1\nLine 2\r\t\u009b31m\x7f',
		{},
	);
	t.is(sequence, `${ESC}]9;Evil]0;pwnedTitle: Line 1Line 231m\x07`);
	t.is(sequence.split(ESC).length - 1, 1);
});

test.serial('sendNotification with method terminal writes the escape sequence to stdout', (t) => {
	const result = deliver({method: 'terminal'}, {TERM_PROGRAM: 'WezTerm'});
	t.is(result.written, OSC777);
	t.deepEqual(result.execFileCalls, []);
});

test.serial('sendNotification with method terminal writes nothing when stdout is not a TTY', (t) => {
	const result = deliver({method: 'terminal'}, {}, false);
	t.is(result.written, '');
});

test.serial('sendNotification in auto mode over SSH writes to the terminal instead of the OS notifier', (t) => {
	const result = deliver({}, {SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22'});
	t.is(result.written, OSC9);
	t.deepEqual(result.execFileCalls, []);
});

test.serial('sendNotification with method os uses the OS notifier over SSH', (t) => {
	const originalPlatform = process.platform;
	Object.defineProperty(process, 'platform', {value: 'linux', configurable: true});
	try {
		const result = deliver({method: 'os'}, {SSH_TTY: '/dev/pts/1'});
		t.deepEqual(result.execFileCalls, ['notify-send']);
		t.is(result.written, '');
	} finally {
		Object.defineProperty(process, 'platform', {value: originalPlatform, configurable: true});
	}
});

test.serial('sendNotification with method bell rings the bell once and skips the OS notifier', (t) => {
	const result = deliver({method: 'bell', bell: true});
	t.is(result.written, BELL);
	t.deepEqual(result.execFileCalls, []);
});

test.serial('sendNotification with method command runs it with title and message env vars', (t) => {
	const result = deliver({
		method: 'command',
		command: 'ntfy publish mytopic "$NANOCODER_NOTIFICATION_MESSAGE"',
	});
	t.is(result.execCalls.length, 1);
	t.is(result.execCalls[0]?.command, 'ntfy publish mytopic "$NANOCODER_NOTIFICATION_MESSAGE"');
	t.is(result.execCalls[0]?.env?.NANOCODER_NOTIFICATION_TITLE, 'Title');
	t.is(result.execCalls[0]?.env?.NANOCODER_NOTIFICATION_MESSAGE, 'Body');
	t.deepEqual(result.execFileCalls, []);
	t.is(result.written, '');
});

test.serial('sendNotification with method command and no command does nothing', (t) => {
	const result = deliver({method: 'command'});
	t.deepEqual(result.execCalls, []);
	t.deepEqual(result.execFileCalls, []);
});
// Reset config after all tests
test.after.always(() => {
	setNotificationsConfig({enabled: false});
});
