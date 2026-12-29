import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {clearAppConfig} from '@/config/index';
import {
	SessionManager,
	sessionManager,
} from '@/session/session-manager';
import type {Message} from '@/types/core';
import {useSessionAutosave} from './useSessionAutosave';

type HookResult = ReturnType<typeof useSessionAutosave> & {
	setSessionId: (id: string | null) => void;
};

let root = '';

test.before(() => {
	root = mkdtempSync(join(tmpdir(), 'autosave-rename-'));
	const configDir = join(root, 'config');
	mkdirSync(configDir);
	// Session settings are read from the preferences file, so this is what
	// shortens the autosave debounce from its 30 s default.
	writeFileSync(
		join(configDir, 'nanocoder-preferences.json'),
		JSON.stringify({nanocoder: {sessions: {saveInterval: 1000}}}),
	);
	process.env.NANOCODER_CONFIG_DIR = configDir;
	process.env.NANOCODER_DATA_DIR = join(root, 'data');
	clearAppConfig();
});

test.after.always(() => {
	rmSync(root, {recursive: true, force: true});
});

function Harness({
	messages,
	onResult,
}: {
	messages: Message[];
	onResult: (result: HookResult) => void;
}) {
	const [sessionId, setSessionId] = React.useState<string | null>(null);
	const result = useSessionAutosave({
		messages,
		currentProvider: 'p',
		currentModel: 'm',
		currentSessionId: sessionId,
		setCurrentSessionId: setSessionId,
	});
	onResult({...result, setSessionId});
	return null;
}

