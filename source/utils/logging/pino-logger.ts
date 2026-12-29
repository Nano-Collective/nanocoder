/**
 * Pino logger implementation with environment-specific transport support
 */

import {existsSync, mkdirSync, openSync} from 'fs';
import {join} from 'path';
import pino, {type Logger as PinoLogger} from 'pino';
import {getLogPath} from '@/config/platform-dirs';
import {getPackageVersion} from '@/utils/package-version';
import {createConfig} from './config.js';
import {createLogMethods} from './log-method-factory.js';
import {createRedactionRules, redactLogEntry} from './redaction.js';
import type {
	EnvironmentTransportConfig,
	Logger,
	LoggerConfig,
	LogLevel,
	PiiRedactionRules,
	PinoTransportOptions,
} from './types.js';

const LEVELS = ['fatal', 'error', 'warn', 'info', 'http', 'debug', 'trace'];

/**
 * Callers log `(message, fields)`, but pino reads a second argument as a
 * printf value and drops it, so the fields never reach the log file. This
 * hands pino `(fields, message)` instead, redacting the fields first.
 */
function pinoCallShape(
	logger: PinoLogger,
	redactionRules?: PiiRedactionRules,
): Record<string, (...args: unknown[]) => unknown> {
	const target = logger as unknown as Record<
		string,
		(...args: unknown[]) => unknown
	>;
	const methods: Record<string, (...args: unknown[]) => unknown> = {};
	for (const level of LEVELS) {
		if (typeof target[level] !== 'function') continue;
		methods[level] = (...args: unknown[]) => {
			const [message, fields] = args;
			if (
				args.length === 2 &&
				typeof message === 'string' &&
				typeof fields === 'object' &&
				fields !== null &&
				!Array.isArray(fields)
			) {
				const entry =
					redactionRules && !(fields instanceof Error)
						? redactLogEntry(fields as Record<string, unknown>, redactionRules)
						: fields;
				return target[level].call(logger, entry, message);
			}
			return target[level].apply(logger, args);
		};
	}
	return methods;
}

/**
 * Type guard to check if a value is a Promise
 * Handles void returns properly by checking for specific Promise characteristics
 */
function _isPromise<T>(value: T | Promise<T> | void): value is Promise<T> {
	return (
		value !== null &&
		value !== undefined &&
		typeof value === 'object' &&
		'then' in value
	);
}

type FileDestination = ReturnType<typeof pino.destination>;

const openDestinations = new Set<FileDestination>();
let exitHandlerRegistered = false;

/**
 * The async destination buffers; a CLI that calls process.exit() right after
 * logging (`run`, `--json`) would otherwise drop the last lines, typically
 * the warn/error that explains the exit. One shared exit handler, so creating
 * many loggers does not pile up listeners.
 */
function flushOnExit(destination: FileDestination): void {
	openDestinations.add(destination);
	destination.once('close', () => openDestinations.delete(destination));
	if (exitHandlerRegistered) return;
	exitHandlerRegistered = true;
	process.once('exit', () => {
		for (const dest of openDestinations) {
			try {
				dest.flushSync();
			} catch {
				// Not open yet or already closed: nothing to flush.
			}
		}
	});
}

/**
 * Determine transport configuration based on environment and CLI settings
 * Currently returns a fixed configuration for all environments (file logging only)
 */
function determineTransportConfig(): EnvironmentTransportConfig {
	// All environments: file only, no console - simplified approach
	return {
		enableFile: true, // Always enable file logging
		enableConsole: false, // Never use console transport
	};
}

/**
 * Create unified logger using file transport for all environments
 */
