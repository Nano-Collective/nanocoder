import test from 'ava';
import {writeFileSync, mkdirSync, mkdtempSync, rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {loadAllMCPConfigs, loadGlobalMCPConfig, loadProjectMCPConfig, loadAllProviderConfigs, mergeMCPConfigs} from '@/config/mcp-config-loader';
import {setMessageQueueSink} from '@/utils/message-queue-core';
import {TransportFactory} from '@/mcp/transport-factory';
import {isProtectedEnvKey} from '@/config/project-dotenv';

test.beforeEach(t => {
    // Create a temporary directory for testing
    // Unique per test: invalid-provider warnings are reported once per path.
    const testDir = mkdtempSync(join(tmpdir(), 'nanocoder-test-'));
    t.context.testDir = testDir;
    t.context.originalCwd = process.cwd();

    // Change to the test directory
    process.chdir(testDir);
});

test.afterEach(t => {
    // Restore cwd first: Windows cannot rm the current working directory.
    process.chdir(t.context.originalCwd as string);
    rmSync(t.context.testDir as string, {recursive: true, force: true});
});

test('loadProjectMCPConfig - loads object format from .mcp.json', t => {
    const testDir = t.context.testDir as string;

    const config = {
        mcpServers: {
            'test-server': {
                transport: 'stdio',
                command: 'npx',
                args: ['test-server']
            },
            'another-server': {
                transport: 'http',
                url: 'http://localhost:8080'
            }
        }
    };

    writeFileSync(join(testDir, '.mcp.json'), JSON.stringify(config));

    const result = loadProjectMCPConfig();
    t.is(result.length, 2);
    t.is(result[0].server.name, 'test-server');
    t.is(result[0].server.transport, 'stdio');
    t.is(result[1].server.name, 'another-server');
    t.is(result[1].server.transport, 'http');
    t.is(result[0].source, 'project');
});

test('loadProjectMCPConfig - loads alwaysAllow from .mcp.json', t => {
    const testDir = t.context.testDir as string;

    const config = {
        mcpServers: {
            'filesystem': {
                transport: 'stdio',
                command: 'npx',
                args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
                alwaysAllow: ['list_directory', 'read_file']
            }
        }
    };

    writeFileSync(join(testDir, '.mcp.json'), JSON.stringify(config));

    const result = loadProjectMCPConfig();
    t.is(result.length, 1);
    t.deepEqual(result[0].server.alwaysAllow, ['list_directory', 'read_file']);
});

test('loadProjectMCPConfig - loads all supported fields from .mcp.json', t => {
    const testDir = t.context.testDir as string;

    const config = {
        mcpServers: {
            'full-server': {
                transport: 'http',
                url: 'https://example.com/mcp',
                headers: {'Authorization': 'Bearer token'},
                timeout: 45000,
                toolTimeout: 600000,
                resetTimeoutOnProgress: false,
                alwaysAllow: ['search'],
                description: 'A test server',
                tags: ['test', 'example'],
                enabled: true
            }
        }
    };

    writeFileSync(join(testDir, '.mcp.json'), JSON.stringify(config));

    const result = loadProjectMCPConfig();
    t.is(result.length, 1);
    const server = result[0].server;
    t.is(server.name, 'full-server');
    t.is(server.transport, 'http');
    t.is(server.url, 'https://example.com/mcp');
    t.deepEqual(server.headers, {'Authorization': 'Bearer token'});
    t.is(server.timeout, 45000);
    t.is(server.toolTimeout, 600000);
    t.is(server.resetTimeoutOnProgress, false);
    t.deepEqual(server.alwaysAllow, ['search']);
    t.is(server.description, 'A test server');
    t.deepEqual(server.tags, ['test', 'example']);
    t.is(server.enabled, true);
});

test('MCP config loading preserves health intervals and invalid values for validation', t => {
	const originalEnv = process.env.NANOCODER_MCPSERVERS;
	try {
		for (const healthCheckInterval of [0, 1234, -1]) {
			const server = {
				transport: 'http',
				url: 'http://localhost/mcp',
				healthCheckInterval,
			};
			writeFileSync(
				join(t.context.testDir as string, '.mcp.json'),
				JSON.stringify({mcpServers: {'project-health': server}}),
			);
			process.env.NANOCODER_MCPSERVERS = JSON.stringify([
				{name: 'env-health', ...server},
			]);
			const loaded = loadAllMCPConfigs();
			for (const name of ['project-health', 'env-health']) {
				const config = loaded.find(entry => entry.server.name === name)?.server;
				t.truthy(config);
				t.is(config?.healthCheckInterval, healthCheckInterval);
				if (config) {
					t.is(
						TransportFactory.validateServerConfig(config).valid,
						healthCheckInterval >= 0,
					);
				}
			}
		}
	} finally {
		if (originalEnv === undefined) delete process.env.NANOCODER_MCPSERVERS;
		else process.env.NANOCODER_MCPSERVERS = originalEnv;
	}
});

test('loadProjectMCPConfig - keeps pre-substitution env/headers in raw fields', t => {
    const testDir = t.context.testDir as string;
    const originalKey = process.env.MY_LOADER_TEST_KEY;
    process.env.MY_LOADER_TEST_KEY = 'resolved-from-env';

    try {
        writeFileSync(
            join(testDir, '.mcp.json'),
            JSON.stringify({
                mcpServers: {
                    'raw-snapshot': {
                        transport: 'http',
                        url: 'http://localhost:1',
                        env: {API_KEY: '$MY_LOADER_TEST_KEY'},
                        headers: {Authorization: '$MY_LOADER_TEST_KEY'},
                    },
                },
            }),
        );

        const result = loadProjectMCPConfig();
        t.is(result.length, 1);
        const server = result[0].server;
        t.is(server.env?.API_KEY, 'resolved-from-env');
        t.is(server.headers?.Authorization, 'resolved-from-env');
        t.is(server.rawEnv?.API_KEY, '$MY_LOADER_TEST_KEY');
        t.is(server.rawHeaders?.Authorization, '$MY_LOADER_TEST_KEY');
    } finally {
        if (originalKey !== undefined) {
            process.env.MY_LOADER_TEST_KEY = originalKey;
        } else {
            delete process.env.MY_LOADER_TEST_KEY;
        }
    }
});

test('loadProjectMCPConfig - ignores array format', t => {
    const testDir = t.context.testDir as string;

    const config = {
        mcpServers: [
            {
                name: 'test-server',
                transport: 'stdio',
                command: 'npx',
                args: ['test-server']
            }
        ]
    };

    writeFileSync(join(testDir, '.mcp.json'), JSON.stringify(config));

    const result = loadProjectMCPConfig();
    t.is(result.length, 0);
});

test('loadGlobalMCPConfig - loads from global .mcp.json', t => {
    const testDir = t.context.testDir as string;

    const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
    try {
        process.env.NANOCODER_CONFIG_DIR = testDir;

        const config = {
            mcpServers: {
                'global-server': {
                    transport: 'stdio',
                    command: 'npx',
                    args: ['global-server']
                }
            }
        };

        writeFileSync(join(testDir, '.mcp.json'), JSON.stringify(config));

        const result = loadGlobalMCPConfig();
        const testServer = result.find(server => server.server.name === 'global-server');
        t.truthy(testServer, 'Test server should be found');
        t.is(testServer?.server.name, 'global-server');
        t.is(testServer?.source, 'global');
    } finally {
        if (originalConfigDir !== undefined) {
            process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
        } else {
            delete process.env.NANOCODER_CONFIG_DIR;
        }
    }
});

test('loadGlobalMCPConfig - does not load from agents.config.json', t => {
    const testDir = t.context.testDir as string;

    const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
    try {
        process.env.NANOCODER_CONFIG_DIR = testDir;

        // Only place MCP servers in agents.config.json (no .mcp.json)
        const config = {
            nanocoder: {
                mcpServers: {
                    'legacy-server': {
                        transport: 'stdio',
                        command: 'npx',
                        args: ['legacy-server']
                    }
                }
            }
        };

        writeFileSync(join(testDir, 'agents.config.json'), JSON.stringify(config));

        const result = loadGlobalMCPConfig();
        const legacyServer = result.find(server => server.server.name === 'legacy-server');
        t.falsy(legacyServer, 'MCP servers in agents.config.json should no longer be loaded');
    } finally {
        if (originalConfigDir !== undefined) {
            process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
        } else {
            delete process.env.NANOCODER_CONFIG_DIR;
        }
    }
});

test('mergeMCPConfigs - project configs override global configs', t => {
    const projectServers = [
        {
            server: {
                name: 'shared-server',
                transport: 'stdio',
                command: 'npx',
                args: ['project-version']
            },
            source: 'project' as const
        },
        {
            server: {
                name: 'project-only',
                transport: 'http',
                url: 'http://project-only:8080'
            },
            source: 'project' as const
        }
    ];

    const globalServers = [
        {
            server: {
                name: 'shared-server',
                transport: 'stdio',
                command: 'npx',
                args: ['global-version']
            },
            source: 'global' as const
        },
        {
            server: {
                name: 'global-only',
                transport: 'websocket',
                url: 'ws://global-only:8080'
            },
            source: 'global' as const
        }
    ];

    const result = mergeMCPConfigs(projectServers, globalServers);

    // Should have 3 servers (shared-server from project, project-only, global-only)
    t.is(result.length, 3);

    const sharedServer = result.find(s => s.server.name === 'shared-server');
    t.is(sharedServer?.server.args?.[0], 'project-version'); // Project version should win
    t.is(sharedServer?.source, 'project');

    const projectOnly = result.find(s => s.server.name === 'project-only');
    t.truthy(projectOnly);
    t.is(projectOnly?.source, 'project');

    const globalOnly = result.find(s => s.server.name === 'global-only');
    t.truthy(globalOnly);
    t.is(globalOnly?.source, 'global');
});

test('mergeMCPConfigs - profile servers rank between env and project', t => {
    const base = (source: 'global' | 'project' | 'profile' | 'env', suffix: string) => ({
        server: {
            name: 'shared-server',
            transport: 'stdio',
            command: 'npx',
            args: [suffix],
        },
        source,
    });
    const result = mergeMCPConfigs(
        [base('project', 'project-version')],
        [base('global', 'global-version')],
        [base('env', 'env-version')],
        [base('profile', 'profile-version')],
    );

    t.is(result.length, 1);
    const shared = result.find(s => s.server.name === 'shared-server');
    t.truthy(shared);
    t.is(shared?.server.args?.[0], 'env-version');
    t.is(shared?.source, 'env');

    // Without env, profile outranks project which outranks global.
    const withoutEnv = mergeMCPConfigs(
        [base('project', 'project-version')],
        [base('global', 'global-version')],
        [],
        [base('profile', 'profile-version')],
    );
    t.is(withoutEnv.length, 1);
    t.is(withoutEnv[0]?.server.args?.[0], 'profile-version');
    t.is(withoutEnv[0]?.source, 'profile');
});

test('mergeMCPConfigs - profile servers do not override env servers', t => {
    const result = mergeMCPConfigs(
        [],
        [],
        [{server: {name: 'env-only', transport: 'stdio', command: 'x'}, source: 'env'}],
        [{server: {name: 'env-only', transport: 'stdio', command: 'profile'}, source: 'profile'}],
    );

    t.is(result.length, 1);
    t.is(result[0]?.server.command, 'x');
    t.is(result[0]?.source, 'env');
});

test('loadAllMCPConfigs - loads mcpServers from the active profile', t => {
    const testDir = t.context.testDir as string;
    writeFileSync(
        join(testDir, 'agents.config.json'),
        JSON.stringify({
            nanocoder: {
                defaultProfile: 'fast',
                profiles: {
                    fast: {
                        mcpServers: {
                            'profile-server': {
                                transport: 'stdio',
                                command: 'profile-cmd',
                                args: ['--from-profile'],
                            },
                        },
                    },
                },
            },
        }),
    );

    const result = loadAllMCPConfigs();
    const profileServer = result.find(s => s.server.name === 'profile-server');
    t.truthy(profileServer, 'profile mcpServers should be loaded');
    t.is(profileServer?.source, 'profile');
    t.is(profileServer?.server.command, 'profile-cmd');
    t.deepEqual(profileServer?.server.args, ['--from-profile']);
});

test('loadAllProviderConfigs - loads providers from project config', t => {
    const testDir = t.context.testDir as string;

    const originalCwd = process.cwd();
    try {
        process.chdir(testDir);

        const projectConfig = {
            nanocoder: {
                providers: [
                    {
                        name: 'project-provider',
                        baseUrl: 'http://project.example.com',
                        apiKey: 'project-key',
                        models: ['model-1']
                    }
                ]
            }
        };
        writeFileSync(join(testDir, 'agents.config.json'), JSON.stringify(projectConfig));

        const result = loadAllProviderConfigs();
        const testProvider = result.find(provider => provider.name === 'project-provider');
        t.truthy(testProvider, 'Test provider should be found');
        t.is(testProvider?.name, 'project-provider');
    } finally {
        process.chdir(originalCwd);
    }
});

test('loadProjectMCPConfig - handles empty .mcp.json gracefully', t => {
    const testDir = t.context.testDir as string;

    writeFileSync(join(testDir, '.mcp.json'), '{}');

    const result = loadProjectMCPConfig();
    t.is(result.length, 0);
});

test('loadProjectMCPConfig - handles .mcp.json with empty mcpServers object', t => {
    const testDir = t.context.testDir as string;

    const config = { mcpServers: {} };
    writeFileSync(join(testDir, '.mcp.json'), JSON.stringify(config));

    const result = loadProjectMCPConfig();
    t.is(result.length, 0);
});

// ============================================================================
// Environment Variable Configuration Tests (Issue #307)
// ============================================================================

test('loadEnvMCPConfigs - loads from NANOCODER_MCPSERVERS environment variable', t => {
    const originalValue = process.env.NANOCODER_MCPSERVERS;

    try {
        const config = [
            {
                name: 'env-server',
                transport: 'stdio',
                command: 'npx',
                args: ['env-server']
            }
        ];
        process.env.NANOCODER_MCPSERVERS = JSON.stringify(config);

        // Access through loadAllMCPConfigs which internally calls loadEnvMCPConfigs
        const allConfigs = loadAllMCPConfigs();

        // Should find the env server
        const envServer = allConfigs.find(c => c.server.name === 'env-server');
        t.truthy(envServer);
        t.is(envServer?.source, 'env');
    } finally {
        if (originalValue !== undefined) {
            process.env.NANOCODER_MCPSERVERS = originalValue;
        } else {
            delete process.env.NANOCODER_MCPSERVERS;
        }
    }
});

test('loadEnvMCPConfigs - supports mcpServers wrapper format', t => {
    const originalValue = process.env.NANOCODER_MCPSERVERS;

    try {
        const config = {
            mcpServers: {
                'wrapped-server': {
                    transport: 'http',
                    url: 'http://localhost:9090'
                }
            }
        };
        process.env.NANOCODER_MCPSERVERS = JSON.stringify(config);

        const allConfigs = loadAllMCPConfigs();

        const wrappedServer = allConfigs.find(c => c.server.name === 'wrapped-server');
        t.truthy(wrappedServer);
        t.is(wrappedServer?.source, 'env');
        t.is(wrappedServer?.server.url, 'http://localhost:9090');
    } finally {
        if (originalValue !== undefined) {
            process.env.NANOCODER_MCPSERVERS = originalValue;
        } else {
            delete process.env.NANOCODER_MCPSERVERS;
        }
    }
});

test('loadEnvMCPConfigs - loads from NANOCODER_MCPSERVERS_FILE', t => {
    const testDir = t.context.testDir as string;
    const originalValue = process.env.NANOCODER_MCPSERVERS;
    const originalFileValue = process.env.NANOCODER_MCPSERVERS_FILE;

    try {
        const config = [
            {
                name: 'file-server',
                transport: 'http',
                url: 'http://localhost:8080'
            }
        ];

        const filePath = join(testDir, 'mcp-servers.json');
        writeFileSync(filePath, JSON.stringify(config));

        process.env.NANOCODER_MCPSERVERS_FILE = filePath;
        delete process.env.NANOCODER_MCPSERVERS; // Ensure direct var doesn't interfere

        const allConfigs = loadAllMCPConfigs();

        const fileServer = allConfigs.find(c => c.server.name === 'file-server');
        t.truthy(fileServer);
        t.is(fileServer?.source, 'env');
    } finally {
        if (originalValue !== undefined) {
            process.env.NANOCODER_MCPSERVERS = originalValue;
        } else {
            delete process.env.NANOCODER_MCPSERVERS;
        }
        if (originalFileValue !== undefined) {
            process.env.NANOCODER_MCPSERVERS_FILE = originalFileValue;
        } else {
            delete process.env.NANOCODER_MCPSERVERS_FILE;
        }
    }
});

test('loadEnvMCPConfigs - handles invalid JSON gracefully', t => {
    const originalValue = process.env.NANOCODER_MCPSERVERS;

    try {
        process.env.NANOCODER_MCPSERVERS = 'invalid json {';

        // Should not crash, should return empty array
        const allConfigs = loadAllMCPConfigs();
        const envServers = allConfigs.filter(c => c.source === 'env');
        t.is(envServers.length, 0);
    } finally {
        if (originalValue !== undefined) {
            process.env.NANOCODER_MCPSERVERS = originalValue;
        } else {
            delete process.env.NANOCODER_MCPSERVERS;
        }
    }
});

test('loadEnvMCPConfigs - returns empty array when no env vars set', t => {
    const originalValue = process.env.NANOCODER_MCPSERVERS;
    const originalFileValue = process.env.NANOCODER_MCPSERVERS_FILE;

    try {
        delete process.env.NANOCODER_MCPSERVERS;
        delete process.env.NANOCODER_MCPSERVERS_FILE;

        const allConfigs = loadAllMCPConfigs();
        const envServers = allConfigs.filter(c => c.source === 'env');
        t.is(envServers.length, 0);
    } finally {
        if (originalValue !== undefined) {
            process.env.NANOCODER_MCPSERVERS = originalValue;
        }
        if (originalFileValue !== undefined) {
            process.env.NANOCODER_MCPSERVERS_FILE = originalFileValue;
        }
    }
});

test('loadEnvProviderConfigs - loads from NANOCODER_PROVIDERS environment variable', t => {
    const originalValue = process.env.NANOCODER_PROVIDERS;

    try {
        const providers = [
            {
                name: 'env-provider',
                baseUrl: 'http://localhost:1234',
                apiKey: 'env-key',
                models: ['test-model']
            }
        ];
        process.env.NANOCODER_PROVIDERS = JSON.stringify(providers);

        const allProviders = loadAllProviderConfigs();

        const envProvider = allProviders.find(p => p.name === 'env-provider');
        t.truthy(envProvider);
        t.is(envProvider?.baseUrl, 'http://localhost:1234');
    } finally {
        if (originalValue !== undefined) {
            process.env.NANOCODER_PROVIDERS = originalValue;
        } else {
            delete process.env.NANOCODER_PROVIDERS;
        }
    }
});

test('loadEnvProviderConfigs - supports nanocoder wrapper format', t => {
    const originalValue = process.env.NANOCODER_PROVIDERS;

    try {
        const config = {
            nanocoder: {
                providers: [
                    {
                        name: 'wrapped-provider',
                        baseUrl: 'http://localhost:5678',
                        models: ['model-1']
                    }
                ]
            }
        };
        process.env.NANOCODER_PROVIDERS = JSON.stringify(config);

        const allProviders = loadAllProviderConfigs();

        const wrappedProvider = allProviders.find(p => p.name === 'wrapped-provider');
        t.truthy(wrappedProvider);
        t.is(wrappedProvider?.baseUrl, 'http://localhost:5678');
    } finally {
        if (originalValue !== undefined) {
            process.env.NANOCODER_PROVIDERS = originalValue;
        } else {
            delete process.env.NANOCODER_PROVIDERS;
        }
    }
});

test('loadEnvProviderConfigs - supports direct providers format', t => {
    const originalValue = process.env.NANOCODER_PROVIDERS;

    try {
        const config = {
            providers: [
                {
                    name: 'direct-provider',
                    baseUrl: 'http://localhost:9012',
                    models: ['model-2']
                }
            ]
        };
        process.env.NANOCODER_PROVIDERS = JSON.stringify(config);

        const allProviders = loadAllProviderConfigs();

        const directProvider = allProviders.find(p => p.name === 'direct-provider');
        t.truthy(directProvider);
        t.is(directProvider?.baseUrl, 'http://localhost:9012');
    } finally {
        if (originalValue !== undefined) {
            process.env.NANOCODER_PROVIDERS = originalValue;
        } else {
            delete process.env.NANOCODER_PROVIDERS;
        }
    }
});

test.serial('loadEnvProviderConfigs - substitutes nested extraBody values', t => {
    const originalProviders = process.env.NANOCODER_PROVIDERS;
    const originalExtraBody = process.env.NANOCODER_EXTRA_BODY;

    try {
        process.env.NANOCODER_EXTRA_BODY = 'disabled';
        process.env.NANOCODER_PROVIDERS = JSON.stringify({
            providers: [
                {
                    name: 'env-provider',
                    models: ['test-model'],
                    extraBody: {
                        top_k: 20,
                        chat_template_kwargs: {
                            enable_thinking: '$' + '{NANOCODER_EXTRA_BODY}',
                        },
                    },
                },
            ],
        });

        const provider = loadAllProviderConfigs().find(
            item => item.name === 'env-provider',
        );
        t.deepEqual(provider?.extraBody, {
            top_k: 20,
            chat_template_kwargs: {enable_thinking: 'disabled'},
        });
    } finally {
        if (originalProviders !== undefined) {
            process.env.NANOCODER_PROVIDERS = originalProviders;
        } else {
            delete process.env.NANOCODER_PROVIDERS;
        }
        if (originalExtraBody !== undefined) {
            process.env.NANOCODER_EXTRA_BODY = originalExtraBody;
        } else {
            delete process.env.NANOCODER_EXTRA_BODY;
        }
    }
});

test('hierarchical precedence - env overrides project and global', t => {
    const testDir = t.context.testDir as string;
    const originalMcpServers = process.env.NANOCODER_MCPSERVERS;
    const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
    const originalSkipGlobal = process.env.NANOCODER_SKIP_GLOBAL_CONFIG;

    try {
        // Enable global config loading for this test
        delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;

        // Set up project config (object format as used by .mcp.json)
        const projectConfig = {
            mcpServers: {
                'override-test': {
                    transport: 'stdio',
                    command: 'project-command'
                }
            }
        };
        writeFileSync(join(testDir, '.mcp.json'), JSON.stringify(projectConfig));

        // Set up global config in a separate directory
        const globalDir = join(testDir, 'global-config');
        mkdirSync(globalDir, {recursive: true});
        process.env.NANOCODER_CONFIG_DIR = globalDir;
        const globalConfig = {
            mcpServers: {
                'override-test': {
                    transport: 'stdio',
                    command: 'global-command'
                }
            }
        };
        writeFileSync(join(globalDir, '.mcp.json'), JSON.stringify(globalConfig));

        // Set up env config (should override both)
        const envConfig = [
            {
                name: 'override-test',
                transport: 'http',
                url: 'http://env-url'
            }
        ];
        process.env.NANOCODER_MCPSERVERS = JSON.stringify(envConfig);

        const allConfigs = loadAllMCPConfigs();

        // Should have only one server with the env config
        const matchingServers = allConfigs.filter(c => c.server.name === 'override-test');
        t.is(matchingServers.length, 1);
        t.is(matchingServers[0].server.transport, 'http');
        t.is(matchingServers[0].server.url, 'http://env-url');
        t.is(matchingServers[0].source, 'env');
    } finally {
        if (originalMcpServers !== undefined) {
            process.env.NANOCODER_MCPSERVERS = originalMcpServers;
        } else {
            delete process.env.NANOCODER_MCPSERVERS;
        }
        if (originalConfigDir !== undefined) {
            process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
        } else {
            delete process.env.NANOCODER_CONFIG_DIR;
        }
        if (originalSkipGlobal !== undefined) {
            process.env.NANOCODER_SKIP_GLOBAL_CONFIG = originalSkipGlobal;
        } else {
            delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;
        }
    }
});

test('hierarchical precedence - NANOCODER_PROVIDERS overrides all', t => {
    const testDir = t.context.testDir as string;
    const originalProviders = process.env.NANOCODER_PROVIDERS;
    const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
    const originalSkipGlobal = process.env.NANOCODER_SKIP_GLOBAL_CONFIG;

    try {
        // Enable global config loading for this test
        delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;

        // Set up global config in a separate directory
        const globalDir = join(testDir, 'global-config');
        mkdirSync(globalDir, {recursive: true});
        process.env.NANOCODER_CONFIG_DIR = globalDir;
        const globalConfig = {
            nanocoder: {
                providers: [
                    {
                        name: 'provider-override-test',
                        baseUrl: 'http://global-url',
                        models: ['global-model']
                    }
                ]
            }
        };
        writeFileSync(join(globalDir, 'agents.config.json'), JSON.stringify(globalConfig));

        // Set up project config in the working directory
        const projectConfig = {
            providers: [
                {
                    name: 'provider-override-test',
                    baseUrl: 'http://project-url',
                    models: ['project-model']
                }
            ]
        };
        writeFileSync(join(testDir, 'agents.config.json'), JSON.stringify(projectConfig));

        // Set up env config (should override both)
        const envConfig = [
            {
                name: 'provider-override-test',
                baseUrl: 'http://env-url',
                apiKey: 'env-key',
                models: ['env-model']
            }
        ];
        process.env.NANOCODER_PROVIDERS = JSON.stringify(envConfig);

        const allProviders = loadAllProviderConfigs();

        // Should have only one provider with the env config
        const matchingProviders = allProviders.filter(p => p.name === 'provider-override-test');
        t.is(matchingProviders.length, 1);
        t.is(matchingProviders[0].baseUrl, 'http://env-url');
        t.is(matchingProviders[0].apiKey, 'env-key');
    } finally {
        if (originalProviders !== undefined) {
            process.env.NANOCODER_PROVIDERS = originalProviders;
        } else {
            delete process.env.NANOCODER_PROVIDERS;
        }
        if (originalConfigDir !== undefined) {
            process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
        } else {
            delete process.env.NANOCODER_CONFIG_DIR;
        }
        if (originalSkipGlobal !== undefined) {
            process.env.NANOCODER_SKIP_GLOBAL_CONFIG = originalSkipGlobal;
        } else {
            delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;
        }
    }
});

test('loadEnvProviderConfigs - loads from NANOCODER_PROVIDERS_FILE', t => {
    const testDir = t.context.testDir as string;
    const originalFile = process.env.NANOCODER_PROVIDERS_FILE;
    const originalRaw = process.env.NANOCODER_PROVIDERS;
    delete process.env.NANOCODER_PROVIDERS;

    try {
        const providersFile = join(testDir, 'providers.json');
        writeFileSync(
            providersFile,
            JSON.stringify([
                {name: 'from-file', baseUrl: 'http://file', apiKey: 'k'},
            ]),
        );
        process.env.NANOCODER_PROVIDERS_FILE = providersFile;

        const allProviders = loadAllProviderConfigs();
        t.true(allProviders.some(p => p.name === 'from-file'));
    } finally {
        if (originalFile !== undefined) {
            process.env.NANOCODER_PROVIDERS_FILE = originalFile;
        } else {
            delete process.env.NANOCODER_PROVIDERS_FILE;
        }
        if (originalRaw !== undefined) {
            process.env.NANOCODER_PROVIDERS = originalRaw;
        } else {
            delete process.env.NANOCODER_PROVIDERS;
        }
    }
});

test('loadEnvProviderConfigs - handles invalid JSON from environment', t => {
    const originalRaw = process.env.NANOCODER_PROVIDERS;
    const originalFile = process.env.NANOCODER_PROVIDERS_FILE;
    delete process.env.NANOCODER_PROVIDERS_FILE;

    try {
        process.env.NANOCODER_PROVIDERS = '{not-valid-json';
        t.deepEqual(loadAllProviderConfigs(), []);
    } finally {
        if (originalRaw !== undefined) {
            process.env.NANOCODER_PROVIDERS = originalRaw;
        } else {
            delete process.env.NANOCODER_PROVIDERS;
        }
        if (originalFile !== undefined) {
            process.env.NANOCODER_PROVIDERS_FILE = originalFile;
        }
    }
});

test('loadEnvMCPConfigs - keeps pre-substitution env in raw fields', t => {
    const originalServers = process.env.NANOCODER_MCPSERVERS;
    const originalFile = process.env.NANOCODER_MCPSERVERS_FILE;
    const originalKey = process.env.MY_ENV_MCP_KEY;
    delete process.env.NANOCODER_MCPSERVERS_FILE;
    process.env.MY_ENV_MCP_KEY = 'resolved';

    try {
        process.env.NANOCODER_MCPSERVERS = JSON.stringify([
            {
                name: 'env-raw',
                transport: 'stdio',
                command: 'npx',
                env: {API_KEY: '$MY_ENV_MCP_KEY'},
            },
        ]);

        const result = loadAllMCPConfigs();
        const server = result.find(s => s.server.name === 'env-raw');
        t.truthy(server);
        t.is(server?.source, 'env');
        t.is(server?.server.env?.API_KEY, 'resolved');
        t.is(server?.server.rawEnv?.API_KEY, '$MY_ENV_MCP_KEY');
    } finally {
        if (originalServers !== undefined) {
            process.env.NANOCODER_MCPSERVERS = originalServers;
        } else {
            delete process.env.NANOCODER_MCPSERVERS;
        }
        if (originalFile !== undefined) {
            process.env.NANOCODER_MCPSERVERS_FILE = originalFile;
        }
        if (originalKey !== undefined) {
            process.env.MY_ENV_MCP_KEY = originalKey;
        } else {
            delete process.env.MY_ENV_MCP_KEY;
        }
    }
});

// ============================================================================
// Invalid provider entries (issue #2249)
// ============================================================================

test('loadAllProviderConfigs - skips a null provider entry and keeps valid ones (#2249)', t => {
	const testDir = t.context.testDir as string;
	const messages: string[] = [];
	const originalProviders = process.env.NANOCODER_PROVIDERS;
	delete process.env.NANOCODER_PROVIDERS;

	try {
		setMessageQueueSink((_type, message) => {
			messages.push(message);
		});

		const projectConfig = {
			nanocoder: {
				providers: [
					null,
					{
						name: 'valid-provider',
						baseUrl: 'http://valid.example.com',
						models: ['model-1'],
					},
				],
			},
		};
		writeFileSync(join(testDir, 'agents.config.json'), JSON.stringify(projectConfig));

		// Must not throw TypeError: Cannot read properties of null (reading 'name')
		const result = loadAllProviderConfigs();
		t.is(result.length, 1);
		t.is(result[0].name, 'valid-provider');
		t.true(
			messages.some(message =>
				/providers\[0\] in \S*agents\.config\.json is not an object/.test(message),
			),
			`expected a clear message for providers[0], got: ${JSON.stringify(messages)}`,
		);
	} finally {
		setMessageQueueSink(null);
		if (originalProviders !== undefined) {
			process.env.NANOCODER_PROVIDERS = originalProviders;
		} else {
			delete process.env.NANOCODER_PROVIDERS;
		}
	}
});

test('loadAllProviderConfigs - reports invalid entries of the active profile too', t => {
	const testDir = t.context.testDir as string;
	const messages: string[] = [];
	const originalProviders = process.env.NANOCODER_PROVIDERS;
	delete process.env.NANOCODER_PROVIDERS;
	try {
		setMessageQueueSink((_type, message) => {
			messages.push(message);
		});
		writeFileSync(
			join(testDir, 'agents.config.json'),
			JSON.stringify({
				nanocoder: {
					defaultProfile: 'p',
					profiles: {
						p: {
							providers: [
								{baseUrl: 'http://x'},
								null,
								{name: 'from-profile', models: ['m']},
							],
						},
					},
				},
			}),
		);
		t.deepEqual(
			loadAllProviderConfigs().map(provider => provider.name),
			['from-profile'],
		);
		t.true(messages.some(m => /providers\[0\].*has no "name"/.test(m)));
		t.true(messages.some(m => /providers\[1\].*is not an object/.test(m)));
	} finally {
		setMessageQueueSink(null);
		if (originalProviders === undefined) {
			delete process.env.NANOCODER_PROVIDERS;
		} else {
			process.env.NANOCODER_PROVIDERS = originalProviders;
		}
	}
});

test('loadAllProviderConfigs - skips a number entry and an entry without a name (#2249)', t => {
	const testDir = t.context.testDir as string;
	const messages: string[] = [];
	const originalProviders = process.env.NANOCODER_PROVIDERS;
	delete process.env.NANOCODER_PROVIDERS;

	try {
		setMessageQueueSink((_type, message) => {
			messages.push(message);
		});

		const projectConfig = {
			nanocoder: {
				providers: [
					42,
					{models: ['m']},
					{
						name: 'valid-provider',
						baseUrl: 'http://valid.example.com',
						models: ['model-1'],
					},
				],
			},
		};
		writeFileSync(join(testDir, 'agents.config.json'), JSON.stringify(projectConfig));

		const result = loadAllProviderConfigs();
		t.is(result.length, 1);
		t.is(result[0].name, 'valid-provider');
		t.true(
			messages.some(message => message.includes('providers[0]') && message.includes('is not an object')),
			`expected a clear message for providers[0], got: ${JSON.stringify(messages)}`,
		);
		t.true(
			messages.some(message => message.includes('providers[1]') && message.includes('has no "name"')),
			`expected a clear message for providers[1], got: ${JSON.stringify(messages)}`,
		);
	} finally {
		setMessageQueueSink(null);
		if (originalProviders !== undefined) {
			process.env.NANOCODER_PROVIDERS = originalProviders;
		} else {
			delete process.env.NANOCODER_PROVIDERS;
		}
	}
});

test('loadAllProviderConfigs - skips a provider whose models is not an array (#2249)', t => {
	const testDir = t.context.testDir as string;
	const messages: string[] = [];
	const originalProviders = process.env.NANOCODER_PROVIDERS;
	delete process.env.NANOCODER_PROVIDERS;

	try {
		setMessageQueueSink((_type, message) => {
			messages.push(message);
		});

		const projectConfig = {
			nanocoder: {
				providers: [
					{name: 'bad-models', models: 'model-1'},
					{
						name: 'valid-provider',
						baseUrl: 'http://valid.example.com',
						models: ['model-1'],
					},
				],
			},
		};
		writeFileSync(join(testDir, 'agents.config.json'), JSON.stringify(projectConfig));

		const result = loadAllProviderConfigs();
		t.is(result.length, 1);
		t.is(result[0].name, 'valid-provider');
		t.true(
			messages.some(
				message => message.includes('providers[0]') && message.includes('"models"') && message.includes('not an array'),
			),
			`expected a clear message for providers[0], got: ${JSON.stringify(messages)}`,
		);
	} finally {
		setMessageQueueSink(null);
		if (originalProviders !== undefined) {
			process.env.NANOCODER_PROVIDERS = originalProviders;
		} else {
			delete process.env.NANOCODER_PROVIDERS;
		}
	}
});

test('loadAllProviderConfigs - skips invalid entries from NANOCODER_PROVIDERS (#2249)', t => {
	const messages: string[] = [];
	const originalProviders = process.env.NANOCODER_PROVIDERS;

	try {
		setMessageQueueSink((_type, message) => {
			messages.push(message);
		});

		process.env.NANOCODER_PROVIDERS = JSON.stringify([
			null,
			{
				name: 'env-valid',
				baseUrl: 'http://env.example.com',
				models: ['model-1'],
			},
		]);

		const result = loadAllProviderConfigs();
		t.is(result.length, 1);
		t.is(result[0].name, 'env-valid');
		t.true(
			messages.some(message => message.includes('providers[0]') && message.includes('is not an object')),
			`expected a clear message for providers[0], got: ${JSON.stringify(messages)}`,
		);
	} finally {
		setMessageQueueSink(null);
		if (originalProviders !== undefined) {
			process.env.NANOCODER_PROVIDERS = originalProviders;
		} else {
			delete process.env.NANOCODER_PROVIDERS;
		}
	}
});

test('NODE_ENV=test does not hide the global providers and MCP servers (#2499)', t => {
    const testDir = t.context.testDir as string;
    const globalDir = join(testDir, 'global-config');
    const projectDir = join(testDir, 'empty-project');
    mkdirSync(globalDir, {recursive: true});
    mkdirSync(projectDir, {recursive: true});
    writeFileSync(
        join(globalDir, 'agents.config.json'),
        JSON.stringify({
            nanocoder: {
                providers: [
                    {name: 'global-one', baseUrl: 'http://global.example.com', models: ['m']},
                ],
            },
        }),
    );
    writeFileSync(
        join(globalDir, '.mcp.json'),
        JSON.stringify({mcpServers: {'global-server': {transport: 'stdio', command: 'global-cmd'}}}),
    );

    const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
    const originalSkipGlobal = process.env.NANOCODER_SKIP_GLOBAL_CONFIG;
    const originalNodeEnv = process.env.NODE_ENV;
    try {
        process.env.NANOCODER_CONFIG_DIR = globalDir;
        delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;
        process.env.NODE_ENV = 'test';

        const providers = loadAllProviderConfigs(projectDir).map(p => p.name);
        const servers = loadAllMCPConfigs(projectDir).map(s => s.server.name);

        t.true(providers.includes('global-one'));
        t.true(servers.includes('global-server'));
    } finally {
        if (originalConfigDir === undefined) delete process.env.NANOCODER_CONFIG_DIR;
        else process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
        if (originalSkipGlobal === undefined) delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;
        else process.env.NANOCODER_SKIP_GLOBAL_CONFIG = originalSkipGlobal;
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNodeEnv;
    }
});

test('a project .env cannot turn off the global config layer', t => {
    t.true(isProtectedEnvKey('NANOCODER_SKIP_GLOBAL_CONFIG'));
});

test('loadAllProviderConfigs reports an invalid entry once across repeated loads', t => {
	const testDir = t.context.testDir as string;
	const messages: string[] = [];
	const originalProviders = process.env.NANOCODER_PROVIDERS;
	delete process.env.NANOCODER_PROVIDERS;

	try {
		setMessageQueueSink((_type, message) => {
			messages.push(message);
		});
		writeFileSync(
			join(testDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {providers: [{models: ['m']}]}}),
		);

		loadAllProviderConfigs();
		loadAllProviderConfigs();
		loadAllProviderConfigs();
		t.is(
			messages.filter(message => message.includes('has no "name"')).length,
			1,
			JSON.stringify(messages),
		);
	} finally {
		setMessageQueueSink(null);
		if (originalProviders !== undefined) {
			process.env.NANOCODER_PROVIDERS = originalProviders;
		}
	}
});