function renderHook(messages: Message[]) {
	let hook: HookResult | null = null;
	const onResult = (result: HookResult) => {
		hook = result;
	};
	const rendered = render(<Harness messages={messages} onResult={onResult} />);
	return {
		get hook(): HookResult {
			if (!hook) throw new Error('hook did not render');
			return hook;
		},
		setMessages(next: Message[]) {
			rendered.rerender(<Harness messages={next} onResult={onResult} />);
		},
		unmount: rendered.unmount,
	};
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function sessionTitled(title: string) {
	for (let i = 0; i < 60; i++) {
		const match = (await sessionManager.listSessions()).find(
			s => s.title === title,
		);
		if (match) return sessionManager.readSession(match.id);
		await wait(50);
	}
	return null;
}

const first: Message = {role: 'user', content: 'fix the login bug'};
const reply: Message = {role: 'assistant', content: 'done'};

test.serial('a renamed session keeps its name through the next autosave', async t => {
	const view = renderHook([first]);
	t.truthy(await sessionTitled('fix the login bug'));

	view.hook.renameSession('Sprint planning');
	view.setMessages([first, reply]);
	await wait(1300);

	const saved = await sessionTitled('Sprint planning');
	t.is(saved?.title, 'Sprint planning');
	t.true(saved?.titleManuallySet);
	t.is(saved?.messageCount, 2);
	view.unmount();
});

test.serial('autosave does not overwrite a concurrent writer', async t => {
	const localFirst: Message = {
		role: 'user',
		content: 'concurrent autosave guard',
	};
	const view = renderHook([localFirst]);
	const initial = await sessionTitled('concurrent autosave guard');
	if (!initial) {
		t.fail('the first save did not complete');
		view.unmount();
		return;
	}

	const other = new SessionManager(sessionManager.getSessionDirectory());
	await other.initialize();
	const concurrent = await other.readSession(initial.id);
	if (!concurrent) {
		t.fail('concurrent manager could not read the session');
		view.unmount();
		return;
	}
	concurrent.messages.push({role: 'assistant', content: 'from another process'});
	concurrent.messageCount = concurrent.messages.length;
	await other.saveSession(concurrent);

	view.setMessages([
		localFirst,
		{role: 'assistant', content: 'local reply that must not overwrite'},
	]);
	await wait(1800);

	const saved = await sessionManager.readSession(initial.id);
	t.true(saved?.messages.some(message => message.content === 'from another process'));
	t.false(
		saved?.messages.some(
			message => message.content === 'local reply that must not overwrite',
		),
	);
	view.unmount();
});

/** Another process appends `messages` to a saved session. */
async function writeElsewhere(id: string, messages: Message[]) {
	const other = new SessionManager(sessionManager.getSessionDirectory());
	await other.initialize();
	const session = await other.readSession(id);
	if (!session) throw new Error('session is not on disk');
	session.messages.push(...messages);
	session.messageCount = session.messages.length;
	await other.saveSession(session);
}

const contentsOf = (session: {messages: Message[]} | null) =>
	session?.messages.map(message => message.content);

const elsewhere: Message = {role: 'user', content: 'typed in window B'};

test.serial('closing an idle window keeps the turns another window added', async t => {
	const view = renderHook([{role: 'user', content: 'idle window'}]);
	const initial = await sessionTitled('idle window');
	await writeElsewhere(initial!.id, [elsewhere]);

	const before = (await sessionManager.listSessions()).length;
	t.is(await view.hook.flush(), initial!.id);
	t.deepEqual(contentsOf(await sessionManager.readSession(initial!.id)), [
		'idle window',
		'typed in window B',
	]);
	t.is((await sessionManager.listSessions()).length, before);
	view.unmount();
});

test.serial('a rename in an idle window keeps the other window\'s turns', async t => {
	const view = renderHook([{role: 'user', content: 'idle rename'}]);
	const initial = await sessionTitled('idle rename');
	await writeElsewhere(initial!.id, [elsewhere]);

	view.hook.renameSession('Named here');
	await view.hook.flush();
	const saved = await sessionManager.readSession(initial!.id);
	t.is(saved?.title, 'Named here');
	t.deepEqual(contentsOf(saved), ['idle rename', 'typed in window B']);
	view.unmount();
});

test.serial('two windows that both add turns end up in two sessions', async t => {
	const start: Message = {role: 'user', content: 'both windows'};
	const view = renderHook([start]);
	const initial = await sessionTitled('both windows');
	await writeElsewhere(initial!.id, [elsewhere]);

	view.setMessages([start, {role: 'user', content: 'typed in window A'}]);
	const forkId = await view.hook.flush();
	t.truthy(forkId);
	t.not(forkId, initial!.id);
	t.deepEqual(contentsOf(await sessionManager.readSession(initial!.id)), [
		'both windows',
		'typed in window B',
	]);
	const forked = await sessionManager.readSession(forkId!);
	t.is(forked?.title, 'both windows (fork)');
	t.is(forked?.parentId, initial!.id);
	t.deepEqual(contentsOf(forked), ['both windows', 'typed in window A']);

	// From here on the window saves to its own session, not to a third one.
	const count = (await sessionManager.listSessions()).length;
	view.setMessages([start, {role: 'user', content: 'typed in window A'}, reply]);
	t.is(await view.hook.flush(), forkId);
	t.is((await sessionManager.listSessions()).length, count);
	view.unmount();
});

// The first save after a resume reads the whole file. That read must not make
// the other window's turns look like something this window already knew.
test.serial('a resumed window does not overwrite turns added before its first save', async t => {
	const start: Message = {role: 'user', content: 'resumed window'};
	await sessionManager.initialize();
	const created = await sessionManager.createSession({
		title: 'resumed window',
		messageCount: 1,
		provider: 'p',
		model: 'm',
		workingDirectory: process.cwd(),
		messages: [start],
	});
	const view = renderHook([start]);
	view.hook.setSessionId(created.id);
	await wait(50);
	await writeElsewhere(created.id, [elsewhere]);

	view.setMessages([start, {role: 'user', content: 'typed in window A'}]);
	const forkId = await view.hook.flush();
	t.not(forkId, created.id);
	t.deepEqual(contentsOf(await sessionManager.readSession(created.id)), [
		'resumed window',
		'typed in window B',
	]);
	t.deepEqual(contentsOf(await sessionManager.readSession(forkId!)), [
		'resumed window',
		'typed in window A',
	]);
	view.unmount();
});

// Compaction and /rewind shorten the conversation. With no other writer that is
// this window's own change, and it must be saved in place.
test.serial('a conversation this window shortened is saved in place', async t => {
	const start: Message = {role: 'user', content: 'shortened here'};
	const view = renderHook([start, reply]);
	const initial = await sessionTitled('shortened here');
	const summary: Message = {role: 'user', content: 'a summary'};
	view.setMessages([summary]);
	t.is(await view.hook.flush(), initial!.id);
	t.deepEqual(contentsOf(await sessionManager.readSession(initial!.id)), [
		'a summary',
	]);
	view.unmount();
});

test.serial('the newest of two quick renames is the one saved', async t => {
	const view = renderHook([first]);
	t.truthy(await sessionTitled('fix the login bug'));

	view.hook.renameSession('Old name');
	view.hook.renameSession('Newest name');

	const saved = await sessionTitled('Newest name');
	t.is(saved?.title, 'Newest name');
	t.true(saved?.titleManuallySet);
	const titles = (await sessionManager.listSessions()).map(s => s.title);
	t.false(titles.includes('Old name'));
	view.unmount();
});

test.serial('a rename before the first save names the new session', async t => {
	const view = renderHook([]);
	await wait(50);
	view.hook.renameSession('Early name');
	view.setMessages([{role: 'user', content: 'add dark mode'}]);

	const saved = await sessionTitled('Early name');
	t.is(saved?.title, 'Early name');
	t.true(saved?.titleManuallySet);
	view.unmount();
});

test.serial('cancelPending drops a debounced autosave', async t => {
	const uniqueFirst: Message = {role: 'user', content: 'cancel a queued autosave'};
	const view = renderHook([uniqueFirst]);
	const initial = await sessionTitled('cancel a queued autosave');
	if (!initial) {
		t.fail('the first save did not complete');
		return;
	}

	// The first save set lastSaveRef, so this change schedules a delayed save.
	view.setMessages([uniqueFirst, reply]);
	await view.hook.cancelPending();
	await wait(1200);

	const saved = await sessionManager.readSession(initial.id);
	t.is(saved?.messageCount, 1, 'the debounced save never ran');
	view.unmount();
});

// #2540: switching away from a session used to drop the debounced save for its
// last turns, so `/resume` and `/clear` lost them. `flush` writes them before
// the conversation on screen is replaced.
test.serial('flush saves the turns a switch would otherwise drop', async t => {
	const uniqueFirst: Message = {
		role: 'user',
		content: 'flush the pending turns',
	};
	const view = renderHook([uniqueFirst]);
	const initial = await sessionTitled('flush the pending turns');
	if (!initial) {
		t.fail('the first save did not complete');
		return;
	}

	// The first save set lastSaveRef, so this change schedules a delayed save.
	view.setMessages([uniqueFirst, reply]);
	// What /resume and /clear now do before replacing the conversation.
	await view.hook.flush();

	const saved = await sessionManager.readSession(initial.id);
	t.is(saved?.messageCount, 2, 'the pending turns must reach the old session');
	view.unmount();
});

test.serial('flush cancels the timer so it cannot save twice', async t => {
	const uniqueFirst: Message = {
		role: 'user',
		content: 'flush once only',
	};
	const view = renderHook([uniqueFirst]);
	const initial = await sessionTitled('flush once only');
	if (!initial) {
		t.fail('the first save did not complete');
		return;
	}

	view.setMessages([uniqueFirst, reply]);
	await view.hook.flush();
	// The debounced timer would have fired by now; flush cleared it, and the
	// session id has not changed, so a second save would be a no-op anyway.
	await wait(1200);

	const saved = await sessionManager.readSession(initial.id);
	t.is(saved?.messageCount, 2);
	view.unmount();
});

test.serial('cancelPending waits for a save already running', async t => {
	const uniqueFirst: Message = {role: 'user', content: 'drain autosave before delete'};
	const view = renderHook([uniqueFirst]);
	const initial = await sessionTitled('drain autosave before delete');
	if (!initial) {
		t.fail('the first save did not complete');
		return;
	}

	view.hook.renameSession('Drained name');
	await view.hook.cancelPending();

	const saved = await sessionManager.readSession(initial.id);
	t.is(saved?.title, 'Drained name');
	view.unmount();
});

test.serial('a pending rename is dropped when another session is resumed', async t => {
	const view = renderHook([]);
	await wait(50);
	view.hook.renameSession('Not for you');

	const resumed = await sessionManager.createSession({
		title: 'Resumed one',
		messageCount: 1,
		provider: 'p',
		model: 'm',
		workingDirectory: root,
		messages: [{role: 'user', content: 'Resumed one'}],
	});
	view.hook.setSessionId(resumed.id);
	await wait(50);
	view.setMessages([{role: 'user', content: 'Resumed one'}, reply]);
	await wait(1300);

	const saved = await sessionManager.readSession(resumed.id);
	t.is(saved?.title, 'Resumed one');
	t.falsy(saved?.titleManuallySet);
	t.is(saved?.messageCount, 2);
	view.unmount();
});

test.serial('a corrupt session file is backed up before autosave recreates it', async t => {
	const view = renderHook([]);
	const session = await sessionManager.createSession({
		title: 'Doomed session',
		messageCount: 1,
		provider: 'p',
		model: 'm',
		workingDirectory: root,
		messages: [{role: 'user', content: 'before corruption'}],
	});
	view.hook.setSessionId(session.id);

	const sessionPath = join(
		sessionManager.getSessionDirectory(),
		`${session.id}.json`,
	);
	const corruptContents = '{"truncated":';
	writeFileSync(sessionPath, corruptContents);

	view.setMessages([{role: 'user', content: 'after corruption'}]);
	await wait(1300);

	const backupPath = `${sessionPath}.corrupt`;
	t.is(readFileSync(backupPath, 'utf8'), corruptContents);
	const saved = await sessionManager.readSession(session.id);
	t.truthy(saved);
	t.is(saved?.title, 'after corruption');
	t.is(saved?.messageCount, 1);
	view.unmount();
});

test.serial('a transiently unreadable session is neither backed up nor replaced', async t => {
	const view = renderHook([]);
	const session = await sessionManager.createSession({
		title: 'Healthy session',
		messageCount: 1,
		provider: 'p',
		model: 'm',
		workingDirectory: root,
		messages: [{role: 'user', content: 'before read error'}],
	});
	view.hook.setSessionId(session.id);

	const sessionPath = join(
		sessionManager.getSessionDirectory(),
		`${session.id}.json`,
	);
	const originalContents = readFileSync(sessionPath, 'utf8');
	const originalReadSessionResult = sessionManager.readSessionResult;
	sessionManager.readSessionResult = async () => ({
		ok: false,
		reason: 'unreadable',
		filePath: sessionPath,
		error: Object.assign(new Error('EACCES: permission denied'), {
			code: 'EACCES',
		}),
	});
	try {
		view.setMessages([{role: 'user', content: 'after read error'}]);
		await wait(1300);

		t.false(existsSync(`${sessionPath}.corrupt`));
		t.is(readFileSync(sessionPath, 'utf8'), originalContents);
	} finally {
		sessionManager.readSessionResult = originalReadSessionResult;
		view.unmount();
	}
});

/** Count full session-file reads while `run` executes. */
async function countFullReads(run: () => Promise<void>): Promise<number> {
	const original = sessionManager.readSessionResult;
	let reads = 0;
	sessionManager.readSessionResult = async (id: string) => {
		reads++;
		return original.call(sessionManager, id);
	};
	try {
		await run();
	} finally {
		sessionManager.readSessionResult = original;
	}
	return reads;
}

test.serial('a later autosave does not read the session file', async t => {
	const view = renderHook([{role: 'user', content: 'index only save'}]);
	const created = await sessionTitled('index only save');
	t.truthy(created);

	const reads = await countFullReads(async () => {
		view.setMessages([{role: 'user', content: 'index only save'}, reply]);
		await wait(1500);
	});

	t.is(reads, 0);
	const saved = await sessionManager.readSession(created!.id);
	t.is(saved?.messageCount, 2);
	t.is(saved?.messages.length, 2);
	view.unmount();
});

test.serial('only the first save after a resume reads the session file', async t => {
	const view = renderHook([]);
	const resumed = await sessionManager.createSession({
		title: 'Resumed for reads',
		messageCount: 1,
		provider: 'p',
		model: 'm',
		workingDirectory: root,
		messages: [{role: 'user', content: 'Resumed for reads'}],
	});
	view.hook.setSessionId(resumed.id);
	await wait(50);

	const firstSaveReads = await countFullReads(async () => {
		view.setMessages([{role: 'user', content: 'Resumed for reads'}, reply]);
		await wait(1500);
	});
	const laterSaveReads = await countFullReads(async () => {
		view.setMessages([
			{role: 'user', content: 'Resumed for reads'},
			reply,
			{role: 'user', content: 'one more'},
		]);
		await wait(1500);
	});

	t.is(firstSaveReads, 1);
	t.is(laterSaveReads, 0);
	t.is((await sessionManager.readSession(resumed.id))?.messageCount, 3);
	view.unmount();
});

test.serial('a save from the index keeps the pin and a generated title', async t => {
	const view = renderHook([{role: 'user', content: 'keep my flags'}]);
	const created = await sessionTitled('keep my flags');
	t.truthy(created);

	// Another writer (the ACP titler, a pin from a client) updates the store.
	await sessionManager.saveSession({
		...created!,
		title: 'Generated title',
		titleGenerated: true,
	});
	await sessionManager.setPinned(created!.id, true);

	view.setMessages([{role: 'user', content: 'keep my flags'}, reply]);
	await wait(1300);

	const saved = await sessionManager.readSession(created!.id);
	t.is(saved?.title, 'Generated title');
	t.true(saved?.titleGenerated);
	t.true(saved?.pinned);
	t.is(saved?.createdAt, created!.createdAt);
	t.is(saved?.messageCount, 2);
	view.unmount();
});

test.serial('a save falls back to the full read when the index has no entry', async t => {
	const view = renderHook([{role: 'user', content: 'lost index entry'}]);
	const created = await sessionTitled('lost index entry');
	t.truthy(created);

	const indexPath = join(sessionManager.getSessionDirectory(), 'sessions.json');
	const index = JSON.parse(readFileSync(indexPath, 'utf8')) as {id: string}[];
	writeFileSync(
		indexPath,
		JSON.stringify(index.filter(entry => entry.id !== created!.id)),
	);

	const reads = await countFullReads(async () => {
		view.setMessages([{role: 'user', content: 'lost index entry'}, reply]);
		await wait(1500);
	});

	t.is(reads, 1);
	const entry = await sessionManager.getSessionMetadata(created!.id);
	t.is(entry?.messageCount, 2);
	t.is((await sessionManager.readSession(created!.id))?.messageCount, 2);
	view.unmount();
});

test.serial(
	'session storage is not initialized until the directory is trusted',
	async t => {
		const original = sessionManager.initialize;
		let calls = 0;
		sessionManager.initialize = async () => {
			calls++;
		};
		function TrustHarness({isTrusted}: {isTrusted: boolean}) {
			useSessionAutosave({
				messages: [],
				currentProvider: 'p',
				currentModel: 'm',
				currentSessionId: null,
				setCurrentSessionId: () => {},
				isTrusted,
			});
			return null;
		}
		const rendered = render(<TrustHarness isTrusted={false} />);
		try {
			await new Promise(resolve => setTimeout(resolve, 20));
			t.is(calls, 0);
			rendered.rerender(<TrustHarness isTrusted={true} />);
			await new Promise(resolve => setTimeout(resolve, 20));
			t.is(calls, 1);
		} finally {
			rendered.unmount();
			sessionManager.initialize = original;
		}
	},
);
