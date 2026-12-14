import * as path from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type * as vscode from 'vscode';

type ConfigEvent = { affectsConfiguration(section: string): boolean };

const mocks = vi.hoisted(() => ({
    /** Values of the `alcops` settings, keyed relative to the section. */
    config: {} as Record<string, unknown>,
    configListeners: [] as Array<(event: ConfigEvent) => void>,
    folderListeners: [] as Array<() => void>,
    workspaceFolders: undefined as Array<{ uri: { fsPath: string } }> | undefined,
    findFiles: vi.fn(),
    readFile: vi.fn(),
    watcherListeners: { create: [], change: [], delete: [] } as Record<'create' | 'change' | 'delete', Array<() => void>>,
    watcherDisposed: false,
    registerProvider: vi.fn(),
    /** `vscode.lm`; set to undefined to simulate a host without the MCP API. */
    lm: undefined as unknown,
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    openExternal: vi.fn(),
    showTimedMessage: vi.fn(),
    showLog: vi.fn(),
    getAnalyzersPath: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('vscode', () => {
    class EventEmitter<T> {
        private listeners: Array<(e: T) => void> = [];
        event = (listener: (e: T) => void) => {
            this.listeners.push(listener);
            return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
        };
        fire(e: T): void {
            this.listeners.forEach(l => l(e));
        }
        dispose(): void {
            this.listeners = [];
        }
    }
    class McpStdioServerDefinition {
        cwd?: { fsPath: string };
        constructor(
            readonly label: string,
            public command: string,
            public args: string[],
            public env: Record<string, string>,
            public version?: string,
        ) { }
    }
    return {
        EventEmitter,
        McpStdioServerDefinition,
        ProgressLocation: { Notification: 15 },
        Uri: {
            file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
            parse: (value: string) => ({ toString: () => value }),
        },
        get lm() {
            return mocks.lm;
        },
        env: { openExternal: mocks.openExternal, remoteName: undefined },
        window: {
            showWarningMessage: mocks.showWarningMessage,
            showErrorMessage: mocks.showErrorMessage,
            showInformationMessage: mocks.showInformationMessage,
            withProgress: vi.fn(),
        },
        workspace: {
            getConfiguration: () => ({
                get: (key: string, fallback?: unknown) => (key in mocks.config ? mocks.config[key] : fallback),
                inspect: (key: string) => (key in mocks.config ? { key, globalValue: mocks.config[key] } : undefined),
            }),
            onDidChangeConfiguration: (listener: (event: ConfigEvent) => void) => {
                mocks.configListeners.push(listener);
                return { dispose: () => { mocks.configListeners = mocks.configListeners.filter(l => l !== listener); } };
            },
            onDidChangeWorkspaceFolders: (listener: () => void) => {
                mocks.folderListeners.push(listener);
                return { dispose: () => { mocks.folderListeners = mocks.folderListeners.filter(l => l !== listener); } };
            },
            get workspaceFolders() {
                return mocks.workspaceFolders;
            },
            findFiles: mocks.findFiles,
            fs: { readFile: mocks.readFile },
            createFileSystemWatcher: () => {
                const on = (kind: 'create' | 'change' | 'delete') => (listener: () => void) => {
                    mocks.watcherListeners[kind].push(listener);
                    return { dispose: () => { mocks.watcherListeners[kind] = mocks.watcherListeners[kind].filter(l => l !== listener); } };
                };
                return {
                    onDidCreate: on('create'),
                    onDidChange: on('change'),
                    onDidDelete: on('delete'),
                    dispose: () => { mocks.watcherDisposed = true; },
                };
            },
        },
    };
});

vi.mock('../src/downloader.js', () => ({
    queryLatestVersion: vi.fn(),
}));

vi.mock('../src/al-extension-handler.js', () => ({
    getAnalyzersPath: mocks.getAnalyzersPath,
}));

vi.mock('../src/utils.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/utils.js')>()),
    showTimedMessage: mocks.showTimedMessage,
}));

vi.mock('../src/logger.js', () => ({
    log: mocks.log,
    showLog: mocks.showLog,
}));

import { McpServerManager, DOTNET_DOWNLOAD_URL, type McpServerManagerDeps } from '../src/mcp/mcp-server-manager.js';
import { VersionManager } from '../src/version-manager.js';
import type { InstalledMcpTool } from '../src/mcp/mcp-tool-installer.js';
import type { SdkStatus } from '../src/mcp/dotnet-cli.js';

const STORAGE = path.join('storage', 'arthurvdv.alcops');
const TOOL_PATH = path.join(STORAGE, 'mcp-tools');
const EXE = path.join(TOOL_PATH, 'alcops-mcp.exe');
const AL_BIN = path.join('ext', 'al', 'bin');
const AL_APP_JSON = JSON.stringify({ id: 'a1', name: 'App', publisher: 'Contoso', version: '1.0.0.0', runtime: '16.0' });
const EXPO_APP_JSON = JSON.stringify({ expo: { name: 'app', slug: 'app', version: '1.0.0' } });
const token = { isCancellationRequested: false, onCancellationRequested: vi.fn() } as unknown as vscode.CancellationToken;

