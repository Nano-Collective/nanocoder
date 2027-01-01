/**
 * Effective-configuration resolver.
 *
 * Nanocoder reads settings from several places, and when a setting misbehaves
 * the hard question is not "what is the value?" but "which file put it
 * there?". This module answers both: for every known key it reports the value
 * actually in effect plus the layer it came from, and it keeps the values that
 * lower-precedence layers wanted but did not get.
 *
 * Two properties of the real loader are reproduced faithfully here, because
 * both routinely surprise people:
 *
 * 1. **Block-level precedence, not per-key merge.** `loadHierarchicalConfig`
 *    in `config/index.ts` takes the *first* file that contains a block (e.g.
 *    `nanocoder.autoCompact`) and ignores that block in every lower file. A
 *    project file setting one field of a block does not inherit the other
 *    fields from the global file — it inherits them from the built-in
 *    defaults. Entries carry `block` so a formatter can say so.
 * 2. **Preferences use closest-file precedence.** `loadPreferences` reads a
 *    single file chosen by `getClosestConfigFile`, so a project
 *    `nanocoder-preferences.json` shadows the global one wholesale, and
 *    `NANOCODER_CONFIG_DIR` suppresses the project lookup entirely.
 *
 * Effective values are taken from the live loaders (`getAppConfig`,
 * `loadPreferences`, `loadAllMCPConfigs`) rather than recomputed, so clamped
 * and validated values — a `threshold: 200` that becomes `95` — show up as
 * what the app will really use. Origins are computed by scanning the raw
 * files, which is the only way to see what a losing layer asked for.
 */

import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {
	DEFAULT_AUTO_COMPACT_CONFIG,
	DEFAULT_HEADLESS_CONFIG,
	DEFAULT_RETRY_LIMITS,
	DEFAULT_SESSION_CONFIG,
	getAppConfig,
	getDefaultPasteConfig,
	loadDefaultMode,
	parseDefaultMode,
} from '@/config/index';
import {loadAllMCPConfigs} from '@/config/mcp-config-loader';
import {getConfigPath} from '@/config/paths';
import {loadPreferences} from '@/config/preferences';
import {
	getActiveProfileName,
	loadAvailableProfiles,
	loadDefaultProfileName,
	resolveActiveProfile,
} from '@/config/profile';
import {DEFAULT_INSTRUCTION_FILES} from '@/types/config';
import {FIREWALL_DEFAULTS, resolveFirewallConfig} from '@/types/firewall';
import {stripUtf8Bom} from '@/utils/strip-utf8-bom';
import {isObject} from '@/utils/type-helpers';

/**
 * Where a value came from, in ascending precedence. `default` is a built-in
 * constant, `global` the user-level config directory, `project` the working
 * directory, `env` a `NANOCODER_*` environment variable.
 */
export type ConfigLayerId =
	| 'default'
	| 'global'
	| 'project'
	| 'profile'
	| 'env';

/** Ascending precedence. Index into this to compare two layers. */
const LAYER_PRECEDENCE: readonly ConfigLayerId[] = [
	'default',
	'global',
	'project',
	'profile',
	'env',
];

export type ConfigFileName =
	| 'agents.config.json'
	| 'nanocoder-preferences.json';

/** One value found for a key, whether or not it is the one in effect. */
export interface ConfigValueAt {
	layer: ConfigLayerId;
	/** Absolute file path, environment variable name, or `built-in`. */
	origin: string;
	value: unknown;
	/** True when `value` was replaced with a placeholder because it is secret. */
	redacted?: boolean;
}

export interface EffectiveConfigEntry extends ConfigValueAt {
	/** Dotted key, e.g. `nanocoder.autoCompact.threshold`. */
	key: string;
	/** The built-in default, when this key has one. */
	defaultValue?: unknown;
	hasDefault: boolean;
	/**
	 * Values set in a lower-precedence layer that are not in effect, highest
	 * precedence first.
	 */
	shadowed: ConfigValueAt[];
	/**
	 * Dotted path of the block that decided the winning layer, when the key was
	 * resolved by block-level precedence. Present even when the winning layer is
	 * `default`, so a formatter can explain a shadowed sibling.
	 */
	block?: string;
	/**
	 * The file that claimed the block, when one did. Needed because a field the
	 * winning file omits resolves to `default`/`built-in`, which loses track of
	 * *which* file caused the fallback — the one thing the reader needs to know.
	 */
	blockOrigin?: string;
	blockLayer?: ConfigLayerId;
	/** How this key is resolved, for the explanation line in `config show`. */
	rule: 'block' | 'closest-file' | 'merge-by-name' | 'env';
}

/** A file (or the pseudo-file `built-in`) that participates in resolution. */
export interface ConfigLayerInfo {
	layer: ConfigLayerId;
	origin: string;
	exists: boolean;
	/** Set when the file exists but could not be parsed. */
	error?: string;
	/** Set when the file exists but is skipped, with the reason why. */
	skipped?: string;
}

export interface EffectiveConfig {
	cwd: string;
	configDir: string;
	activeProfile?: string;
	layers: ConfigLayerInfo[];
	entries: EffectiveConfigEntry[];
}

