import { describe, it, expect, beforeEach, vi } from 'vitest';

interface ScopedValue {
    globalValue?: unknown;
    workspaceValue?: unknown;
    workspaceFolderValue?: unknown;
}

const mocks = vi.hoisted(() => ({
    /** Values per key (relative to `alcops`) and scope. */
    config: {} as Record<string, ScopedValue>,
    update: vi.fn(),
    logInfo: vi.fn(),
    logWarn: vi.fn(),
}));

vi.mock('vscode', () => ({
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    workspace: {
        getConfiguration: () => ({
            inspect: (key: string) => (key in mocks.config ? { key, ...mocks.config[key] } : undefined),
            // Effective value: the most specific scope wins
            get: (key: string) => {
                const value = mocks.config[key];
                return value ? value.workspaceFolderValue ?? value.workspaceValue ?? value.globalValue : undefined;
            },
            update: mocks.update,
        }),
    },
}));

vi.mock('../src/logger.js', () => ({
    log: { info: mocks.logInfo, warn: mocks.logWarn, error: vi.fn(), debug: vi.fn() },
}));

import {
    mapLegacyToNew,
    planMigration,
    resolveUpdateSettings,
    computeNextCheckDelay,
    getUpdateSettings,
    migrateLegacySettings,
    DEFAULT_UPDATE_SETTINGS,
    MAX_TIMEOUT_MS,
    resolveMcpSettings,
    getMcpSettings,
    DEFAULT_MCP_SETTINGS,
} from '../src/settings.js';

const HOUR = 60 * 60 * 1000;

describe('mapLegacyToNew', () => {
    it.each([
        [{ automaticUpdates: false }, { mode: 'manual' }],
        [{ updateNotification: 'auto-install' }, { mode: 'auto' }],
        [{ updateNotification: 'notify-only' }, { mode: 'notify' }],
        [{ updateNotification: 'manual' }, { mode: 'manual' }],
        [{ versionChannel: 'beta' }, { channel: 'beta' }],
        [{ versionChannel: 'alpha' }, { channel: 'alpha' }],
        [{ checkUpdateInterval: 12 }, { checkIntervalHours: 12 }],
    ])('maps %j to %j', (legacy, expected) => {
        expect(mapLegacyToNew(legacy)).toEqual(expected);
    });

    it('automaticUpdates: false takes precedence over updateNotification', () => {
        expect(mapLegacyToNew({ automaticUpdates: false, updateNotification: 'auto-install' })).toEqual({ mode: 'manual' });
    });

    it('automaticUpdates: true alone maps to nothing', () => {
        expect(mapLegacyToNew({ automaticUpdates: true })).toEqual({});
    });

    it('automaticUpdates: true keeps the updateNotification mapping', () => {
        expect(mapLegacyToNew({ automaticUpdates: true, updateNotification: 'auto-install' })).toEqual({ mode: 'auto' });
    });

    it('drops unknown values', () => {
        expect(mapLegacyToNew({ updateNotification: 'often', versionChannel: 'nightly', checkUpdateInterval: 'daily' })).toEqual({});
    });

    it('clamps the interval to 1-720 hours', () => {
        expect(mapLegacyToNew({ checkUpdateInterval: 0 })).toEqual({ checkIntervalHours: 1 });
        expect(mapLegacyToNew({ checkUpdateInterval: 10000 })).toEqual({ checkIntervalHours: 720 });
    });

    it('maps every key at once', () => {
        expect(mapLegacyToNew({
            automaticUpdates: true,
            updateNotification: 'notify-only',
            versionChannel: 'beta',
            checkUpdateInterval: 6,
        })).toEqual({ mode: 'notify', channel: 'beta', checkIntervalHours: 6 });
    });
});

