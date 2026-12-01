import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {writeFileSync} from 'node:fs';
import {
	describeProjectTrust,
	TRUST_FINGERPRINT_VERSION,
} from '@/config/trust/project-trust';
import {loadPreferences, resetPreferencesCache, savePreferences} from '@/config/preferences';
import {isDirectoryTrusted} from '@/config/trust/directory-trust';
import {setMessageQueueSink} from '@/utils/message-queue-core';
import {useDirectoryTrust} from './useDirectoryTrust';

console.log('\nuseDirectoryTrust.spec.tsx');

// Point preferences at a throwaway config dir, with a throwaway project root.
async function withIsolatedPreferences(
	fn: (root: string) => Promise<void>,
): Promise<void> {
	const configDir = await mkdtemp(join(tmpdir(), 'directory-trust-prefs-'));
	const root = await mkdtemp(join(tmpdir(), 'directory-trust-root-'));
	const previous = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = configDir;
	resetPreferencesCache();
	try {
		await fn(root);
	} finally {
		if (previous === undefined) delete process.env.NANOCODER_CONFIG_DIR;
		else process.env.NANOCODER_CONFIG_DIR = previous;
		resetPreferencesCache();
		await rm(configDir, {recursive: true, force: true});
		await rm(root, {recursive: true, force: true});
	}
}

function mountHook(directory: string) {
	const hook: {current?: ReturnType<typeof useDirectoryTrust>} = {};
	function TestComponent() {
		hook.current = useDirectoryTrust(directory);
		return null;
	}
	const instance = render(<TestComponent />);
	return {hook, unmount: instance.unmount};
}

// The same directory spelled un-normalized. Built by concatenation because
// path.join would normalize the `..` away.
const unnormalized = (root: string) => `${root}${sep}sub${sep}..`;

const flush = () => new Promise(resolve => setTimeout(resolve, 30));

// Serial: each test swaps the process-wide NANOCODER_CONFIG_DIR.
test.serial('reports trust exactly as isDirectoryTrusted does', async t => {
	const cases: Array<{
		label: string;
		stored: (root: string) => Array<string | {path: string; fingerprint: string}>;
	}> = [
		{label: 'no entries', stored: () => []},
		{
			label: 'current fingerprint',
			stored: root => [
				{
					path: root,
					fingerprint: describeProjectTrust(root).fingerprint,
					fingerprintVersion: TRUST_FINGERPRINT_VERSION,
				},
			],
		},
		{
			label: 'un-normalized entry',
			stored: root => [
				{
					path: unnormalized(root),
					fingerprint: describeProjectTrust(root).fingerprint,
					fingerprintVersion: TRUST_FINGERPRINT_VERSION,
				},
			],
		},
		{
			label: 'path only',
			stored: root => [root],
		},
		{label: 'unrelated entry', stored: root => [join(root, 'elsewhere')]},
	];

	for (const {label, stored} of cases) {
		await withIsolatedPreferences(async root => {
			savePreferences({trustedDirectories: stored(root)});
			resetPreferencesCache();

			const {hook, unmount} = mountHook(root);
			t.is(
				hook.current?.isTrusted,
				isDirectoryTrusted(root, loadPreferences()),
				`${label}: the hook must agree with isDirectoryTrusted`,
			);
			t.is(hook.current?.isTrustedError, null);
			unmount();
		});
	}
});

test.serial(
	'handleConfirmTrust persists the normalized directory when untrusted',
	async t => {
		await withIsolatedPreferences(async root => {
			const {hook, unmount} = mountHook(unnormalized(root));
			t.false(hook.current?.isTrusted);

			hook.current?.handleConfirmTrust();
			await flush();

			t.true(hook.current?.isTrusted);
			unmount();
			resetPreferencesCache();
			t.deepEqual(loadPreferences().trustedDirectories, [
				{
					path: resolve(root),
					fingerprint: describeProjectTrust(root).fingerprint,
					fingerprintVersion: TRUST_FINGERPRINT_VERSION,
				},
			]);
		});
	},
);

