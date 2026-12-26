import test from 'ava';
import {Box} from 'ink';
import React from 'react';
import {renderWithTheme} from '../../test-utils/render-with-theme.js';
import type {ImageAttachment} from '../../types/core.js';
import {AttachmentPills} from './attachment-pills.js';
import {useImageAttachments} from './useImageAttachments.js';

function image(bytes: number, source = 'clipboard'): ImageAttachment {
	return {
		data: Buffer.alloc(bytes).toString('base64'),
		mediaType: 'image/png',
		source,
	};
}

test('shows the raw byte count for attachments with zero, one and two padding characters', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<AttachmentPills attachments={[image(3), image(2), image(1)]} />,
	);
	t.teardown(unmount);
	const frame = lastFrame()!;
	t.true(frame.includes('[image #1: clipboard, 3 B]'));
	t.true(frame.includes('[image #2: clipboard, 2 B]'));
	t.true(frame.includes('[image #3: clipboard, 1 B]'));
});

test('formats exact unit boundaries and retains the source name', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<AttachmentPills attachments={[image(1023, 'crop.png'), image(1024), image(1024 * 1024)]} />,
	);
	t.teardown(unmount);
	const frame = lastFrame()!;
	t.true(frame.includes('[image #1: crop.png, 1023 B]'));
	t.true(frame.includes('[image #2: clipboard, 1 KiB]'));
	t.true(frame.includes('[image #3: clipboard, 1 MiB]'));
});

test('updates sizes when an image is removed or the attachment list is restored', async t => {
	const first = image(84 * 1024);
	const second = image(4404019);
	let hook!: ReturnType<typeof useImageAttachments>;
	function Probe() {
		hook = useImageAttachments();
		return <AttachmentPills attachments={hook.attachments} />;
	}
	const {lastFrame, unmount} = renderWithTheme(<Probe />);
	t.teardown(unmount);
	const act = async (fn: () => void) => {
		fn();
		await new Promise(resolve => setTimeout(resolve, 20));
	};
	await act(() => hook.replace([first, second]));
	t.true(lastFrame()!.includes('[image #2: clipboard, 4.2 MiB]'));
	await act(hook.removeLast);
	t.true(lastFrame()!.includes('[image #1: clipboard, 84 KiB]'));
	t.false(lastFrame()!.includes('4.2 MiB'));
	await act(() => hook.replace([second, first]));
	t.true(lastFrame()!.includes('[image #1: clipboard, 4.2 MiB]'));
	t.true(lastFrame()!.includes('[image #2: clipboard, 84 KiB]'));
});

test('each short attachment label and removal hint stays readable within a narrow composer', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<Box width={32}>
			<AttachmentPills attachments={[image(1024), image(2)]} />
		</Box>,
	);
	t.teardown(unmount);
	const frame = lastFrame()!;
	t.true(frame.includes('[image #1: clipboard, 1 KiB]'));
	t.true(frame.includes('[image #2: clipboard, 2 B]'));
	t.true(frame.includes('Ctrl+X remove last'));
});