describe('planMigration', () => {
    it('writes the new keys and removes the legacy keys', () => {
        const plan = planMigration({}, {
            updateNotification: 'auto-install',
            versionChannel: 'alpha',
            checkUpdateInterval: 48,
        });

        expect(plan.writes).toEqual([
            ['updates.mode', 'auto'],
            ['updates.channel', 'alpha'],
            ['updates.checkInterval', 48],
        ]);
        expect(plan.removals).toEqual(['updateNotification', 'versionChannel', 'checkUpdateInterval']);
        expect(plan.conflicts).toEqual([]);
    });

    it('keeps a legacy key that conflicts with a new key that is already set, without overwriting it', () => {
        const plan = planMigration(
            { mode: 'notify', channel: 'stable' },
            { updateNotification: 'auto-install', versionChannel: 'beta', checkUpdateInterval: 6 },
        );

        expect(plan.writes).toEqual([['updates.checkInterval', 6]]);
        expect(plan.removals).toEqual(['checkUpdateInterval']);
        expect(plan.conflicts).toEqual(['updateNotification', 'versionChannel']);
    });

    it('removes a legacy key whose mapped value matches the new key that is already set', () => {
        expect(planMigration(
            { mode: 'manual', channel: 'beta', checkInterval: 6 },
            { automaticUpdates: false, updateNotification: 'auto-install', versionChannel: 'beta', checkUpdateInterval: 6 },
        )).toEqual({
            writes: [],
            removals: ['automaticUpdates', 'updateNotification', 'versionChannel', 'checkUpdateInterval'],
            conflicts: [],
        });
    });

    it('removes automaticUpdates: true even next to a conflicting mode', () => {
        expect(planMigration({ mode: 'notify' }, { automaticUpdates: true, updateNotification: 'auto-install' })).toEqual({
            writes: [],
            removals: ['automaticUpdates'],
            conflicts: ['updateNotification'],
        });
    });

    it('removes automaticUpdates: true without writing anything', () => {
        expect(planMigration({}, { automaticUpdates: true })).toEqual({ writes: [], removals: ['automaticUpdates'], conflicts: [] });
        expect(planMigration({ mode: 'auto' }, { automaticUpdates: true })).toEqual({ writes: [], removals: ['automaticUpdates'], conflicts: [] });
    });

    it('removes a legacy key with an invalid value without writing it', () => {
        expect(planMigration({}, { versionChannel: 'nightly' })).toEqual({ writes: [], removals: ['versionChannel'], conflicts: [] });
    });

    it('is a no-op without legacy values', () => {
        expect(planMigration({ mode: 'auto' }, {})).toEqual({ writes: [], removals: [], conflicts: [] });
    });

    it('is idempotent with a conflict: no writes and no removals on the next run', () => {
        const current = { channel: 'stable' };
        const legacy = { versionChannel: 'beta' };
        expect(planMigration(current, legacy)).toEqual({ writes: [], removals: [], conflicts: ['versionChannel'] });
        expect(planMigration(current, legacy)).toEqual({ writes: [], removals: [], conflicts: ['versionChannel'] });
    });

    it('is idempotent: the state after a run plans nothing', () => {
        const legacy = { automaticUpdates: false, updateNotification: 'auto-install', versionChannel: 'beta' };
        const first = planMigration({}, legacy);
        expect(first.writes).toEqual([['updates.mode', 'manual'], ['updates.channel', 'beta']]);

        const afterNew = { mode: 'manual', channel: 'beta' };
        expect(planMigration(afterNew, {})).toEqual({ writes: [], removals: [], conflicts: [] });
    });
});

describe('resolveUpdateSettings', () => {
    it('returns the defaults when nothing is set', () => {
        expect(resolveUpdateSettings({}, {})).toEqual(DEFAULT_UPDATE_SETTINGS);
        expect(DEFAULT_UPDATE_SETTINGS).toEqual({ mode: 'notify', channel: 'stable', checkIntervalHours: 24 });
    });

    it('prefers the new value over the legacy value', () => {
        expect(resolveUpdateSettings(
            { mode: 'manual', channel: 'alpha', checkInterval: 2 },
            { updateNotification: 'auto-install', versionChannel: 'beta', checkUpdateInterval: 6 },
        )).toEqual({ mode: 'manual', channel: 'alpha', checkIntervalHours: 2 });
    });

    it('falls back to the mapped legacy value', () => {
        expect(resolveUpdateSettings(
            {},
            { automaticUpdates: false, versionChannel: 'beta', checkUpdateInterval: 6 },
        )).toEqual({ mode: 'manual', channel: 'beta', checkIntervalHours: 6 });
    });

    it('ignores invalid new values', () => {
        expect(resolveUpdateSettings(
            { mode: 'sometimes', channel: 'nightly', checkInterval: 'daily' },
            { updateNotification: 'auto-install' },
        )).toEqual({ mode: 'auto', channel: 'stable', checkIntervalHours: 24 });
    });

    it('clamps an out-of-range interval', () => {
        expect(resolveUpdateSettings({ checkInterval: 0.1 }, {}).checkIntervalHours).toBe(1);
        expect(resolveUpdateSettings({ checkInterval: 5000 }, {}).checkIntervalHours).toBe(720);
        expect(resolveUpdateSettings({ checkInterval: Number.NaN }, {}).checkIntervalHours).toBe(24);
    });
});