test.serial(
	'handleConfirmTrust does not add an entry for an already-trusted directory',
	async t => {
		await withIsolatedPreferences(async root => {
			// Stored in a form only the shared resolution rule recognises: an
			// exact-string check would miss it and append a duplicate entry.
			const stored = {
				path: unnormalized(root),
				fingerprint: describeProjectTrust(root).fingerprint,
				fingerprintVersion: TRUST_FINGERPRINT_VERSION,
			};
			savePreferences({trustedDirectories: [stored]});
			resetPreferencesCache();

			const {hook, unmount} = mountHook(root);
			t.true(hook.current?.isTrusted);

			hook.current?.handleConfirmTrust();
			await flush();

			unmount();
			resetPreferencesCache();
			t.deepEqual(loadPreferences().trustedDirectories, [stored]);
		});
	},
);

test.serial(
	'handleConfirmTrust saves the fingerprint the prompt showed',
	async t => {
		await withIsolatedPreferences(async root => {
			const shown = describeProjectTrust(root).fingerprint;
			const {hook, unmount} = mountHook(root);

			// A plugin lands while the prompt is still open.
			const plugins = join(root, '.nanocoder', 'plugins');
			await mkdir(plugins, {recursive: true});
			writeFileSync(join(plugins, 'late.mjs'), 'export default {}\n');

			hook.current?.handleConfirmTrust(shown);
			await flush();
			unmount();
			resetPreferencesCache();

			t.deepEqual(loadPreferences().trustedDirectories, [
				{
					path: resolve(root),
					fingerprint: shown,
					fingerprintVersion: TRUST_FINGERPRINT_VERSION,
				},
			]);
			t.false(isDirectoryTrusted(root, loadPreferences()));
		});
	},
);

// Serial: swaps NANOCODER_CONFIG_DIR and NANOCODER_TRUST_DIRECTORY.
test.serial(
	'NANOCODER_TRUST_DIRECTORY=1 trusts and records the directory, like --plain and the daemon',
	async t => {
		await withIsolatedPreferences(async root => {
			const previous = process.env.NANOCODER_TRUST_DIRECTORY;
			process.env.NANOCODER_TRUST_DIRECTORY = '1';
			try {
				const {hook, unmount} = mountHook(root);
				await flush();
				t.true(hook.current?.isTrusted);
				t.is(hook.current?.isTrustedError, null);
				unmount();
				resetPreferencesCache();
				// Persisted with the current fingerprint, so it holds without the env.
				t.true(isDirectoryTrusted(root, loadPreferences()));
			} finally {
				if (previous === undefined) delete process.env.NANOCODER_TRUST_DIRECTORY;
				else process.env.NANOCODER_TRUST_DIRECTORY = previous;
			}
		});
	},
);

test.serial('an untrusted directory stays untrusted without the env var', async t => {
	await withIsolatedPreferences(async root => {
		const previous = process.env.NANOCODER_TRUST_DIRECTORY;
		delete process.env.NANOCODER_TRUST_DIRECTORY;
		try {
			const {hook, unmount} = mountHook(root);
			await flush();
			t.false(hook.current?.isTrusted);
			unmount();
		} finally {
			if (previous !== undefined)
				process.env.NANOCODER_TRUST_DIRECTORY = previous;
		}
	});
});

test.serial(
	'handleConfirmTrust warns and skips added message when savePreferences fails',
	async t => {
		const root = await mkdtemp(join(tmpdir(), 'directory-trust-root-'));
		const fileDir = await mkdtemp(join(tmpdir(), 'directory-trust-file-'));
		const blockerFile = join(fileDir, 'not-a-directory');
		writeFileSync(blockerFile, 'blocker');
		const previous = process.env.NANOCODER_CONFIG_DIR;
		process.env.NANOCODER_CONFIG_DIR = blockerFile;
		resetPreferencesCache();

		const messages: Array<{type: string; message: string}> = [];
		setMessageQueueSink((type, message) => {
			messages.push({type, message});
		});

		try {
			const {hook, unmount} = mountHook(root);
			await flush();
			t.false(hook.current?.isTrusted);

			hook.current?.handleConfirmTrust();
			await flush();

			t.true(hook.current?.isTrusted);
			t.false(
				messages.some(m =>
					m.message.includes('Directory added to trusted list'),
				),
			);
			t.true(
				messages.some(
					m =>
						m.type === 'warning' &&
						m.message.includes('saving it to your preferences failed'),
				),
			);
			unmount();
		} finally {
			setMessageQueueSink(null);
			if (previous === undefined) delete process.env.NANOCODER_CONFIG_DIR;
			else process.env.NANOCODER_CONFIG_DIR = previous;
			resetPreferencesCache();
			await rm(root, {recursive: true, force: true});
			await rm(fileDir, {recursive: true, force: true});
		}
	},
);
