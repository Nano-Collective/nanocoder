import {Box, Text} from 'ink';
import {useTheme} from '@/hooks/useTheme';
import type {ImageAttachment} from '@/types/core';

/** Local image attachments carry padded base64, so measure without decoding. */
function formatAttachmentSize(data: string): string {
	const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
	const bytes = Math.floor((data.length * 3) / 4) - padding;
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) {
		return `${Number((bytes / 1024).toFixed(1))} KiB`;
	}
	return `${Number((bytes / (1024 * 1024)).toFixed(1))} MiB`;
}

/** The pending image attachments, shown under the prompt box. */
export function AttachmentPills({
	attachments,
}: {
	attachments: ImageAttachment[];
}) {
	const {colors} = useTheme();
	return (
		<Box marginTop={1} flexWrap="wrap" columnGap={1}>
			{attachments.map((img, i) => (
				<Text key={i} color={colors.info}>
					{`[image #${i + 1}: ${img.source ?? 'image'}, ${formatAttachmentSize(img.data)}]`}
				</Text>
			))}
			<Text color={colors.secondary}>· Ctrl+X remove last</Text>
		</Box>
	);
}
