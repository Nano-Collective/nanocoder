import {homedir} from 'node:os';
import * as path from 'node:path';
import test from 'ava';
import {getAppDataPath, getCachePath, getConfigPath, getLogPath} from './platform-dirs';

// The basic getAppDataPath/getConfigPath behaviour is pinned in paths.spec.ts;
// this file also pins the empty/relative environment handling for all four.

console.log('\nplatform-dirs.spec.ts');

const ORIGINAL_PLATFORM = process.platform;
const ORIGINAL_ENV = {...process.env};

function withEnvironment(
	platform: NodeJS.Platform,
	env: Record<string, string | undefined>,
	run: () => void,
) {
	Object.defineProperty(process, 'platform', {
		value: platform,
		configurable: true,
	});
	for (const key of [
		'APPDATA', 'NANOCODER_CONFIG_DIR', 'NANOCODER_DATA_DIR', 'NANOCODER_LOG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
		'XDG_STATE_HOME',
		'XDG_CACHE_HOME',
		'LOCALAPPDATA',
	]) {
		delete process.env[key];
	}
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) process.env[key] = value;
	}
	try {
		run();
	} finally {
		for (const key of Object.keys(process.env)) {
			if (!(key in ORIGINAL_ENV)) delete process.env[key];
		}
		for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
			process.env[key] = value as string;
		}
		Object.defineProperty(process, 'platform', {
			value: ORIGINAL_PLATFORM,
			configurable: true,
		});
	}
}

const home = homedir();

test.serial('getLogPath honours NANOCODER_LOG_DIR on every platform', t => {
	for (const platform of ['darwin', 'linux', 'win32'] as const) {
		withEnvironment(platform, {NANOCODER_LOG_DIR: '/custom/logs'}, () => {
			t.is(getLogPath(), '/custom/logs');
		});
	}
});

test.serial('getLogPath keeps its per-platform defaults', t => {
	withEnvironment('darwin', {}, () => {
		t.is(getLogPath(), path.join(home, 'Library', 'Logs', 'nanocoder'));
	});
	withEnvironment('linux', {}, () => {
		t.is(
			getLogPath(),
			path.join(home, '.local', 'state', 'nanocoder', 'logs'),
		);
	});
	withEnvironment('linux', {XDG_STATE_HOME: '/state'}, () => {
		t.is(getLogPath(), path.join('/state', 'nanocoder', 'logs'));
	});
	withEnvironment('win32', {LOCALAPPDATA: 'C:\\Local'}, () => {
		t.is(getLogPath(), path.join('C:\\Local', 'nanocoder', 'logs'));
	});
	withEnvironment('win32', {}, () => {
		t.is(
			getLogPath(),
			path.join(home, 'AppData', 'Local', 'nanocoder', 'logs'),
		);
	});
});

test.serial('getCachePath honours XDG_CACHE_HOME on every platform', t => {
	for (const platform of ['darwin', 'linux', 'win32'] as const) {
		withEnvironment(platform, {XDG_CACHE_HOME: '/xdg-cache'}, () => {
			t.is(getCachePath(), path.join('/xdg-cache', 'nanocoder'));
		});
	}
});

test.serial('getCachePath uses each platform cache directory by default', t => {
	withEnvironment('darwin', {}, () => {
		t.is(getCachePath(), path.join(home, 'Library', 'Caches', 'nanocoder'));
	});
	withEnvironment('linux', {}, () => {
		t.is(getCachePath(), path.join(home, '.cache', 'nanocoder'));
	});
	withEnvironment('win32', {LOCALAPPDATA: 'C:\\Local'}, () => {
		t.is(getCachePath(), path.join('C:\\Local', 'nanocoder', 'cache'));
	});
	withEnvironment('win32', {}, () => {
		t.is(
			getCachePath(),
			path.join(home, 'AppData', 'Local', 'nanocoder', 'cache'),
		);
	});
});


test.serial('empty APPDATA falls back to the roaming profile directory', t => {
	withEnvironment('win32', {APPDATA: ''}, () => {
		const expected = path.join(home, 'AppData', 'Roaming', 'nanocoder');
		t.is(getConfigPath(), expected);
		t.is(getAppDataPath(), expected);
	});
});

test.serial('empty XDG directories fall back to their defaults', t => {
	withEnvironment(
		'linux',
		{XDG_CONFIG_HOME: '', XDG_DATA_HOME: '', XDG_CACHE_HOME: ''},
		() => {
			t.is(getConfigPath(), path.join(home, '.config', 'nanocoder'));
			t.is(
				getAppDataPath(),
				path.join(home, '.local', 'share', 'nanocoder'),
			);
			t.is(getCachePath(), path.join(home, '.cache', 'nanocoder'));
		},
	);
});

test.serial('relative NANOCODER overrides are resolved to absolute paths', t => {
	withEnvironment(
		'linux',
		{
			NANOCODER_CONFIG_DIR: 'relative-config',
			NANOCODER_DATA_DIR: 'relative-data',
			NANOCODER_LOG_DIR: 'relative-logs',
		},
		() => {
			t.is(getConfigPath(), path.resolve('relative-config'));
			t.is(getAppDataPath(), path.resolve('relative-data'));
			t.is(getLogPath(), path.resolve('relative-logs'));
		},
	);
});

test.serial('relative XDG directories are resolved to absolute paths', t => {
	withEnvironment(
		'linux',
		{XDG_DATA_HOME: 'relative-data', XDG_CACHE_HOME: 'relative-cache'},
		() => {
			t.is(
				getAppDataPath(),
				path.join(path.resolve('relative-data'), 'nanocoder'),
			);
			t.is(
				getCachePath(),
				path.join(path.resolve('relative-cache'), 'nanocoder'),
			);
		},
	);
});