const REDACTED = '<redacted>';

/**
 * Keys whose values are credentials. Matched against the last segment of a
 * dotted key and against object keys nested inside a value.
 */
const SECRET_KEY_PATTERN =
	/(api[-_]?key|access[-_]?token|refresh[-_]?token|\btoken\b|secret|password|passwd|authorization|credential)/i;

const SECRET_KEY_SEGMENTS = new Set([
	'token',
	'secret',
	'password',
	'passwd',
	'credential',
	'credentials',
	'authorization',
	'auth',
	'apikey',
	'accesskey',
	'privatekey',
	'key',
	'subscription',
	'signature',
	'sig',
]);

/** Whether a key names a credential. See SECRET_KEY_SEGMENTS. */
function isSecretKey(key: string): boolean {
	if (SECRET_KEY_PATTERN.test(key)) return true;
	return key
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.some(segment => SECRET_KEY_SEGMENTS.has(segment));
}

/**
 * An `$VAR` / `${VAR}` / `${VAR:-default}` reference is what the user wrote in
 * the file, not the credential itself, so showing it is both safe and the
 * whole point — it tells them which environment variable to check.
 */
function isEnvReference(value: unknown): boolean {
	return typeof value === 'string' && /^\$\{?[A-Za-z_]/.test(value);
}

/**
 * Replace credential values with a placeholder, recursively. Returns the
 * value unchanged (and `redacted: false`) when nothing was secret.
 */
export function redactValue(
	value: unknown,
	keyHint = '',
	/** The same value as written in the file, before `$VAR` substitution. */
	rawValue?: unknown,
): {value: unknown; redacted: boolean} {
	return redactConfigValue(value, keyHint, rawValue);
}

/** Keys holding an address: shown as written, so a reference stays readable. */
const URL_KEYS = new Set(['url', 'baseUrl']);

/**
 * A credential inside one command-line argument, without the argument naming
 * itself a secret flag: `Authorization: Bearer x`, `--header=X-Api-Key: x`,
 * `API_TOKEN=x`.
 */
function redactInlineArgument(arg: string): string {
	const match = /^((?:--?[\w-]+=)?([\w-]+)(?::\s*|=))(.+)$/s.exec(arg);
	if (match && isSecretKey(match[2]) && !isEnvReference(match[3])) {
		return `${match[1]}${REDACTED}`;
	}
	return arg.replace(/\b(Bearer|Basic)\s+(?!\$)\S+/gi, `$1 ${REDACTED}`);
}

function redactConfigValue(
	value: unknown,
	keyHint: string,
	rawValue?: unknown,
): {value: unknown; redacted: boolean} {
	const resolvedReference =
		typeof rawValue === 'string' &&
		rawValue !== value &&
		/\$\{?[A-Za-z_]/.test(rawValue);
	if (resolvedReference && URL_KEYS.has(keyHint)) {
		return {
			value: redactConfigValue(rawValue, keyHint).value,
			redacted: true,
		};
	}
	if (resolvedReference || (isSecretKey(keyHint) && !isEnvReference(value))) {
		if (value === undefined || value === null || value === '') {
			return {value, redacted: false};
		}
		return {value: REDACTED, redacted: true};
	}

	if (Array.isArray(value)) {
		let redacted = false;
		let secretArgument = false;
		const mapped = value.map((item, index) => {
			const raw = Array.isArray(rawValue) ? rawValue[index] : undefined;
			const hint = secretArgument ? 'secret' : keyHint;
			secretArgument = false;
			if (keyHint === 'args' && hint !== 'secret' && typeof item === 'string') {
				const equals = item.indexOf('=');
				const flag = equals === -1 ? item : item.slice(0, equals);
				if (flag.startsWith('-') && isSecretKey(flag)) {
					if (equals === -1) {
						secretArgument = true;
						return item;
					}
					const result = redactConfigValue(item.slice(equals + 1), 'secret');
					redacted ||= result.redacted;
					return `${flag}=${result.value}`;
				}
				// What the file says, minus literal secrets, is safe and shows
				// which part came from the environment.
				const written = typeof raw === 'string' ? raw : item;
				const inline = redactInlineArgument(written);
				if (inline !== item) {
					redacted = true;
					return redactConfigValue(inline, '').value;
				}
			}
			const result = redactConfigValue(item, hint, raw);
			redacted ||= result.redacted;
			return result.value;
		});
		return {value: redacted ? mapped : value, redacted};
	}

	if (isObject(value)) {
		let redacted = false;
		const mapped: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			const raw =
				(isObject(rawValue) ? rawValue[key] : undefined) ??
				(key === 'env'
					? value.rawEnv
					: key === 'headers'
						? value.rawHeaders
						: undefined);
			const result = redactConfigValue(item, key, raw);
			redacted ||= result.redacted;
			mapped[key] = result.value;
		}
		return {value: redacted ? mapped : value, redacted};
	}

	if (typeof value === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
		try {
			const url = new URL(value);
			let redacted = false;
			if (url.username || url.password) {
				url.username = REDACTED;
				url.password = '';
				redacted = true;
			}
			for (const key of new Set(url.searchParams.keys())) {
				if (isSecretKey(key)) {
					url.searchParams.set(key, REDACTED);
					redacted = true;
				}
			}
			return {value: redacted ? url.toString() : value, redacted};
		} catch {
			// An invalid credential-bearing URL must not leak through diagnostics.
			if (
				value.includes('@') ||
				/[?&][^=]*(?:key|token|secret|password|signature)=/i.test(value)
			) {
				return {value: REDACTED, redacted: true};
			}
		}
	}

	return {value, redacted: false};
}

interface RawLayer {
	layer: ConfigLayerId;
	file: ConfigFileName;
	path: string;
	profileModeOrigin?: string;
	exists: boolean;
	data: Record<string, unknown> | null;
	error?: string;
}

/** Parse a JSON config file, or null when missing/unreadable/not an object. */
function parseJsonFile(path: string): Record<string, unknown> | null {
	if (!existsSync(path)) return null;
	try {
		const parsed: unknown = JSON.parse(
			stripUtf8Bom(readFileSync(path, 'utf-8')),
		);
		return isObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function readRawFile(
	layer: ConfigLayerId,
	file: ConfigFileName,
	path: string,
): RawLayer {
	if (!existsSync(path)) {
		return {layer, file, path, exists: false, data: null};
	}
	try {
		const parsed: unknown = JSON.parse(
			stripUtf8Bom(readFileSync(path, 'utf-8')),
		);
		return {
			layer,
			file,
			path,
			exists: true,
			data: isObject(parsed) ? parsed : null,
			error: isObject(parsed)
				? undefined
				: 'top-level value is not a JSON object',
		};
	} catch (error) {
		return {
			layer,
			file,
			path,
			exists: true,
			data: null,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * The raw file layers, ascending in precedence (global, then project) for each
 * of the two config files.
 */
function readRawLayers(cwd: string, configDir: string): RawLayer[] {
	const files: ConfigFileName[] = [
		'agents.config.json',
		'nanocoder-preferences.json',
	];
	const layers = files.flatMap(file => [
		readRawFile('global', file, join(configDir, file)),
		readRawFile('project', file, join(cwd, file)),
	]);

	try {
		const active = resolveActiveProfile(cwd);
		if (active) {
			const modeKey =
				active.profile.mode !== undefined && active.profile.mode !== null
					? 'mode'
					: 'defaultMode';
			const profileOrigin = active.originFile
				? `${active.originFile} (profile ${active.name})`
				: `profile: ${active.name}`;
			layers.push({
				layer: 'profile',
				file: 'agents.config.json',
				path: profileOrigin,
				profileModeOrigin: active.originFile
					? `${active.originFile} (nanocoder.profiles.${active.name}.${modeKey})`
					: `profile: ${active.name} (nanocoder.profiles.${active.name}.${modeKey})`,
				exists: true,
				data: {nanocoder: active.profile},
			});
		}
	} catch {
		// Ignore if active profile resolution throws in raw reading
	}

	return layers;
}

/**
 * Read a nested value by path, following **own properties only**.
 *
 * Every segment here can originate in a user-written JSON file, so a plain
 * `current[segment]` would resolve `constructor`, `toString`, `__proto__` and
 * friends up the prototype chain and report a value that no config file ever
 * set. `Object.hasOwn` keeps the walk to data the user actually wrote.
 */
function getAt(
	data: Record<string, unknown> | null,
	path: readonly string[],
): unknown {
	return path.reduce<unknown>(
		(current, segment) =>
			isObject(current) && Object.hasOwn(current, segment)
				? current[segment]
				: undefined,
		data,
	);
}

/**
 * Flatten a resolved value into dotted leaves. Arrays and primitives are
 * leaves; plain objects recurse. `maxDepth` stops a pathological nested blob
 * (a `nanocoderTools` config, say) from producing thousands of rows.
 */
function flattenLeaves(
	value: unknown,
	prefix: string[],
	maxDepth: number,
): Array<{path: string[]; value: unknown}> {
	if (!isObject(value) || maxDepth <= 0 || Object.keys(value).length === 0) {
		return [{path: prefix, value}];
	}
	return Object.entries(value).flatMap(([key, item]) =>
		flattenLeaves(item, [...prefix, key], maxDepth - 1),
	);
}

/**
 * A block is the unit of override in `loadHierarchicalConfig`: the first file
 * that contains `path` wins the whole thing.
 */
interface BlockSpec {
	/** Location of the block inside the raw JSON file. */
	path: string[];
	file: ConfigFileName;
	/** The resolved value, from the live loader. */
	effective: unknown;
	/** Built-in defaults for the leaves inside the block, when it has any. */
	defaults?: Record<string, unknown>;
	/** Treat the block as one value instead of flattening it into leaves. */
	leaf?: boolean;
	/** Skip layers whose raw value the loader would reject. */
	accept?: (value: unknown) => boolean;
	/** Environment variable that can override a leaf inside this block. */
	env?: {variable: string; leaf: string};
	/** How deep to flatten. Defaults to 2 (block field, plus one nesting). */
	depth?: number;
	/**
	 * Layers allowed to supply the effective value. Omitted layers still show
	 * up under `shadowed` so diagnostics do not hide a file the loader ignores.
	 */
	layers?: readonly ConfigLayerId[];
}

function blockSpecs(cwd?: string): BlockSpec[] {
	const config = getAppConfig();
	const agents: ConfigFileName = 'agents.config.json';
	const preferences: ConfigFileName = 'nanocoder-preferences.json';

	return [
		{
			path: ['nanocoder', 'autoCompact'],
			file: agents,
			effective: config.autoCompact,
			defaults: DEFAULT_AUTO_COMPACT_CONFIG as unknown as Record<
				string,
				unknown
			>,
		},
		{
			path: ['nanocoder', 'sessions'],
			file: preferences,
			effective: config.sessions,
			defaults: DEFAULT_SESSION_CONFIG as unknown as Record<string, unknown>,
		},
		{
			path: ['nanocoder', 'headless'],
			file: agents,
			effective: config.headless,
			defaults: DEFAULT_HEADLESS_CONFIG as unknown as Record<string, unknown>,
			env: {variable: 'NANOCODER_MAX_TURNS', leaf: 'maxTurns'},
		},
		{
			path: ['nanocoder', 'retries'],
			file: agents,
			effective: config.retries,
			defaults: DEFAULT_RETRY_LIMITS as unknown as Record<string, unknown>,
		},
		{
			path: ['nanocoder', 'firewall'],
			file: agents,
			effective: resolveFirewallConfig(config.firewall),
			defaults: FIREWALL_DEFAULTS as unknown as Record<string, unknown>,
		},
		{
			path: ['nanocoder', 'verify'],
			file: agents,
			effective: config.verify,
		},
		{
			path: ['nanocoder', 'untrustedContent'],
			file: agents,
			effective: config.untrustedContent,
		},
		{
			path: ['nanocoder', 'paste'],
			file: preferences,
			effective: config.paste,
			defaults: getDefaultPasteConfig() as unknown as Record<string, unknown>,
		},
		{
			path: ['nanocoder', 'defaultMode'],
			file: agents,
			effective: loadDefaultMode(cwd),
			leaf: true,
			accept: value => parseDefaultMode(value) !== undefined,
		},
		{
			path: ['nanocoder', 'alwaysAllow'],
			file: agents,
			effective: config.alwaysAllow,
			leaf: true,
		},
		{
			path: ['nanocoder', 'additionalDirectories'],
			file: agents,
			effective: config.additionalDirectories,
			leaf: true,
		},
		{
			path: ['nanocoder', 'disabledTools'],
			file: agents,
			effective: config.disabledTools,
			leaf: true,
		},
		{
			path: ['nanocoder', 'systemPrompt'],
			file: agents,
			effective: config.systemPrompt,
		},
		{
			path: ['nanocoder', 'instructionFiles'],
			file: agents,
			// An unset value resolves to the same fallback list the prompt
			// builder uses, so `config show` never reports a phantom empty list.
			effective: config.instructionFiles ?? DEFAULT_INSTRUCTION_FILES,
			leaf: true,
			// Security: only the user-level file may choose prompt instructions.
			layers: ['global'],
		},
		{
			path: ['nanocoder', 'modeProviders'],
			file: agents,
			effective: config.modeProviders,
			depth: 2,
		},
		{
			path: ['nanocoder', 'tune'],
			file: agents,
			effective: config.tune,
		},
		{
			path: ['nanocoder', 'nanocoderTools'],
			file: agents,
			effective: config.nanocoderTools,
			depth: 3,
		},
		{
			path: ['nanocoder', 'hooks'],
			file: agents,
			effective: config.hooks,
		},
		{
			path: ['nanocoder', 'formatters'],
			file: agents,
			effective: config.formatters,
			leaf: true,
		},
		{
			path: ['nanocoder', 'lspServers'],
			file: agents,
			effective: config.lspServers,
			leaf: true,
		},
		{
			// denyRead is not block-resolved: the loader keeps the user and project
			// lists separately and enforces both (a project can only add), so the
			// effective list shown is the two concatenated. The built-in defaults
			// are applied by the matcher on top (utils/fs/deny-read.ts).
			path: ['nanocoder', 'permissions'],
			file: agents,
			effective: config.permissions
				? {
						denyRead: [
							...config.permissions.denyRead.user,
							...config.permissions.denyRead.project,
						],
					}
				: undefined,
			leaf: true,
		},
		{
			path: ['nanocoder', 'sandbox'],
			file: agents,
			effective: config.sandbox,
			leaf: true,
		},
		{
			path: ['nanocoder', 'autoCommit'],
			file: agents,
			effective: config.autoCommit,
			leaf: true,
		},
		{
			path: ['nanocoder', 'gitContext'],
			file: agents,
			effective: config.gitContext,
			leaf: true,
		},
		{
			path: ['nanocoder', 'promptLanes'],
			file: agents,
			effective: config.promptLanes,
			leaf: true,
		},
		{
			path: ['nanocoder', 'terminalTitle'],
			file: agents,
			// Unset means on, so report the value the TUI actually uses.
			effective: config.terminalTitle ?? true,
			leaf: true,
		},
		{
			path: ['nanocoder', 'defaultProfile'],
			file: agents,
			effective: loadDefaultProfileName(cwd),
			leaf: true,
		},
		{
			path: ['nanocoder', 'profiles'],
			file: agents,
			effective: loadAvailableProfiles(cwd),
			leaf: true,
		},
	];
}

/** Raw layers that can actually supply this block's value. */
function candidateLayers(spec: BlockSpec, layers: RawLayer[]): RawLayer[] {
	return layers.filter(
		layer =>
			layer.file === spec.file &&
			(spec.layers === undefined || spec.layers.includes(layer.layer)),
	);
}

/** Highest-precedence raw layer that contains the block, if any. */
function winningLayer(
	spec: BlockSpec,
	layers: RawLayer[],
): RawLayer | undefined {
	const candidates = candidateLayers(spec, layers);
	for (let i = candidates.length - 1; i >= 0; i--) {
		const layer = candidates[i] as RawLayer;
		const raw = rawBlockValue(layer, spec.path);
		if (raw !== undefined && (!spec.accept || spec.accept(raw))) {
			return layer;
		}
	}
	return undefined;
}

/** Resolve a profile's mode alias without fabricating it in raw config. */
function rawBlockValue(layer: RawLayer, path: string[]): unknown {
	if (
		layer.layer === 'profile' &&
		path.length === 2 &&
		path[0] === 'nanocoder' &&
		path[1] === 'defaultMode'
	) {
		const profile = getAt(layer.data, ['nanocoder']);
		if (isObject(profile)) return profile.mode ?? profile.defaultMode;
	}
	return getAt(layer.data, path);
}

function rawBlockOrigin(layer: RawLayer, path: string[]): string {
	return layer.layer === 'profile' &&
		path.length === 2 &&
		path[0] === 'nanocoder' &&
		path[1] === 'defaultMode'
		? (layer.profileModeOrigin ?? layer.path)
		: layer.path;
}

function resolveBlockEntries(
	spec: BlockSpec,
	layers: RawLayer[],
): EffectiveConfigEntry[] {
	const blockKey = spec.path.join('.');
	const winner = winningLayer(spec, layers);
	const candidates = candidateLayers(spec, layers);
	const losers = candidates
		.filter(l => rawBlockValue(l, spec.path) !== undefined && l !== winner)
		.reverse();
	const ignored =
		spec.layers === undefined
			? []
			: layers.filter(
					layer =>
						layer.file === spec.file &&
						!spec.layers?.includes(layer.layer) &&
						getAt(layer.data, spec.path) !== undefined,
				);

	const envRaw = spec.env ? process.env[spec.env.variable] : undefined;
	const envActive =
		spec.env !== undefined && envRaw !== undefined && envRaw.trim() !== '';

	// The leaf set is the union of the resolved value's fields and the fields
	// every raw layer declares. A field that exists *only* in a losing layer
	// still needs a row — it is precisely the value the winning file silently
	// discarded, and reporting it is the point of the command. Building the
	// list from the resolved value alone hid those for blocks with no built-in
	// defaults, where nothing backfills the missing field.
	const leafPaths = new Map<string, string[]>();
	const collect = (value: unknown) => {
		for (const leaf of flattenLeaves(value, [], spec.depth ?? 1)) {
			leafPaths.set(leaf.path.join('\u0000'), leaf.path);
		}
	};
	collect(spec.effective);
	for (const layer of candidates) {
		const raw = rawBlockValue(layer, spec.path);
		if (raw !== undefined) collect(raw);
	}

	const leaves = spec.leaf
		? [{path: [] as string[], value: spec.effective}]
		: [...leafPaths.values()].map(path => ({
				path,
				value: getAt(isObject(spec.effective) ? spec.effective : null, path),
			}));

	return leaves.map(leaf => {
		const key = [...spec.path, ...leaf.path].join('.');
		const keyHint = leaf.path[leaf.path.length - 1] ?? blockKey;
		// `in` would traverse the prototype chain, so a config key named
		// `toString` would be reported as having a built-in default.
		const hasDefault =
			spec.defaults !== undefined &&
			leaf.path.length === 1 &&
			leaf.path[0] !== undefined &&
			Object.hasOwn(spec.defaults, leaf.path[0]);
		const defaultValue = hasDefault
			? spec.defaults?.[leaf.path[0] as string]
			: undefined;

		const shadowed: ConfigValueAt[] = [];
		const pushRaw = (layer: RawLayer) => {
			const raw =
				leaf.path.length === 0
					? rawBlockValue(layer, spec.path)
					: getAt(layer.data, [...spec.path, ...leaf.path]);
			if (raw === undefined) return;
			const {value, redacted} = redactValue(raw, keyHint);
			shadowed.push({
				layer: layer.layer,
				origin: rawBlockOrigin(layer, spec.path),
				value,
				redacted,
			});
		};

		// Env wins outright; the winning file (if any) becomes shadowed too.
		const winnerSuppliesLeaf =
			winner !== undefined &&
			(leaf.path.length === 0
				? rawBlockValue(winner, spec.path)
				: getAt(winner.data, [...spec.path, ...leaf.path])) !== undefined &&
			(!spec.accept || spec.accept(rawBlockValue(winner, spec.path)));

		if (envActive && spec.env?.leaf === leaf.path[0]) {
			if (winner) pushRaw(winner);
			for (const loser of losers) pushRaw(loser);
			const {value, redacted} = redactValue(leaf.value, keyHint);
			return {
				key,
				value,
				redacted,
				layer: 'env' as const,
				origin: spec.env.variable,
				hasDefault,
				defaultValue,
				shadowed,
				block: blockKey,
				blockOrigin: winner?.path,
				blockLayer: winner?.layer,
				rule: 'env' as const,
			};
		}

		// When the winner claimed the block but left this field out, the
		// built-in default is what runs, and every losing file's copy of the
		// field is ignored — captured as shadowed either way.
		for (const loser of losers) pushRaw(loser);
		for (const ignoredLayer of ignored) pushRaw(ignoredLayer);

		const {value, redacted} = redactValue(leaf.value, keyHint);

		return {
			key,
			value,
			redacted,
			layer: winnerSuppliesLeaf ? winner.layer : ('default' as const),
			origin: winnerSuppliesLeaf
				? rawBlockOrigin(winner, spec.path)
				: 'built-in',
			hasDefault,
			defaultValue,
			shadowed,
			block: blockKey,
			blockOrigin: winner?.path,
			blockLayer: winner?.layer,
			rule: 'block' as const,
		};
	});
}

/**
 * Preferences resolution differs from every other block: `loadPreferences`
 * reads exactly one file, picked by `getClosestConfigFile`. So the project
 * file shadows the global one in full, and `NANOCODER_CONFIG_DIR` skips the
 * project lookup altogether.
 */
function resolvePreferencesEntries(layers: RawLayer[]): EffectiveConfigEntry[] {
	const candidates = layers.filter(
		l => l.file === 'nanocoder-preferences.json',
	);
	const project = candidates.find(l => l.layer === 'project');
	const global = candidates.find(l => l.layer === 'global');
	const explicitConfigDir = Boolean(process.env.NANOCODER_CONFIG_DIR);

	const winner =
		!explicitConfigDir && project?.exists ? project : (global ?? null);
	const loser = winner === project ? global : project;

	const effective = loadPreferences();
	const keys = Object.keys(effective).filter(key => key !== 'nanocoder');

	return keys.sort().map(key => {
		const {value, redacted} = redactValue(
			(effective as Record<string, unknown>)[key],
			key,
		);
		const shadowed: ConfigValueAt[] = [];
		const loserRaw = loser?.exists ? getAt(loser.data, [key]) : undefined;
		if (loser && loserRaw !== undefined) {
			const redactedLoser = redactValue(loserRaw, key);
			shadowed.push({
				layer: loser.layer,
				origin: loser.path,
				value: redactedLoser.value,
				redacted: redactedLoser.redacted,
			});
		}
		return {
			key: `preferences.${key}`,
			value,
			redacted,
			layer: (winner?.layer ?? 'default') as ConfigLayerId,
			origin: winner?.path ?? 'built-in',
			hasDefault: false,
			shadowed,
			rule: 'closest-file' as const,
		};
	});
}

/**
 * Providers and MCP servers merge by name across layers rather than replacing
 * one another, so each named entry gets its own row and its own winner.
 */
function resolveProviderEntries(layers: RawLayer[]): EffectiveConfigEntry[] {
	// Keyed by a Map, not an object: provider names come from user JSON, and a
	// provider literally named `__proto__` would otherwise reassign the
	// accumulator's prototype instead of storing an entry.
	const rawProviders = (layer: RawLayer): Map<string, unknown> => {
		const nested = getAt(layer.data, ['nanocoder', 'providers']);
		const top = getAt(layer.data, ['providers']);
		const list = Array.isArray(nested) ? nested : Array.isArray(top) ? top : [];
		const byName = new Map<string, unknown>();
		for (const provider of list) {
			if (isObject(provider) && typeof provider.name === 'string') {
				byName.set(provider.name, provider);
			}
		}
		return byName;
	};

	const fileLayers = layers.filter(l => l.file === 'agents.config.json');
	const envProviders = readEnvProviders();

	return (getAppConfig().providers ?? []).map(provider => {
		const name = provider.name;
		const found = fileLayers
			.filter(layer => rawProviders(layer).has(name))
			.reverse();
		// An env-provided provider outranks every file, so a same-named file
		// entry is shadowed rather than winning.
		const fromEnv = envProviders.has(name);
		const winner = fromEnv ? undefined : found[0];
		const {value, redacted} = redactValue(
			provider,
			name,
			fromEnv
				? envProviders.get(name)
				: winner && rawProviders(winner).get(name),
		);
		const shadowedLayers = fromEnv ? found : found.slice(1);

		const shadowed: ConfigValueAt[] = shadowedLayers.map(layer => {
			const raw = redactValue(rawProviders(layer).get(name), name);
			return {
				layer: layer.layer,
				origin: layer.path,
				value: raw.value,
				redacted: raw.redacted,
			};
		});

		return {
			key: `nanocoder.providers.${name}`,
			value,
			redacted,
			layer: (fromEnv ? 'env' : (winner?.layer ?? 'default')) as ConfigLayerId,
			origin: fromEnv
				? process.env.NANOCODER_PROVIDERS
					? 'NANOCODER_PROVIDERS'
					: 'NANOCODER_PROVIDERS_FILE'
				: (winner?.path ?? 'built-in'),
			hasDefault: false,
			shadowed,
			rule: 'merge-by-name' as const,
		};
	});
}

/**
 * Names of providers supplied through `NANOCODER_PROVIDERS` /
 * `NANOCODER_PROVIDERS_FILE`. Mirrors the shapes `loadEnvProviderConfigs`
 * accepts; a value that fails to parse simply contributes none, matching
 * the loader's own behaviour of falling back to the files.
 */
function readEnvProviders(): Map<string, unknown> {
	const providers = new Map<string, unknown>();
	let rawData = process.env.NANOCODER_PROVIDERS;
	const file = process.env.NANOCODER_PROVIDERS_FILE;
	if (!rawData && file && existsSync(file)) {
		try {
			rawData = readFileSync(file, 'utf-8');
		} catch {
			return providers;
		}
	}
	if (!rawData) return providers;

	try {
		const parsed: unknown = JSON.parse(stripUtf8Bom(rawData));
		const list = Array.isArray(parsed)
			? parsed
			: (getAt(isObject(parsed) ? parsed : null, ['nanocoder', 'providers']) ??
				getAt(isObject(parsed) ? parsed : null, ['providers']));
		if (!Array.isArray(list)) return providers;
		for (const provider of list) {
			if (isObject(provider) && typeof provider.name === 'string') {
				providers.set(provider.name, provider);
			}
		}
	} catch {
		// Unparseable env config: the loader ignores it too.
	}
	return providers;
}

/**
 * Raw server definitions from one layer, keyed by name. Mirrors
 * `parseMCPServers`, which only accepts the object form.
 */
function readMcpServers(
	data: Record<string, unknown> | null,
): Map<string, unknown> {
	const byName = new Map<string, unknown>();
	const servers = getAt(data, ['mcpServers']);
	if (!isObject(servers)) return byName;
	for (const [name, server] of Object.entries(servers)) {
		byName.set(name, isObject(server) ? {name, ...server} : server);
	}
	return byName;
}

/**
 * Servers supplied through the environment, plus which variable supplied
 * them. `NANOCODER_MCPSERVERS` is consulted first and the file variable is the
 * fallback, exactly as `loadEnvMCPConfigs` does — so reporting the file path
 * variable only when it is the one actually in use.
 */
function readEnvMcpServers(): {servers: Map<string, unknown>; origin: string} {
	const inline = process.env.NANOCODER_MCPSERVERS;
	const file = process.env.NANOCODER_MCPSERVERS_FILE;
	const origin = inline ? 'NANOCODER_MCPSERVERS' : 'NANOCODER_MCPSERVERS_FILE';

	let rawData = inline;
	if (!rawData && file && existsSync(file)) {
		try {
			rawData = readFileSync(file, 'utf-8');
		} catch {
			return {servers: new Map(), origin};
		}
	}
	if (!rawData) return {servers: new Map(), origin};

	try {
		const parsed: unknown = JSON.parse(stripUtf8Bom(rawData));
		if (Array.isArray(parsed)) {
			const byName = new Map<string, unknown>();
			for (const server of parsed) {
				if (isObject(server) && typeof server.name === 'string') {
					byName.set(server.name, server);
				}
			}
			return {servers: byName, origin};
		}
		return {
			servers: readMcpServers(isObject(parsed) ? parsed : null),
			origin,
		};
	} catch {
		return {servers: new Map(), origin};
	}
}

function resolveMcpEntries(
	cwd: string,
	configDir: string,
): EffectiveConfigEntry[] {
	const env = readEnvMcpServers();
	// Ascending precedence, matching `mergeMCPConfigs`: env beats profile
	// beats project beats global, and only a server of the same name is
	// displaced.
	let profileOrigin = `profile: unknown`;
	let profileServers = new Map<string, unknown>();
	try {
		const active = resolveActiveProfile(cwd);
		if (active) {
			profileOrigin = active.originFile ?? `profile: ${active.name}`;
			profileServers = readMcpServers(
				isObject(active.profile) ? active.profile : null,
			);
		}
	} catch {
		// A removed or renamed active profile is silently ignored so config
		// loading keeps falling back to the files instead of crashing mid-session.
	}

	const mcpLayers: Array<{
		layer: ConfigLayerId;
		origin: string;
		servers: Map<string, unknown>;
	}> = [
		{
			layer: 'global',
			origin: join(configDir, '.mcp.json'),
			servers: readMcpServers(parseJsonFile(join(configDir, '.mcp.json'))),
		},
		{
			layer: 'project',
			origin: join(cwd, '.mcp.json'),
			servers: readMcpServers(parseJsonFile(join(cwd, '.mcp.json'))),
		},
		{layer: 'profile', origin: profileOrigin, servers: profileServers},
		{layer: 'env', origin: env.origin, servers: env.servers},
	];

	return loadAllMCPConfigs(cwd).map(({server, source}) => {
		const name = server.name;
		const winnerIndex = mcpLayers.findIndex(l => l.layer === source);
		const winner = mcpLayers[winnerIndex];
		const {value, redacted} = redactValue(
			server,
			name,
			winner?.servers.get(name),
		);

		// Everything below the winning layer that names the same server is set
		// but unused — the same reporting providers already get.
		const shadowed: ConfigValueAt[] = mcpLayers
			.slice(0, Math.max(winnerIndex, 0))
			.filter(layer => layer.servers.has(name))
			.reverse()
			.map(layer => {
				const raw = redactValue(layer.servers.get(name), name);
				return {
					layer: layer.layer,
					origin: layer.origin,
					value: raw.value,
					redacted: raw.redacted,
				};
			});

		return {
			key: `mcpServers.${name}`,
			value,
			redacted,
			layer: source as ConfigLayerId,
			origin: winner?.origin ?? 'built-in',
			hasDefault: false,
			shadowed,
			rule: 'merge-by-name' as const,
		};
	});
}

/**
 * Resolve every known config key to its effective value plus provenance.
 *
 * `cwd` and `configDir` default to the live process values; tests pass them
 * explicitly.
 */
export function resolveEffectiveConfig(options?: {
	cwd?: string;
	configDir?: string;
}): EffectiveConfig {
	const cwd = options?.cwd ?? process.cwd();
	const configDir = options?.configDir ?? getConfigPath();
	getAppConfig();
	loadPreferences();

	const rawLayers = readRawLayers(cwd, configDir);

	const entries: EffectiveConfigEntry[] = [
		...blockSpecs(cwd).flatMap(spec => resolveBlockEntries(spec, rawLayers)),
		...resolvePreferencesEntries(rawLayers),
		...resolveProviderEntries(rawLayers),
		...resolveMcpEntries(cwd, configDir),
	].filter(entry => entry.value !== undefined || entry.shadowed.length > 0);

	const explicitConfigDir = Boolean(process.env.NANOCODER_CONFIG_DIR);
	const layers: ConfigLayerInfo[] = [
		{layer: 'default', origin: 'built-in', exists: true},
		...rawLayers
			.slice()
			.sort(
				(a, b) =>
					LAYER_PRECEDENCE.indexOf(a.layer) - LAYER_PRECEDENCE.indexOf(b.layer),
			)
			.map(layer => ({
				layer: layer.layer,
				origin: layer.path,
				exists: layer.exists,
				error: layer.error,
				skipped:
					explicitConfigDir &&
					layer.layer === 'project' &&
					layer.file === 'nanocoder-preferences.json' &&
					layer.exists
						? 'NANOCODER_CONFIG_DIR is set, so preferences are read from the config directory only'
						: undefined,
			})),
	];

	let activeProfile: string | undefined;
	try {
		activeProfile = getActiveProfileName(cwd);
	} catch {
		// Ignore
	}

	return {cwd, configDir, activeProfile, layers, entries};
}

/**
 * Entries whose effective value is not the built-in default, plus every entry
 * that is shadowing a value set in a lower layer. This is what `config diff`
 * renders: the complete set of places a config file is changing behaviour.
 */
export function selectOverrides(
	config: EffectiveConfig,
): EffectiveConfigEntry[] {
	return config.entries.filter(
		entry => entry.layer !== 'default' || entry.shadowed.length > 0,
	);
}

/**
 * Find entries matching a user-supplied key. Matches an exact dotted key
 * first, then a dotted prefix (so `nanocoder.autoCompact` returns the whole
 * block), then the same two with a `nanocoder.` prefix added, then
 * case-insensitively, and finally as a substring so a bare `threshold` still
 * finds something.
 *
 * A `nanocoder.`-prefixed query also falls back to the same key under
 * `preferences.`, because every other setting lives under `nanocoder.` and
 * reaching for `nanocoder.notifications` is the natural habit — the key just
 * happens to live at the top level of nanocoder-preferences.json.
 */
export function findEntries(
	config: EffectiveConfig,
	key: string,
): EffectiveConfigEntry[] {
	const query = key.trim();
	if (query === '') return [];

	const candidates = [query, `nanocoder.${query}`, `preferences.${query}`];
	if (query.startsWith('nanocoder.')) {
		candidates.push(`preferences.${query.slice('nanocoder.'.length)}`);
	}

	for (const candidate of candidates) {
		const exact = config.entries.filter(entry => entry.key === candidate);
		if (exact.length > 0) return exact;
	}
	for (const candidate of candidates) {
		const prefixed = config.entries.filter(entry =>
			entry.key.startsWith(`${candidate}.`),
		);
		if (prefixed.length > 0) return prefixed;
	}

	const lower = query.toLowerCase();
	const insensitive = config.entries.filter(
		entry =>
			entry.key.toLowerCase() === lower ||
			entry.key.toLowerCase().startsWith(`${lower}.`),
	);
	if (insensitive.length > 0) return insensitive;

	return config.entries.filter(entry =>
		entry.key.toLowerCase().includes(lower),
	);
}