interface ProvidedDefinition {
    label: string;
    command: string;
    args: string[];
    version?: string;
    cwd?: { fsPath: string };
}

interface ProviderShape {
    onDidChangeMcpServerDefinitions: vscode.Event<void>;
    provideMcpServerDefinitions(token: vscode.CancellationToken): Promise<ProvidedDefinition[]>;
}

function createGlobalState(): vscode.Memento {
    const store = new Map<string, unknown>();
    return {
        keys: () => [...store.keys()],
        get: <T>(key: string, defaultValue?: T) => (store.has(key) ? store.get(key) as T : defaultValue),
        update: (key: string, value: unknown) => {
            if (value === undefined) {
                store.delete(key);
            } else {
                store.set(key, value);
            }
            return Promise.resolve();
        },
    } as vscode.Memento;
}

/** Fire a configuration change; `affectsConfiguration` matches the changed key and its parent sections. */
function fireConfigChange(...changedKeys: string[]): void {
    const event = { affectsConfiguration: (s: string) => changedKeys.some(key => key === s || key.startsWith(`${s}.`)) };
    mocks.configListeners.forEach(l => l(event));
}

describe('McpServerManager', () => {
    let installed: InstalledMcpTool | null;
    let existingFiles: Set<string>;
    let deps: {
        detectSdk: ReturnType<typeof vi.fn<McpServerManagerDeps['detectSdk']>>;
        installTool: ReturnType<typeof vi.fn<McpServerManagerDeps['installTool']>>;
        readInstalledTool: ReturnType<typeof vi.fn<McpServerManagerDeps['readInstalledTool']>>;
        queryLatestVersion: ReturnType<typeof vi.fn<McpServerManagerDeps['queryLatestVersion']>>;
        fileExists: ReturnType<typeof vi.fn<McpServerManagerDeps['fileExists']>>;
        listDir: ReturnType<typeof vi.fn<McpServerManagerDeps['listDir']>>;
        sleep: ReturnType<typeof vi.fn<McpServerManagerDeps['sleep']>>;
    };
    let versionManager: VersionManager;
    let context: vscode.ExtensionContext;
    let manager: McpServerManager;
    let changes: number;

    function provider(): ProviderShape {
        return mocks.registerProvider.mock.calls[0][1] as ProviderShape;
    }

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.config = {};
        mocks.configListeners = [];
        mocks.folderListeners = [];
        mocks.workspaceFolders = [{ uri: { fsPath: '/src/app' } }];
        mocks.findFiles.mockResolvedValue([{ fsPath: '/src/app/app.json' }]);
        mocks.readFile.mockResolvedValue(Buffer.from(AL_APP_JSON));
        mocks.watcherListeners = { create: [], change: [], delete: [] };
        mocks.watcherDisposed = false;
        mocks.registerProvider.mockReturnValue({ dispose: vi.fn() });
        mocks.lm = { registerMcpServerDefinitionProvider: mocks.registerProvider };
        mocks.showWarningMessage.mockResolvedValue(undefined);
        mocks.showErrorMessage.mockResolvedValue(undefined);
        mocks.showInformationMessage.mockResolvedValue(undefined);
        mocks.openExternal.mockResolvedValue(true);
        mocks.getAnalyzersPath.mockReturnValue(AL_BIN);

        installed = { version: '0.2.0', executable: EXE };
        existingFiles = new Set([
            path.join(AL_BIN, 'Microsoft.Dynamics.Nav.CodeAnalysis.dll'),
            path.join(AL_BIN, 'almcp.dll'),
        ]);
        deps = {
            detectSdk: vi.fn<McpServerManagerDeps['detectSdk']>().mockResolvedValue({ kind: 'ok', version: '10.0.100' }),
            installTool: vi.fn<McpServerManagerDeps['installTool']>().mockImplementation(({ version }) => {
                installed = { version, executable: EXE };
                return Promise.resolve(installed);
            }),
            readInstalledTool: vi.fn<McpServerManagerDeps['readInstalledTool']>().mockImplementation(() => installed),
            queryLatestVersion: vi.fn<McpServerManagerDeps['queryLatestVersion']>().mockResolvedValue('0.2.0'),
            fileExists: vi.fn<McpServerManagerDeps['fileExists']>().mockImplementation(p => existingFiles.has(p)),
            listDir: vi.fn<McpServerManagerDeps['listDir']>().mockImplementation(dir => (dir === AL_BIN ? ['ALCops.Common.dll', 'almcp.dll'] : [])),
            sleep: vi.fn<McpServerManagerDeps['sleep']>().mockResolvedValue(undefined),
        };

        context = {
            subscriptions: [],
            globalState: createGlobalState(),
            globalStorageUri: { fsPath: STORAGE },
        } as unknown as vscode.ExtensionContext;
        versionManager = new VersionManager(context);
        changes = 0;
        manager = new McpServerManager(context, versionManager, deps);
        manager.onDidChange(() => changes++);
    });

    describe('provider', () => {
        it('is registered in the constructor', () => {
            expect(mocks.registerProvider).toHaveBeenCalledTimes(1);
            expect(mocks.registerProvider.mock.calls[0][0]).toBe('alcops.mcp');
            expect(context.subscriptions).toHaveLength(1);

            let fired = 0;
            provider().onDidChangeMcpServerDefinitions(() => fired++);
            manager.refresh();
            expect(fired).toBe(1);
        });

        it('provides the installed server with the AL extension DevTools', async () => {
            const definitions = await provider().provideMcpServerDefinitions(token);

            expect(definitions).toHaveLength(1);
            expect(definitions[0]).toMatchObject({
                label: 'ALCops',
                command: EXE,
                args: ['--projects', '/src/app', '--devtools-path', AL_BIN, '--alcops-analyzers', 'off'],
                version: '0.2.0',
                cwd: { fsPath: '/src/app' },
            });
            expect(mocks.findFiles).toHaveBeenCalledWith('**/app.json', '**/node_modules/**', 5, token);
        });

        it('passes all workspace folders and the settings', async () => {
            mocks.workspaceFolders = [{ uri: { fsPath: '/src/a' } }, { uri: { fsPath: '/src/b' } }];
            mocks.config['mcp.proxyAlmcp'] = false;
            mocks.config['mcp.additionalArgs'] = ['--verbose'];
            mocks.config['updates.channel'] = 'beta';
            existingFiles.clear();

            const [definition] = await provider().provideMcpServerDefinitions(token);

            expect(definition.args).toEqual(['--projects', '/src/a;/src/b', '--alcops-analyzers', 'prerelease', '--no-proxy', '--verbose']);
            expect(definition.cwd).toEqual({ fsPath: '/src/a', scheme: 'file' });
        });

        it('lets the server provision the analyzers until they are installed in the AL extension', async () => {
            deps.listDir.mockReturnValue(['almcp.dll']);

            const [definition] = await provider().provideMcpServerDefinitions(token);

            expect(definition.args).toEqual(['--projects', '/src/app', '--devtools-path', AL_BIN, '--alcops-analyzers', 'latest']);
        });

        it('includes the installed analyzers version in the definition version', async () => {
            vi.spyOn(versionManager, 'getInstalledALCopsVersionFromManifest').mockReturnValue('1.4.0');

            const [definition] = await provider().provideMcpServerDefinitions(token);

            expect(definition.version).toBe('0.2.0+analyzers.1.4.0');
        });

        it('logs the definition only when it changes', async () => {
            const specLines = () => mocks.log.info.mock.calls.filter(call => String(call[0]).startsWith('ALCops MCP server: '));

            await provider().provideMcpServerDefinitions(token);
            await provider().provideMcpServerDefinitions(token);
            expect(specLines()).toHaveLength(1);
            expect(String(specLines()[0][0])).toContain(`DevTools: AL Language extension (${AL_BIN})`);

            mocks.config['mcp.proxyAlmcp'] = false;
            await provider().provideMcpServerDefinitions(token);
            expect(specLines()).toHaveLength(2);
        });

        it('provides nothing when disabled', async () => {
            mocks.config['mcp.enabled'] = false;

            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
        });

        it('provides nothing without workspace folders', async () => {
            mocks.workspaceFolders = undefined;

            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
            expect(mocks.findFiles).not.toHaveBeenCalled();
        });

        it('provides nothing without an app.json', async () => {
            mocks.findFiles.mockResolvedValue([]);

            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
        });

        it('provides nothing when the server is not installed', async () => {
            installed = null;

            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
        });

        it('never throws', async () => {
            mocks.findFiles.mockRejectedValue(new Error('boom'));

            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
            expect(mocks.log.error).toHaveBeenCalled();
        });

        it('serverPath: provides the custom server without installing anything', async () => {
            installed = null;
            mocks.config['mcp.serverPath'] = '/dev/alcops-mcp';
            existingFiles.add('/dev/alcops-mcp');

            await manager.performStartupChecks();
            const [definition] = await provider().provideMcpServerDefinitions(token);

            expect(definition.command).toBe('/dev/alcops-mcp');
            expect(definition.version).toBeUndefined();
            expect(deps.detectSdk).not.toHaveBeenCalled();
            expect(deps.installTool).not.toHaveBeenCalled();
            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('serverPath: a missing file is logged once and provides nothing', async () => {
            mocks.config['mcp.serverPath'] = '/dev/missing';

            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);

            expect(mocks.log.warn.mock.calls.filter(call => String(call[0]).includes('/dev/missing'))).toHaveLength(1);
        });

        it('uses alcops.mcp.devToolsPath when set', async () => {
            mocks.config['mcp.devToolsPath'] = '/opt/devtools';

            const [definition] = await provider().provideMcpServerDefinitions(token);

            expect(definition.args).toEqual(['--projects', '/src/app', '--devtools-path', '/opt/devtools']);
        });
    });

    describe('unavailable MCP API', () => {
        it('a host without vscode.lm: logs a warning and does nothing', async () => {
            mocks.lm = undefined;
            const unavailable = new McpServerManager(context, versionManager, deps);

            await unavailable.performStartupChecks();
            await unavailable.checkForUpdates({ periodic: false, manual: false });
            await unavailable.installLatest();

            expect(mocks.log.warn).toHaveBeenCalledWith(expect.stringContaining('no MCP server API'));
            expect(deps.detectSdk).not.toHaveBeenCalled();
            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
            expect(unavailable.getVersionState()).toMatchObject({ serverSource: 'unavailable', serverVersion: null });
        });

        it('a failing registration: logs a warning instead of throwing', async () => {
            mocks.registerProvider.mockImplementationOnce(() => { throw new Error('proposed API'); });
            const unavailable = new McpServerManager(context, versionManager, deps);

            await unavailable.performStartupChecks();

            expect(mocks.log.warn).toHaveBeenCalledWith(expect.stringContaining('proposed API'));
            expect(deps.detectSdk).not.toHaveBeenCalled();
            expect(unavailable.getVersionState().serverSource).toBe('unavailable');
        });
    });

    describe('startup checks', () => {
        it('does nothing in a workspace without an app.json', async () => {
            installed = null;
            mocks.findFiles.mockResolvedValue([]);
            deps.detectSdk.mockResolvedValue({ kind: 'missing', reason: 'not-found', detail: 'x' });

            await manager.performStartupChecks();

            expect(mocks.findFiles).toHaveBeenCalledWith('**/app.json', '**/node_modules/**', 5, undefined);
            expect(deps.detectSdk).not.toHaveBeenCalled();
            expect(deps.installTool).not.toHaveBeenCalled();
            expect(mocks.showWarningMessage).not.toHaveBeenCalled();
        });

        it('does nothing without workspace folders', async () => {
            mocks.workspaceFolders = undefined;

            await manager.performStartupChecks();

            expect(deps.detectSdk).not.toHaveBeenCalled();
        });

        it('runs the skipped checks when a folder with an app.json is added', async () => {
            installed = null;
            mocks.findFiles.mockResolvedValue([]);
            await manager.performStartupChecks();

            mocks.findFiles.mockResolvedValue([{ fsPath: '/src/app/app.json' }]);
            mocks.folderListeners.forEach(l => l());

            await vi.waitFor(() => expect(deps.installTool).toHaveBeenCalled());
        });

        it('a folder change does not run the checks again when they already ran', async () => {
            await manager.performStartupChecks();
            mocks.folderListeners.forEach(l => l());

            expect(deps.detectSdk).toHaveBeenCalledTimes(1);
        });

        it('installs the latest version without a prompt when missing, even in manual mode', async () => {
            installed = null;
            mocks.config['updates.mode'] = 'manual';
            deps.queryLatestVersion.mockResolvedValue('0.3.0');

            await manager.performStartupChecks();

            expect(deps.queryLatestVersion).toHaveBeenCalledWith('stable', 'ALCops.Mcp');
            expect(deps.installTool).toHaveBeenCalledWith({ version: '0.3.0', toolPath: TOOL_PATH });
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            // A background install only logs
            expect(mocks.showTimedMessage).not.toHaveBeenCalled();
            expect(deps.sleep).toHaveBeenCalledTimes(1);
            expect(deps.sleep.mock.calls[0][0]).toBeLessThanOrEqual(3000);
            expect(changes).toBeGreaterThan(0);
        });

        it('does not install when another window installed it during the delay', async () => {
            installed = null;
            deps.sleep.mockImplementationOnce(() => {
                installed = { version: '0.2.0', executable: EXE };
                return Promise.resolve();
            });

            await manager.performStartupChecks();

            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('ignores an app.json that is not an AL manifest', async () => {
            mocks.readFile.mockResolvedValue(Buffer.from(EXPO_APP_JSON));

            await manager.performStartupChecks();

            expect(deps.detectSdk).not.toHaveBeenCalled();
            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
        });

        it('finds the AL manifest among several app.json files', async () => {
            mocks.findFiles.mockResolvedValue([{ fsPath: '/src/mobile/app.json' }, { fsPath: '/src/broken/app.json' }, { fsPath: '/src/al/app.json' }]);
            mocks.readFile
                .mockResolvedValueOnce(Buffer.from(EXPO_APP_JSON))
                .mockRejectedValueOnce(new Error('EACCES'))
                .mockResolvedValueOnce(Buffer.from(AL_APP_JSON));

            await manager.performStartupChecks();

            expect(deps.detectSdk).toHaveBeenCalledTimes(1);
        });

        it('runs the skipped checks when an app.json is created', async () => {
            installed = null;
            mocks.findFiles.mockResolvedValue([]);
            await manager.performStartupChecks();
            expect(deps.detectSdk).not.toHaveBeenCalled();

            mocks.findFiles.mockResolvedValue([{ fsPath: '/src/app/app.json' }]);
            mocks.watcherListeners.create.forEach(l => (l as (uri: { fsPath: string }) => void)({ fsPath: '/src/app/app.json' }));

            await vi.waitFor(() => expect(deps.installTool).toHaveBeenCalled());
            expect(changes).toBeGreaterThan(0);
        });

        it('an app.json change or delete refreshes the definition once per burst, ignoring node_modules', () => {
            vi.useFakeTimers();
            try {
                const fire = (kind: 'change' | 'delete', fsPath: string) =>
                    mocks.watcherListeners[kind].forEach(l => (l as (uri: { fsPath: string }) => void)({ fsPath }));
                fire('change', '/src/app/app.json');
                fire('delete', '/src/app/app.json');
                expect(changes).toBe(0);
                vi.advanceTimersByTime(500);
                expect(changes).toBe(1);

                fire('change', '/src/web/node_modules/pkg/app.json');
                vi.advanceTimersByTime(500);
                expect(changes).toBe(1);

                fire('change', '/src/app/app.json');
                manager.dispose();
                vi.advanceTimersByTime(500);
                expect(changes).toBe(1);
            } finally {
                vi.useRealTimers();
            }
            expect(deps.detectSdk).not.toHaveBeenCalled();
        });

        it('does not install when the tool is present', async () => {
            await manager.performStartupChecks();

            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
            expect(deps.installTool).not.toHaveBeenCalled();
            expect(changes).toBe(1);
        });

        it('does nothing when disabled', async () => {
            mocks.config['mcp.enabled'] = false;

            await manager.performStartupChecks();

            expect(deps.detectSdk).not.toHaveBeenCalled();
        });

        it('concurrent calls share one run', async () => {
            await Promise.all([manager.performStartupChecks(), manager.performStartupChecks()]);

            expect(deps.detectSdk).toHaveBeenCalledTimes(1);
        });

        it('never rejects', async () => {
            deps.detectSdk.mockRejectedValue(new Error('boom'));

            await expect(manager.performStartupChecks()).resolves.toBeUndefined();
            expect(mocks.log.error).toHaveBeenCalled();
        });
    });

    describe('missing .NET SDK', () => {
        const missing: SdkStatus = { kind: 'missing', reason: 'not-found', detail: '`dotnet` was not found on the PATH' };

        beforeEach(() => {
            deps.detectSdk.mockResolvedValue(missing);
        });

        it('warns once per session and provides nothing', async () => {
            await manager.performStartupChecks();
            await manager.performStartupChecks();

            expect(mocks.showWarningMessage).toHaveBeenCalledTimes(1);
            expect(mocks.showWarningMessage).toHaveBeenCalledWith(
                expect.stringContaining('ALCops MCP server needs the .NET 10 SDK (`dotnet` was not found on the PATH)'),
                'Open download page', 'Retry');
            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('"Open download page" opens the .NET 10 download page', async () => {
            mocks.showWarningMessage.mockResolvedValueOnce('Open download page');

            await manager.performStartupChecks();

            await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalled());
            expect(String(mocks.openExternal.mock.calls[0][0])).toBe(DOTNET_DOWNLOAD_URL);
        });

        it('"Retry" detects again and installs when the SDK is there now', async () => {
            installed = null;
            mocks.showWarningMessage.mockResolvedValueOnce('Retry');
            deps.detectSdk.mockResolvedValueOnce(missing).mockResolvedValueOnce({ kind: 'ok', version: '10.0.100' });

            await manager.performStartupChecks();

            await vi.waitFor(() => expect(deps.installTool).toHaveBeenCalledWith({ version: '0.2.0', toolPath: TOOL_PATH }));
            expect(deps.detectSdk).toHaveBeenCalledTimes(2);
        });

        it('the install command warns again', async () => {
            await manager.performStartupChecks();
            await manager.installLatest();

            expect(mocks.showWarningMessage).toHaveBeenCalledTimes(2);
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('an automatic check before the startup detection detects first and skips when missing', async () => {
            await manager.checkForUpdates({ periodic: true, manual: false });

            expect(deps.detectSdk).toHaveBeenCalledTimes(1);
            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('a "failed" detection gets its own warning', async () => {
            deps.detectSdk.mockResolvedValue({ kind: 'missing', reason: 'failed', detail: '`dotnet --list-sdks` failed: boom' });

            await manager.performStartupChecks();

            expect(mocks.showWarningMessage).toHaveBeenCalledWith(
                expect.stringContaining('ALCops MCP server could not check for the .NET 10 SDK (`dotnet --list-sdks` failed: boom)'),
                'Open download page', 'Retry');
        });

        it('skips the automatic update check', async () => {
            await manager.performStartupChecks();
            await manager.checkForUpdates({ periodic: true, manual: false });

            expect(deps.detectSdk).toHaveBeenCalledTimes(1);
            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('a manual check detects again and warns when still missing', async () => {
            await manager.performStartupChecks();
            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(deps.detectSdk).toHaveBeenCalledTimes(2);
            expect(mocks.showWarningMessage).toHaveBeenCalledTimes(2);
            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('a manual check continues when the SDK is there now and refreshes the definition', async () => {
            await manager.performStartupChecks();
            deps.detectSdk.mockResolvedValue({ kind: 'ok', version: '10.0.100' });
            deps.queryLatestVersion.mockResolvedValue('0.3.0');
            expect(await provider().provideMcpServerDefinitions(token)).toEqual([]);
            const before = changes;

            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(changes).toBeGreaterThan(before);
            expect(await provider().provideMcpServerDefinitions(token)).toHaveLength(1);

            expect(mocks.showInformationMessage).toHaveBeenCalledWith(
                'ALCops MCP server update available: 0.2.0 → 0.3.0', 'Install Now', 'Skip This Version');
        });
    });

    describe('install', () => {
        it('a failed background install shows one error per session', async () => {
            installed = null;
            deps.installTool.mockRejectedValue(new Error('dotnet tool install did not install ALCops.Mcp v0.2.0, exit code 1:\nerror NU1101'));

            expect(await manager.install('0.2.0', { reason: 'first installation', interactive: false })).toBeNull();
            expect(await manager.install('0.2.0', { reason: 'first installation', interactive: false })).toBeNull();

            expect(mocks.showErrorMessage).toHaveBeenCalledTimes(1);
            expect(mocks.showErrorMessage).toHaveBeenCalledWith(
                'Failed to install the ALCops MCP server v0.2.0: dotnet tool install did not install ALCops.Mcp v0.2.0, exit code 1:',
                'Retry', 'Show Log');
            expect(mocks.log.error).toHaveBeenCalled();
        });

        it('an interactive install reports every failure', async () => {
            deps.installTool.mockRejectedValue(new Error('boom'));

            await manager.install('0.3.0', { reason: 'a', interactive: false });
            await manager.install('0.3.0', { reason: 'b', interactive: true });

            expect(mocks.showErrorMessage).toHaveBeenCalledTimes(2);
        });

        it('"Show Log" reveals the output channel', async () => {
            deps.installTool.mockRejectedValue(new Error('boom'));
            mocks.showErrorMessage.mockResolvedValueOnce('Show Log');

            await manager.install('0.3.0', { reason: 'a', interactive: false });

            await vi.waitFor(() => expect(mocks.showLog).toHaveBeenCalled());
        });

        it('"Retry" installs again', async () => {
            deps.installTool.mockRejectedValueOnce(new Error('boom'));
            mocks.showErrorMessage.mockResolvedValueOnce('Retry');

            await manager.install('0.3.0', { reason: 'a', interactive: false });

            await vi.waitFor(() => expect(deps.installTool).toHaveBeenCalledTimes(2));
            await vi.waitFor(() => expect(installed?.version).toBe('0.3.0'));
        });

        it('is busy while installing and refuses a second install', async () => {
            let finish: (tool: InstalledMcpTool) => void = () => { /* replaced below */ };
            deps.installTool.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));

            const first = manager.install('0.3.0', { reason: 'a', interactive: false });
            expect(manager.isBusy()).toBe(true);
            expect(await manager.install('0.3.0', { reason: 'b', interactive: true })).toBe('busy');
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops: an MCP server installation is already in progress.');

            finish({ version: '0.3.0', executable: EXE });
            expect(await first).toEqual({ version: '0.3.0', executable: EXE });
            expect(manager.isBusy()).toBe(false);
            expect(deps.installTool).toHaveBeenCalledTimes(1);
        });

        it('clears the skipped version once it is installed', async () => {
            await versionManager.setSkippedMcpVersion('0.3.0');

            await manager.install('0.3.0', { reason: 'a', interactive: true });

            expect(versionManager.getSkippedMcpVersion()).toBeUndefined();
        });

        it('the install command installs the latest version', async () => {
            deps.queryLatestVersion.mockResolvedValue('0.3.0');

            await manager.installLatest();

            expect(deps.installTool).toHaveBeenCalledWith({ version: '0.3.0', toolPath: TOOL_PATH });
        });

        it('the install command does nothing for a custom server or when disabled', async () => {
            mocks.config['mcp.serverPath'] = '/dev/alcops-mcp';
            await manager.installLatest();
            mocks.config = { 'mcp.enabled': false };
            await manager.installLatest();

            expect(deps.detectSdk).not.toHaveBeenCalled();
            expect(deps.installTool).not.toHaveBeenCalled();
        });
    });

    describe('update check', () => {
        beforeEach(() => {
            deps.queryLatestVersion.mockResolvedValue('0.3.0');
        });

        it('notify: prompts with the MCP server product name', async () => {
            await manager.checkForUpdates({ periodic: false, manual: false });

            expect(mocks.showInformationMessage).toHaveBeenCalledWith(
                'ALCops MCP server update available: 0.2.0 → 0.3.0', 'Install Now', 'Skip This Version');
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('notify: "Install Now" installs', async () => {
            mocks.showInformationMessage.mockResolvedValueOnce('Install Now');

            await manager.checkForUpdates({ periodic: false, manual: false });

            expect(deps.installTool).toHaveBeenCalledWith({ version: '0.3.0', toolPath: TOOL_PATH });
        });

        it('notify: "Skip This Version" stores the skip under its own key', async () => {
            mocks.showInformationMessage.mockResolvedValueOnce('Skip This Version');

            await manager.checkForUpdates({ periodic: false, manual: false });

            expect(versionManager.getSkippedMcpVersion()).toBe('0.3.0');
            expect(versionManager.getSkippedVersion()).toBeUndefined();
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('is busy while the prompt is open', async () => {
            let answer: (choice: string | undefined) => void = () => { /* replaced below */ };
            mocks.showInformationMessage.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));

            const check = manager.checkForUpdates({ periodic: true, manual: false });
            await vi.waitFor(() => expect(mocks.showInformationMessage).toHaveBeenCalled());
            expect(manager.isBusy()).toBe(true);

            answer(undefined);
            await check;
            expect(manager.isBusy()).toBe(false);
        });

        it('ignores the answer when the version got installed meanwhile', async () => {
            mocks.showInformationMessage.mockImplementationOnce(() => {
                installed = { version: '0.3.0', executable: EXE };
                return Promise.resolve('Skip This Version');
            });

            await manager.checkForUpdates({ periodic: false, manual: false });

            expect(versionManager.getSkippedMcpVersion()).toBeUndefined();
        });

        it('does not offer a skipped version automatically', async () => {
            await versionManager.setSkippedMcpVersion('0.3.0');

            await manager.checkForUpdates({ periodic: true, manual: false });

            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });

        it('manual: offers the skipped version anyway', async () => {
            await versionManager.setSkippedMcpVersion('0.3.0');

            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
        });

        it('manual: prompts even in auto mode', async () => {
            mocks.config['updates.mode'] = 'auto';

            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('manual: reports an up-to-date server', async () => {
            deps.queryLatestVersion.mockResolvedValue('0.2.0');

            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops MCP server is up to date (v0.2.0)');
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });

        it('automatic: does nothing in a window without an AL project', async () => {
            mocks.findFiles.mockResolvedValue([]);
            mocks.config['updates.mode'] = 'auto';

            await manager.checkForUpdates({ periodic: true, manual: false });

            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('manual: still checks in a window without an AL project', async () => {
            mocks.findFiles.mockResolvedValue([]);

            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
        });

        it('interactive installs show both toasts', async () => {
            await manager.install('0.3.0', { reason: 'a', interactive: true });

            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops: Installing MCP server v0.3.0...');
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops MCP server v0.3.0 installed.');
        });

        it('automatic: says nothing when up to date', async () => {
            deps.queryLatestVersion.mockResolvedValue('0.2.0');

            await manager.checkForUpdates({ periodic: true, manual: false });

            expect(mocks.showTimedMessage).not.toHaveBeenCalled();
        });

        it('auto: installs without a prompt', async () => {
            mocks.config['updates.mode'] = 'auto';

            await manager.checkForUpdates({ periodic: true, manual: false });

            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(deps.installTool).toHaveBeenCalledWith({ version: '0.3.0', toolPath: TOOL_PATH });
        });

        it('manual mode: an automatic call does nothing', async () => {
            mocks.config['updates.mode'] = 'manual';

            await manager.checkForUpdates({ periodic: false, manual: false });

            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(deps.installTool).not.toHaveBeenCalled();
        });

        it('offers a downgrade after a channel switch', async () => {
            installed = { version: '0.3.0-alpha.5', executable: EXE };
            deps.queryLatestVersion.mockResolvedValue('0.2.0');

            await manager.checkForUpdates({ periodic: false, manual: false });

            expect(deps.queryLatestVersion).toHaveBeenCalledWith('stable', 'ALCops.Mcp');
            expect(mocks.showInformationMessage).toHaveBeenCalledWith(
                'ALCops MCP server update available: 0.3.0-alpha.5 → 0.2.0', 'Install Now', 'Skip This Version');
        });

        it('automatic: skips silently when not installed, disabled or a custom server is used', async () => {
            installed = null;
            await manager.checkForUpdates({ periodic: true, manual: false });
            installed = { version: '0.2.0', executable: EXE };
            mocks.config['mcp.enabled'] = false;
            await manager.checkForUpdates({ periodic: true, manual: false });
            mocks.config = { 'mcp.serverPath': '/dev/alcops-mcp' };
            await manager.checkForUpdates({ periodic: true, manual: false });

            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.showTimedMessage).not.toHaveBeenCalled();
        });

        it('manual: reports why it did nothing', async () => {
            mocks.config['mcp.enabled'] = false;
            await manager.checkForUpdates({ periodic: false, manual: true });
            mocks.config = { 'mcp.serverPath': '/dev/alcops-mcp' };
            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(deps.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops MCP server is disabled (alcops.mcp.enabled).');
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops MCP server: alcops.mcp.serverPath is set, so its updates are not managed by ALCops.');
        });

        it('manual: reports a busy manager', async () => {
            let finish: (tool: InstalledMcpTool) => void = () => { /* replaced below */ };
            deps.installTool.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
            const running = manager.install('0.3.0', { reason: 'a', interactive: false });

            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops MCP server: an installation or update prompt is already in progress.');
            finish({ version: '0.3.0', executable: EXE });
            await running;
        });

        it('manual: installs the server when it is not installed', async () => {
            installed = null;

            await manager.checkForUpdates({ periodic: false, manual: true });

            expect(deps.detectSdk).toHaveBeenCalledTimes(1);
            expect(deps.installTool).toHaveBeenCalledWith({ version: '0.3.0', toolPath: TOOL_PATH });
        });

        it('auto: a failing automatic update is reported once per session', async () => {
            mocks.config['updates.mode'] = 'auto';
            deps.installTool.mockRejectedValue(new Error('Access to the path is denied.'));

            await manager.checkForUpdates({ periodic: true, manual: false });
            await manager.checkForUpdates({ periodic: true, manual: false });

            expect(deps.installTool).toHaveBeenCalledTimes(2);
            expect(mocks.showErrorMessage).toHaveBeenCalledTimes(1);
        });
    });

    describe('change events', () => {
        it('fires on an alcops.mcp or channel setting change, not on others', () => {
            fireConfigChange('alcops.mcp.proxyAlmcp');
            fireConfigChange('alcops.updates.channel');
            fireConfigChange('alcops.updates.mode');
            fireConfigChange('al.codeAnalyzers');

            expect(changes).toBe(2);
            expect(deps.detectSdk).not.toHaveBeenCalled();
        });

        it('fires on a workspace folder change', () => {
            mocks.folderListeners.forEach(l => l());

            expect(changes).toBe(1);
        });

        it('runs the startup checks when the server is turned on', async () => {
            installed = null;
            fireConfigChange('alcops.mcp.enabled');

            await vi.waitFor(() => expect(deps.installTool).toHaveBeenCalled());
        });

        it('runs the startup checks when serverPath is cleared', async () => {
            installed = null;
            fireConfigChange('alcops.mcp.serverPath');

            await vi.waitFor(() => expect(deps.installTool).toHaveBeenCalled());
        });

        it('does not run the startup checks when the server is turned off', () => {
            mocks.config['mcp.enabled'] = false;
            fireConfigChange('alcops.mcp.enabled');

            expect(deps.detectSdk).not.toHaveBeenCalled();
        });

        it('dispose removes the listeners and the file watcher', () => {
            manager.dispose();

            expect(mocks.configListeners).toHaveLength(0);
            expect(mocks.folderListeners).toHaveLength(0);
            expect(mocks.watcherDisposed).toBe(true);
            expect(mocks.watcherListeners.create).toHaveLength(0);
        });
    });

    describe('getVersionState', () => {
        it('managed install', async () => {
            await manager.performStartupChecks();

            expect(manager.getVersionState()).toEqual({
                enabled: true,
                serverVersion: '0.2.0',
                serverSource: 'managed',
                serverPath: EXE,
                devToolsSource: `AL Language extension (${AL_BIN})`,
                sdkVersion: '10.0.100',
            });
        });

        it('not installed', () => {
            installed = null;

            expect(manager.getVersionState()).toMatchObject({ serverVersion: null, serverSource: 'managed', serverPath: null, sdkVersion: null });
        });

        it('custom server', () => {
            mocks.config['mcp.serverPath'] = '/dev/alcops-mcp';
            existingFiles.clear();

            expect(manager.getVersionState()).toMatchObject({
                serverVersion: null,
                serverSource: 'custom',
                serverPath: '/dev/alcops-mcp',
                devToolsSource: 'detected by the MCP server',
            });
        });

        it('disabled', () => {
            mocks.config['mcp.enabled'] = false;

            expect(manager.getVersionState()).toEqual({
                enabled: false,
                serverVersion: null,
                serverSource: 'disabled',
                serverPath: null,
                devToolsSource: null,
                sdkVersion: null,
            });
        });
    });
});
