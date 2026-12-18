import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {getClosestConfigFile} from '@/config/index';
import {getConfigPath} from '@/config/paths';
import {notifyPreferencesChanged} from '@/config/preferences';
import type {UserPreferences} from '@/types/config';
import {atomicWriteJson} from '@/utils/fs/atomic-write';
import {notifyError} from '@/utils/message-queue-core';
import {stripUtf8Bom} from '@/utils/strip-utf8-bom';

/**
 * Reads the active agents.config.json, merges the given partial update into the
 * `nanocoder` key, and writes it back atomically. Creates the file if missing.
 * The write counterpart to the various `load*` functions in config/index.ts.
 */
export function updateConfigValue<K extends string, V>(
	nanocoderKey: K,
	value: V,
): void {
	const configPath = getActiveConfigPath();
	const config = readConfigObject(configPath);
	if (!config) return;

	if (!config.nanocoder || typeof config.nanocoder !== 'object') {
		config.nanocoder = {};
	}
	(config.nanocoder as Record<string, unknown>)[nanocoderKey] = value;
	writeConfigObject(configPath, config, 'update');
}

/**
 * Shared read-modify-write for a nested `nanocoder.<parent>.<child>` value.
 * Reads the whole config file, merges the change, and writes it back atomically
 * so a crash can never leave a truncated file.
 */
function updateNestedValue(
	configPath: string,
	parentKey: string,
	childKey: string,
	value: unknown,
): void {
	const config = readConfigObject(configPath);
	if (!config) return;

	if (!config.nanocoder || typeof config.nanocoder !== 'object') {
		config.nanocoder = {};
	}
	const nanocoder = config.nanocoder as Record<string, unknown>;
	if (!nanocoder[parentKey] || typeof nanocoder[parentKey] !== 'object') {
		nanocoder[parentKey] = {};
	}
	(nanocoder[parentKey] as Record<string, unknown>)[childKey] = value;
	writeConfigObject(configPath, config, 'nested update');
}

/**
 * Updates a nested value in agents.config.json:
 * updateConfigNestedValue('autoCompact', 'threshold', 75).
 */
export function updateConfigNestedValue<K extends string, V>(
	parentKey: K,
	childKey: string,
	value: V,
): void {
	updateNestedValue(getActiveConfigPath(), parentKey, childKey, value);
}

type PreferencesNanocoder = NonNullable<UserPreferences['nanocoder']>;

/**
 * Merge the given nested value into the `nanocoder.<parentKey>.<childKey>`
 * path of the global nanocoder-preferences.json and write it back atomically.
 * Creates the file if missing. Always the global file, never a project one:
 * `loadSessionConfig` reads sessions config only from there, so a write to a
 * project file would be silently ignored.
 */
export function updatePreferencesNestedValue<
	K extends keyof PreferencesNanocoder,
	N extends keyof NonNullable<PreferencesNanocoder[K]>,
>(
	parentKey: K,
	childKey: N,
	value: NonNullable<PreferencesNanocoder[K]>[N],
): void {
	updateNestedValue(
		path.join(getConfigPath(), 'nanocoder-preferences.json'),
		parentKey as string,
		childKey as string,
		value,
	);
}

/**
 * Atomically write an arbitrary config file with pretty-printed JSON. Used by the
 * in-TUI JSON editor so a crash mid-write can never leave a truncated config.
 */
export function writeConfigFileAtomic(filePath: string, data: unknown): void {
	atomicWriteJson(filePath, data);
	if (path.basename(filePath) === 'nanocoder-preferences.json') {
		notifyPreferencesChanged();
	}
}

function readConfigObject(
	configPath: string,
): Record<string, unknown> | undefined {
	try {
		if (existsSync(configPath)) {
			return JSON.parse(stripUtf8Bom(readFileSync(configPath, 'utf-8')));
		}
		return {};
	} catch (error) {
		notifyError(`Failed to read config for update: ${String(error)}`);
		return undefined;
	}
}

function writeConfigObject(
	configPath: string,
	config: Record<string, unknown>,
	label: string,
): void {
	try {
		writeConfigFileAtomic(configPath, config);
	} catch (error) {
		notifyError(`Failed to write config ${label}: ${String(error)}`);
	}
}

/**
 * Same resolution the loaders use (project agents.config.json shadows the user
 * one). Writing to the global file unconditionally meant a project config
 * silently shadowed every settings change on the next launch.
 */
function getActiveConfigPath(): string {
	return getClosestConfigFile('agents.config.json');
}
/**
 * Adds an allow rule to the project's `nanocoder.permissions.allow` list.
 * Creates `agents.config.json` in `cwd` when missing. Returns true when the
 * rule is present in the file (already there or written successfully).
 */
export function addPermissionAllowRuleToProjectConfig(
	rule: string,
	cwd = process.cwd(),
): boolean {
	const configPath = path.join(cwd, 'agents.config.json');
	const config = readConfigObject(configPath);
	if (!config) return false;

	if (!config.nanocoder || typeof config.nanocoder !== 'object') {
		config.nanocoder = {};
	}
	const nanocoder = config.nanocoder as Record<string, unknown>;
	if (
		!nanocoder.permissions ||
		typeof nanocoder.permissions !== 'object' ||
		Array.isArray(nanocoder.permissions)
	) {
		nanocoder.permissions = {};
	}
	const permissions = nanocoder.permissions as Record<string, unknown>;
	const allow = Array.isArray(permissions.allow)
		? permissions.allow.filter(
				(item: unknown): item is string => typeof item === 'string',
			)
		: [];
	if (allow.includes(rule)) return true;
	allow.push(rule);
	permissions.allow = allow;

	try {
		writeConfigFileAtomic(configPath, config);
		return true;
	} catch (error) {
		notifyError(`Failed to write config update: ${String(error)}`);
		return false;
	}
}