function createEnvironmentLogger(
	baseConfig: pino.LoggerOptions,
	transportConfig: EnvironmentTransportConfig,
): Logger {
	// NANOCODER_LOG_DISABLE_FILE wins over NANOCODER_LOG_LEVEL: no log
	// directory, no daily file, nothing written.
	if (process.env.NANOCODER_LOG_DISABLE_FILE === 'true') {
		return createEnhancedLogger(pino({...baseConfig, level: 'silent'}));
	}

	const logDir = getLogPath();

	// Create single file transport logger for all environments
	if (transportConfig.enableFile && !transportConfig.enableConsole) {
		// Ensure directory exists
		if (!existsSync(logDir)) {
			mkdirSync(logDir, {recursive: true});
		}

		// Use Intl.DateTimeFormat for local timezone-aware date formatting
		const now = new Date();
		const localDate = new Intl.DateTimeFormat('en-CA', {
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		})
			.format(now)
			.replace(/\//g, '-');

		const logFilePath = join(logDir, `nanocoder-${localDate}.log`);

		// Use pino.destination() instead of pino.transport() for synchronous flush support.
		// Open the file here, synchronously, and hand over the descriptor: given a
		// path, sonic-boom opens it asynchronously, and a process that exits
		// before that finishes (a fast `nanocoder verify --help`) makes pino's own
		// exit hook throw "sonic boom is not ready yet", which the shutdown
		// manager reports as a fatal error and turns into exit code 1.
		mkdirSync(logDir, {recursive: true});
		const destination = pino.destination({
			dest: openSync(logFilePath, 'a'),
			sync: false, // Async writes for performance
		});

		flushOnExit(destination);

		const pinoLogger = pino(baseConfig, destination);
		const redactionRules = createRedactionRules(
			Array.isArray(baseConfig.redact) ? baseConfig.redact : [],
			true, // Enable email redaction
			true, // Enable user ID redaction
		);

		return createEnhancedLogger(pinoLogger, destination, redactionRules);
	}

	// This should never be reached with current configuration
	// If we get here, it means determineTransportConfig returned an invalid config
	throw new Error(
		'Invalid transport configuration: enableFile must be true and enableConsole must be false',
	);
}

/**
 * Create enhanced logger with correlation and redaction support
 */
function createEnhancedLogger(
	pinoLogger: PinoLogger,
	destination?: pino.DestinationStream,
	redactionRules?: PiiRedactionRules,
): Logger {
	const logMethods = createLogMethods(
		pinoCallShape(pinoLogger, redactionRules),
	);

	return {
		...logMethods,

		child: (bindings: Record<string, unknown>) => {
			return createEnhancedChild(pinoLogger, bindings, redactionRules);
		},

		isLevelEnabled: (level: LogLevel) => {
			return pinoLogger.isLevelEnabled(level);
		},

		flush: async (): Promise<void> => {
			if (destination && 'flush' in destination) {
				const flushMethod = destination.flush as (() => void) | undefined;
				if (flushMethod && typeof flushMethod === 'function') {
					// Bound call: sonic-boom's methods read `this`.
					flushMethod.call(destination);
				}
			}
		},

		flushSync: (): void => {
			if (destination && 'flushSync' in destination) {
				const flushSyncMethod = destination.flushSync as
					| (() => void)
					| undefined;
				if (flushSyncMethod && typeof flushSyncMethod === 'function') {
					try {
						flushSyncMethod.call(destination);
					} catch {
						// Not open yet or already closed: nothing to flush.
					}
				}
			}
		},

		end: async (): Promise<void> => {
			if (destination && 'end' in destination) {
				const endMethod = destination.end as (() => void) | undefined;
				if (endMethod && typeof endMethod === 'function') {
					try {
						(destination as {end: () => void}).end();
					} catch (error: unknown) {
						// Ignore errors when ending an already-closed or invalid stream
						// This can happen when end() is called multiple times or the destination
						// is in an invalid state (e.g., during test cleanup)
						const errorMsg =
							error instanceof Error ? error.message : String(error);
						// Only log unexpected errors, not "destroyed" property access errors
						if (!errorMsg.includes('destroyed')) {
							console.warn(
								`[Logger] Warning: Error ending destination stream: ${errorMsg}`,
							);
						}
					}
				}
			}
		},

		// Store destination for direct access if needed
		_destination: destination,
	};
}

/**
 * Create enhanced child logger with correlation and redaction
 */
function createEnhancedChild(
	parent: PinoLogger,
	bindings: Record<string, unknown>,
	redactionRules?: PiiRedactionRules,
): Logger {
	const child = parent.child(bindings);

	const logMethods = createLogMethods(pinoCallShape(child, redactionRules));

	return {
		...logMethods,

		child: (moreBindings: Record<string, unknown>) => {
			return createEnhancedChild(child, moreBindings, redactionRules);
		},

		isLevelEnabled: (level: LogLevel) => {
			return child.isLevelEnabled(level);
		},

		flush: async (): Promise<void> => {
			// Child loggers don't have direct access to destination
			// Flush is a no-op for children
		},

		flushSync: (): void => {
			// Child loggers don't have direct access to destination
			// FlushSync is a no-op for children
		},

		end: async (): Promise<void> => {
			// Child loggers don't have direct access to destination
			// End is a no-op for children
		},
	};
}

/**
 * Create a Pino logger with environment-specific transports and CLI configuration
 */
export function createPinoLogger(config?: Partial<LoggerConfig>): Logger {
	const finalConfig = createConfig(config);

	// Determine transport configuration
	const transportConfig = determineTransportConfig();

	// Base Pino configuration with updated fields
	const baseConfig: pino.LoggerOptions = {
		level: finalConfig.level,
		redact: finalConfig.redact,
		formatters: {
			level: (label: string, _number: number) => ({level: label.toUpperCase()}),
		},
		timestamp: pino.stdTimeFunctions.isoTime,
		base: {
			pid: process.pid,
			platform: process.platform,
			arch: process.arch,
			service: 'nanocoder',
			version: getPackageVersion(),
			environment: process.env.NODE_ENV || 'production',
			nodeVersion: process.version,
		},
	};

	// Create environment-specific logger using transports
	const logger = createEnvironmentLogger(baseConfig, transportConfig);
	return logger;
}

/**
 * Create a logger with custom transport configuration (for advanced usage)
 */
export function createLoggerWithTransport(
	config?: Partial<LoggerConfig>,
	transport?: pino.DestinationStream | PinoTransportOptions,
): Logger {
	const finalConfig = createConfig(config);

	// Handle transport parameter
	let actualTransport: pino.DestinationStream | undefined;
	if (transport) {
		if (typeof transport === 'object' && 'target' in transport) {
			actualTransport = pino.transport(transport) as pino.DestinationStream;
		} else {
			actualTransport = transport;
		}
	}

	const pinoConfig: pino.LoggerOptions = {
		level: finalConfig.level,
		redact: finalConfig.redact,
		formatters: {
			level: (label: string, _number: number) => ({level: label.toUpperCase()}),
		},
		base: {
			pid: process.pid,
			platform: process.platform,
			arch: process.arch,
			service: 'nanocoder',
			version: getPackageVersion(),
			environment: process.env.NODE_ENV || 'production',
			nodeVersion: process.version,
		},
	};

	const pinoLogger = actualTransport
		? pino(pinoConfig, actualTransport)
		: pino(pinoConfig);
	const redactionRules = createRedactionRules(
		finalConfig.redact,
		true, // Enable email redaction
		true, // Enable user ID redaction
	);

	return createEnhancedLogger(pinoLogger, actualTransport, redactionRules);
}

/**
 * Get logger statistics
 */
export function getLoggerStats(): {
	level: string;
	silent: boolean;
	environment: string;
} {
	const config = createConfig();
	const environment = process.env.NODE_ENV || 'production';
	return {
		level: config.level,
		silent: config.level === 'silent',
		environment,
	};
}
