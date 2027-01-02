/**
 * Metadata for a single action-timeline checkpoint (no file contents).
 * One entry is recorded immediately before each workspace-mutating tool call.
 */
export interface TimelineEntryMeta {
	id: string;
	seq: number;
	toolCallId: string;
	toolName: string;
	title: string;
	timestamp: string;
	/** Slice `messages` to this index (exclusive) so the assistant tool_calls turn is dropped. */
	truncateToMessageIndex: number;
	filesChanged: string[];
	/** The entries of `filesChanged` that did not exist before this tool call; revert unlinks them. */
	createdFiles: string[];
	/**
	 * Identifies the user prompt whose turn made this tool call. Every checkpoint
	 * of one prompt shares it, however many model round-trips the prompt took
	 * (`truncateToMessageIndex` moves on with each round-trip, so it cannot group
	 * them). Absent on checkpoints recorded before this field existed.
	 */
	turnId?: string;
	/**
	 * The prompt this entry is a rewind point for. Only prompt-level entries
	 * carry it: they are recorded once per user turn instead of once per tool
	 * call, so `/rewind` can list prompts without having to merge a turn's
	 * many tool checkpoints together. Absent on tool-level entries.
	 */
	promptText?: string;
	/**
	 * A stable id on the first message this prompt added (the user message, or
	 * the first MCP history message that preceded it). Compaction and history
	 * trimming move `truncateToMessageIndex`, so the index alone can point at a
	 * different prompt after they run; the id is resolved against the live
	 * messages when the picker opens.
	 */
	messageId?: string;
}

export interface TimelineCaptureInput {
	toolCallId: string;
	toolName: string;
	title: string;
	truncateToMessageIndex: number;
	turnId?: string;
	/** Makes this a `/rewind` point, and allows it to hold no files at all. */
	promptText?: string;
	/** Stable id of the prompt's first message, so a later rewind can find it after compaction. */
	messageId?: string;
	/** Relative paths → before-image bytes, or `null` if the file did not exist (revert deletes it). */
	files: Map<string, Buffer | null>;
	/** The tool has already run, so what it left behind can be recorded now. */
	finished?: boolean;
}

/** Result of scanning the workspace for dirty files ahead of an opaque capture. */
export interface TimelineScanResult {
	files: string[];
	/** The scan hit its file cap, so it is not a complete picture. */
	truncated: boolean;
	/** How many files the cap dropped. */
	truncatedCount: number;
	/** False when git could not answer at all. */
	available: boolean;
}

export interface TimelineRevertResult {
	revertedTo: TimelineEntryMeta;
	filesRestored: string[];
	/** Paths a restore could not write; the rest were still applied. */
	filesFailed: string[];
	/** Paths left alone because something other than the agent changed them. */
	filesKept: string[];
}

/** A file a revert leaves alone unless it is told to overwrite it. */
export interface TimelineKeptFile {
	path: string;
	/** What overwriting it would do. */
	action: 'restore' | 'delete';
	/**
	 * `changed`: its contents are not what the agent left behind. `unknown`: the
	 * checkpoint does not say what the agent left (it was recorded by an older
	 * version, or the tool call never finished), so nothing can vouch for it.
	 */
	reason: 'changed' | 'unknown';
}

/** What reverting to an entry would change, for the confirmation prompt. */
export interface TimelineRevertPlan {
	/** Files whose before-image will be written back. */
	restore: string[];
	/** Files the agent created, which will be deleted. */
	remove: string[];
	/** Files that may hold someone else's work, left alone by default. */
	keep: TimelineKeptFile[];
}

export interface TimelineIndex {
	nextSeq: number;
	entries: TimelineIndexEntry[];
}

export interface TimelineIndexEntry extends TimelineEntryMeta {
	/**
	 * What the tool call left at each path of `filesChanged`: a fingerprint of
	 * its contents, or null when the path was gone. A revert compares it with the
	 * disk to tell the agent's work from later edits. Absent on checkpoints from
	 * before this field existed and on calls that never finished.
	 */
	after?: Record<string, string | null>;
	/** Restored files that had their executable bit set. */
	executableFiles?: string[];
	/** Original POSIX permissions, absent for legacy and Git-only snapshots. */
	fileModes?: Record<string, number>;
}

/** What a checkpoint holds for one path, as a client reads it back. */
export type TimelineBeforeImage =
	| {kind: 'text'; content: string}
	| {kind: 'created'}
	| {kind: 'unavailable'; reason: string};