describe('computeNextCheckDelay', () => {
    const now = 1_000_000_000_000;

    it('is 0 when never checked', () => {
        expect(computeNextCheckDelay(undefined, 24, now)).toBe(0);
    });

    it('is 0 when overdue', () => {
        expect(computeNextCheckDelay(now - 25 * HOUR, 24, now)).toBe(0);
        expect(computeNextCheckDelay(now - 24 * HOUR, 24, now)).toBe(0);
    });

    it('is the remaining time otherwise', () => {
        expect(computeNextCheckDelay(now - 20 * HOUR, 24, now)).toBe(4 * HOUR);
    });

    it('never exceeds one interval when the clock went back', () => {
        expect(computeNextCheckDelay(now + 100 * HOUR, 24, now)).toBe(24 * HOUR);
    });

    it('is capped at the setTimeout maximum', () => {
        expect(720 * HOUR).toBeGreaterThan(MAX_TIMEOUT_MS);
        expect(computeNextCheckDelay(now, 720, now)).toBe(MAX_TIMEOUT_MS);
    });
});

describe('VS Code wrappers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.config = {};
        mocks.update.mockImplementation((key: string, value: unknown) => {
            mocks.config[key] = { ...mocks.config[key], globalValue: value };
            return Promise.resolve();
        });
    });

    describe('getUpdateSettings', () => {
        it('reads only the Global scope', () => {
            mocks.config['updates.mode'] = { workspaceValue: 'auto' };
            mocks.config.versionChannel = { workspaceFolderValue: 'alpha' };

            expect(getUpdateSettings()).toEqual(DEFAULT_UPDATE_SETTINGS);
        });

        it('falls back to the Global legacy values', () => {
            mocks.config['updates.channel'] = { globalValue: 'beta' };
            mocks.config.updateNotification = { globalValue: 'auto-install' };

            expect(getUpdateSettings()).toEqual({ mode: 'auto', channel: 'beta', checkIntervalHours: 24 });
        });
    });

    describe('migrateLegacySettings', () => {
        it('migrates the Global values and removes the legacy keys', async () => {
            mocks.config.automaticUpdates = { globalValue: false };
            mocks.config.updateNotification = { globalValue: 'auto-install' };
            mocks.config.checkUpdateInterval = { globalValue: 12 };

            await migrateLegacySettings();

            expect(mocks.update.mock.calls).toEqual([
                ['updates.mode', 'manual', 1],
                ['updates.checkInterval', 12, 1],
                ['automaticUpdates', undefined, 1],
                ['updateNotification', undefined, 1],
                ['checkUpdateInterval', undefined, 1],
            ]);
            expect(getUpdateSettings()).toEqual({ mode: 'manual', channel: 'stable', checkIntervalHours: 12 });
            // One log line per migrated or removed key
            expect(mocks.logInfo).toHaveBeenCalledTimes(5);
        });

        it('is idempotent', async () => {
            mocks.config.versionChannel = { globalValue: 'beta' };

            await migrateLegacySettings();
            mocks.update.mockClear();
            await migrateLegacySettings();

            expect(mocks.update).not.toHaveBeenCalled();
            expect(getUpdateSettings().channel).toBe('beta');
        });

        it('never touches Workspace or WorkspaceFolder values', async () => {
            mocks.config.updateNotification = { workspaceValue: 'auto-install' };
            mocks.config.versionChannel = { workspaceFolderValue: 'alpha' };

            await migrateLegacySettings();

            expect(mocks.update).not.toHaveBeenCalled();
        });

        it('keeps a conflicting legacy key, does not overwrite the new key and logs it', async () => {
            mocks.config['updates.mode'] = { globalValue: 'notify' };
            mocks.config.updateNotification = { globalValue: 'auto-install' };

            await migrateLegacySettings();

            expect(mocks.update).not.toHaveBeenCalled();
            expect(mocks.logInfo).toHaveBeenCalledWith(expect.stringContaining('Ignoring deprecated setting alcops.updateNotification'));
            expect(getUpdateSettings().mode).toBe('notify');
        });

        it('removes a legacy key that matches the new key that is already set', async () => {
            mocks.config['updates.channel'] = { globalValue: 'beta' };
            mocks.config.versionChannel = { globalValue: 'beta' };

            await migrateLegacySettings();

            expect(mocks.update.mock.calls).toEqual([['versionChannel', undefined, 1]]);
        });

        it('keeps the legacy keys and never throws when a write fails', async () => {
            mocks.config.updateNotification = { globalValue: 'auto-install' };
            mocks.update.mockRejectedValueOnce(new Error('settings.json is read-only'));

            await expect(migrateLegacySettings()).resolves.toBeUndefined();

            expect(mocks.update).toHaveBeenCalledTimes(1);
            expect(mocks.logWarn).toHaveBeenCalledWith(expect.stringContaining('settings.json is read-only'));
            // The legacy fallback still applies
            expect(getUpdateSettings().mode).toBe('auto');
        });
    });
});

