export type MessageType = 'info' | 'error' | 'success' | 'warning';

export interface NpmRegistryResponse {
	version: string;
	name: string;
	[key: string]: unknown;
}

export interface UpdateInfo {
	hasUpdate: boolean;
	currentVersion: string;
	latestVersion?: string;
	updateCommand?: string;
	updateMessage?: string;
	/** Set when the registry check itself failed: the versions were not
	 * compared at all, so "hasUpdate: false" must not be read as "you are
	 * already on the latest version". */
	checkError?: string;
}