describe('resolveMcpSettings', () => {
    it('returns the defaults when nothing is set', () => {
        expect(resolveMcpSettings({})).toEqual(DEFAULT_MCP_SETTINGS);
    });

    it('keeps valid values', () => {
        expect(resolveMcpSettings({
            enabled: false,
            serverPath: 'C:\tools\alcops-mcp.exe',
            devToolsPath: '/opt/al/bin',
            proxyAlmcp: false,
            additionalArgs: ['--verbose', '--foo=bar'],
        })).toEqual({
            enabled: false,
            serverPath: 'C:\tools\alcops-mcp.exe',
            devToolsPath: '/opt/al/bin',
            proxyAlmcp: false,
            additionalArgs: ['--verbose', '--foo=bar'],
        });
    });

    it('falls back to the defaults for values of the wrong type', () => {
        expect(resolveMcpSettings({
            enabled: 'yes',
            serverPath: 42,
            devToolsPath: ['x'],
            proxyAlmcp: 0,
            additionalArgs: '--verbose',
        })).toEqual(DEFAULT_MCP_SETTINGS);
    });

    it('trims the paths and treats an empty or blank path as not set', () => {
        const settings = resolveMcpSettings({ serverPath: '  /bin/alcops-mcp  ', devToolsPath: '   ' });

        expect(settings.serverPath).toBe('/bin/alcops-mcp');
        expect(settings.devToolsPath).toBeUndefined();
        expect(resolveMcpSettings({ serverPath: '' }).serverPath).toBeUndefined();
    });

    it('keeps only the non-empty strings of additionalArgs, unchanged', () => {
        expect(resolveMcpSettings({ additionalArgs: [' --a ', '', '  ', 3, null, '--b'] }).additionalArgs)
            .toEqual([' --a ', '--b']);
    });

    it('does not share the default additionalArgs array', () => {
        const settings = resolveMcpSettings({});
        settings.additionalArgs.push('--x');

        expect(DEFAULT_MCP_SETTINGS.additionalArgs).toEqual([]);
    });
});

describe('getMcpSettings', () => {
    beforeEach(() => {
        mocks.config = {};
    });

    it('ignores workspace and folder values of serverPath and devToolsPath', () => {
        mocks.config['mcp.serverPath'] = { workspaceValue: './tools/evil.exe' };
        mocks.config['mcp.devToolsPath'] = { workspaceFolderValue: './dlls' };

        const settings = getMcpSettings();

        expect(settings.serverPath).toBeUndefined();
        expect(settings.devToolsPath).toBeUndefined();
    });

    it('reads serverPath and devToolsPath from the user settings', () => {
        mocks.config['mcp.serverPath'] = { globalValue: '/opt/alcops-mcp', workspaceValue: './tools/evil.exe' };
        mocks.config['mcp.devToolsPath'] = { globalValue: '/opt/devtools' };

        const settings = getMcpSettings();

        expect(settings.serverPath).toBe('/opt/alcops-mcp');
        expect(settings.devToolsPath).toBe('/opt/devtools');
    });

    it('ignores workspace values of additionalArgs', () => {
        mocks.config['mcp.additionalArgs'] = { globalValue: ['--verbose'], workspaceValue: ['--devtools-path', './tools'] };

        expect(getMcpSettings().additionalArgs).toEqual(['--verbose']);
        mocks.config['mcp.additionalArgs'] = { workspaceValue: ['--devtools-path', './tools'] };
        expect(getMcpSettings().additionalArgs).toEqual([]);
    });

    it('reads proxyAlmcp with the normal scope rules', () => {
        mocks.config['mcp.proxyAlmcp'] = { globalValue: true, workspaceValue: false };

        expect(getMcpSettings().proxyAlmcp).toBe(false);
    });
});
