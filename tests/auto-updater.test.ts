import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type * as vscode from 'vscode';

const mocks = vi.hoisted(() => ({
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    /** Global (user) values of the `alcops` settings, keyed relative to the section. */
    config: {} as Record<string, unknown>,
    configListeners: [] as Array<(event: { affectsConfiguration(section: string): boolean }) => void>,
    queryLatestVersion: vi.fn(),
    downloadALCopsAnalyzers: vi.fn(),
    readManifest: vi.fn(),
    getLegacyPendingUpdate: vi.fn(),
    clearLegacyPendingUpdate: vi.fn(),
    verifyAnalyzerInstallation: vi.fn(),
    cleanupAsideFolders: vi.fn(),
    executeCommand: vi.fn(),
    getALExtension: vi.fn(),
    getAnalyzersPath: vi.fn(),
    showTimedMessage: vi.fn(),
}));

vi.mock('vscode', () => {
    class EventEmitter<T> {
        private listeners: Array<(e: T) => void> = [];
        event = (listener: (e: T) => void) => {
            this.listeners.push(listener);
            return { dispose: () => { /* no-op */ } };
        };
        fire(e: T): void {
            this.listeners.forEach(l => l(e));
        }
        dispose(): void {
            this.listeners = [];
        }
    }
    return {
        EventEmitter,
        ProgressLocation: { Notification: 15 },
        commands: { executeCommand: mocks.executeCommand },
        window: {
            showInformationMessage: mocks.showInformationMessage,
            showErrorMessage: mocks.showErrorMessage,
            withProgress: vi.fn(),
        },
        workspace: {
            getConfiguration: () => ({
                get: (key: string, fallback: unknown) => (key in mocks.config ? mocks.config[key] : fallback),
                inspect: (key: string) => (key in mocks.config ? { key, globalValue: mocks.config[key] } : undefined),
            }),
            onDidChangeConfiguration: (listener: (event: { affectsConfiguration(section: string): boolean }) => void) => {
                mocks.configListeners.push(listener);
                return { dispose: () => { mocks.configListeners = mocks.configListeners.filter(l => l !== listener); } };
            },
        },
    };
});

vi.mock('../src/downloader.js', () => ({
    queryLatestVersion: mocks.queryLatestVersion,
    downloadALCopsAnalyzers: mocks.downloadALCopsAnalyzers,
}));

vi.mock('../src/manifest-manager.js', () => ({
    readManifest: mocks.readManifest,
    getLegacyPendingUpdate: mocks.getLegacyPendingUpdate,
    clearLegacyPendingUpdate: mocks.clearLegacyPendingUpdate,
    verifyAnalyzerInstallation: mocks.verifyAnalyzerInstallation,
}));

vi.mock('../src/file-staging.js', () => ({
    cleanupAsideFolders: mocks.cleanupAsideFolders,
}));

vi.mock('../src/al-extension-handler.js', () => ({
    getALExtension: mocks.getALExtension,
    getAnalyzersPath: mocks.getAnalyzersPath,
}));

vi.mock('../src/utils.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/utils.js')>()),
    showTimedMessage: mocks.showTimedMessage,
}));

vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { AutoUpdater } from '../src/auto-updater.js';
import { VersionManager } from '../src/version-manager.js';

const AL_VERSION = '18.0.1';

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

/** Simulate an installed manifest (or none when version is null). */
function setInstalled(version: string | null, alExtensionVersion = AL_VERSION): void {
    mocks.readManifest.mockReturnValue(version ? { alcopsVersion: version, alExtensionVersion } : null);
}

function installedTimedMessages(): string[] {
    return mocks.showTimedMessage.mock.calls
        .map(call => call[0] as string)
        .filter(message => message.includes('installed successfully'));
}

describe('AutoUpdater', () => {
    let versionManager: VersionManager;
    let updater: AutoUpdater;
    let installedEvents: string[];

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.config = {};
        mocks.configListeners = [];
        mocks.getALExtension.mockReturnValue({ extensionPath: '/al', packageJSON: { version: AL_VERSION } });
        mocks.getAnalyzersPath.mockReturnValue('/al/bin');
        mocks.getLegacyPendingUpdate.mockReturnValue(null);
        mocks.verifyAnalyzerInstallation.mockReturnValue({ isValid: true, missingFiles: [] });
        mocks.downloadALCopsAnalyzers.mockImplementation((version: string) => Promise.resolve({ kind: 'installed', version, reloadRequired: false }));
        mocks.executeCommand.mockResolvedValue(undefined);
        mocks.showInformationMessage.mockResolvedValue(undefined);
        setInstalled('1.0.0');

        const context = { globalState: createGlobalState() } as unknown as vscode.ExtensionContext;
        versionManager = new VersionManager(context);
        updater = new AutoUpdater(versionManager);
        installedEvents = [];
        updater.onDidInstallAnalyzers(v => installedEvents.push(v));
    });

    describe('install outcome', () => {
        it('installed: fires the event and shows the success toast', async () => {
            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: true });

            expect(outcome).toEqual({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            expect(installedEvents).toEqual(['2.0.0']);
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops: Installing v2.0.0...');
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops v2.0.0 installed successfully.');
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });

        it('reload required: fires the event and shows the reload prompt instead of the toast', async () => {
            mocks.downloadALCopsAnalyzers.mockResolvedValue({ kind: 'installed', version: '2.0.0', reloadRequired: true });

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(outcome).toEqual({ kind: 'installed', version: '2.0.0', reloadRequired: true });
            expect(installedEvents).toEqual(['2.0.0']);
            expect(installedTimedMessages()).toEqual([]);
            expect(mocks.showInformationMessage).toHaveBeenCalledWith(
                'ALCops v2.0.0 installed. Reload the window to activate it. Other open windows with an AL project need a reload too.',
                'Reload Window');
            expect(mocks.executeCommand).not.toHaveBeenCalled();
        });

        it('reload required: "Reload Window" reloads the window', async () => {
            mocks.downloadALCopsAnalyzers.mockResolvedValue({ kind: 'installed', version: '2.0.0', reloadRequired: true });
            mocks.showInformationMessage.mockResolvedValueOnce('Reload Window');

            await updater.install('2.0.0', { reason: 'test', interactive: true });

            await vi.waitFor(() => expect(mocks.executeCommand).toHaveBeenCalledWith('workbench.action.reloadWindow'));
        });

        it('reload required: install returns and is not busy while the reload prompt is open', async () => {
            mocks.downloadALCopsAnalyzers.mockResolvedValue({ kind: 'installed', version: '2.0.0', reloadRequired: true });
            mocks.showInformationMessage.mockReturnValueOnce(new Promise(() => { /* never answered */ }));

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(outcome?.kind).toBe('installed');
            expect(updater.isBusy()).toBe(false);
        });

        it('reload required: a failing reload prompt is logged, not thrown', async () => {
            mocks.downloadALCopsAnalyzers.mockResolvedValue({ kind: 'installed', version: '2.0.0', reloadRequired: true });
            mocks.showInformationMessage.mockResolvedValueOnce('Reload Window');
            mocks.executeCommand.mockRejectedValueOnce(new Error('no window'));

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(outcome?.kind).toBe('installed');
            await vi.waitFor(() => expect(mocks.executeCommand).toHaveBeenCalled());
            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
        });

        it('concurrent: a second install while one is running does not download again', async () => {
            let finish: (outcome: unknown) => void = () => { /* replaced below */ };
            mocks.downloadALCopsAnalyzers.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));

            const first = updater.install('2.0.0', { reason: 'startup', interactive: false });
            const second = await updater.install('2.0.0', { reason: 'command', interactive: true });

            expect(second).toEqual({ kind: 'busy', version: '2.0.0' });
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops: an installation is already in progress.');
            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledTimes(1);

            finish({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            expect(await first).toEqual({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            expect(installedEvents).toEqual(['2.0.0']);

            // The guard is released once the first install finishes
            await updater.install('2.0.0', { reason: 'again', interactive: false });
            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledTimes(2);
        });

        it('installed: a failure to clear the skip does not fail the install', async () => {
            await versionManager.setSkippedVersion('2.0.0');
            vi.spyOn(versionManager, 'clearSkippedVersion').mockRejectedValue(new Error('globalState'));

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(outcome).toEqual({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            expect(installedEvents).toEqual(['2.0.0']);
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops v2.0.0 installed successfully.');
            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
        });

        it('error: no event, shows an error message and does not reject', async () => {
            mocks.downloadALCopsAnalyzers.mockRejectedValue(new Error('boom'));

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: true });

            expect(outcome).toBeNull();
            expect(installedEvents).toEqual([]);
            expect(installedTimedMessages()).toEqual([]);
            expect(mocks.showErrorMessage).toHaveBeenCalledWith('Failed to install ALCops v2.0.0: boom');
        });
    });

    describe('skip version', () => {
        beforeEach(() => {
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');
        });

        it('stores the version when "Skip This Version" is clicked', async () => {
            mocks.showInformationMessage.mockResolvedValueOnce('Skip This Version');

            await updater.performStartupChecks();

            expect(mocks.showInformationMessage).toHaveBeenCalledWith(
                'ALCops update available: 1.0.0 → 2.0.0', 'Install Now', 'Skip This Version');
            expect(versionManager.getSkippedVersion()).toBe('2.0.0');
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
        });

        it('does not prompt for a skipped version in notify-only mode', async () => {
            await versionManager.setSkippedVersion('2.0.0');

            await updater.performStartupChecks();

            expect(mocks.queryLatestVersion).toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });

        it('does not auto-install a skipped version', async () => {
            mocks.config['updates.mode'] = 'auto';
            await versionManager.setSkippedVersion('2.0.0');

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
        });

        it('prompts again for a newer version than the skipped one', async () => {
            await versionManager.setSkippedVersion('1.5.0');

            await updater.performStartupChecks();

            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
        });

        it('clears the skip when the skipped version gets installed', async () => {
            await versionManager.setSkippedVersion('2.0.0');

            await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(versionManager.getSkippedVersion()).toBeUndefined();
        });

        it('keeps the skip when another version gets installed', async () => {
            await versionManager.setSkippedVersion('2.0.0');

            await updater.install('1.5.0', { reason: 'test', interactive: false });

            expect(versionManager.getSkippedVersion()).toBe('2.0.0');
        });

        it('ignores the prompt choice when the version got installed meanwhile', async () => {
            for (const choice of ['Install Now', 'Skip This Version']) {
                setInstalled('1.0.0');
                mocks.showInformationMessage.mockImplementationOnce(() => {
                    setInstalled('2.0.0');
                    return Promise.resolve(choice);
                });

                await updater.checkUpdatesManually();
            }

            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(2);
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(versionManager.getSkippedVersion()).toBeUndefined();
        });

        it('manual check still prompts for the skipped version', async () => {
            await versionManager.setSkippedVersion('2.0.0');
            mocks.showInformationMessage.mockResolvedValueOnce('Install Now');

            await updater.checkUpdatesManually();

            expect(mocks.showInformationMessage).toHaveBeenCalledWith(
                'ALCops update available: 1.0.0 → 2.0.0', 'Install Now', 'Skip This Version');
            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledWith('2.0.0');
            expect(installedEvents).toEqual(['2.0.0']);
        });
    });

    describe('manual check', () => {
        it('records the check time when already up to date', async () => {
            mocks.queryLatestVersion.mockResolvedValue('1.0.0');
            expect(versionManager.getLastCheckTime()).toBeUndefined();

            await updater.checkUpdatesManually();

            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops is up to date (v1.0.0)');
            expect(versionManager.getLastCheckTime()).toBeTypeOf('number');
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });

        it('records the check time before prompting', async () => {
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');
            let checkTimeWhenPrompted: number | undefined;
            mocks.showInformationMessage.mockImplementationOnce(() => {
                checkTimeWhenPrompted = versionManager.getLastCheckTime();
                return Promise.resolve(undefined);
            });

            await updater.checkUpdatesManually();

            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
            expect(checkTimeWhenPrompted).toBeTypeOf('number');
        });
    });

    describe('startup order', () => {
        it('cleans up the replaced files first', async () => {
            mocks.getLegacyPendingUpdate.mockImplementation(() => {
                expect(mocks.cleanupAsideFolders).toHaveBeenCalledWith('/al/bin');
                return null;
            });

            await updater.performStartupChecks();

            expect(mocks.cleanupAsideFolders).toHaveBeenCalledTimes(1);
            expect(mocks.getLegacyPendingUpdate).toHaveBeenCalled();
        });

        it('only runs the legacy pending install when it succeeds, then clears it', async () => {
            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0'); // reinstall would also be needed

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledTimes(1);
            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledWith('1.5.0');
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.clearLegacyPendingUpdate).toHaveBeenCalledWith('/al/bin');
        });

        it('clears the legacy pending install and runs the reinstall when it fails', async () => {
            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0');
            mocks.downloadALCopsAnalyzers.mockRejectedValueOnce(new Error('network'));

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['1.5.0'], ['1.0.0']]);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.clearLegacyPendingUpdate).toHaveBeenCalledWith('/al/bin');
            const clearOrder = mocks.clearLegacyPendingUpdate.mock.invocationCallOrder[0];
            expect(clearOrder).toBeLessThan(mocks.downloadALCopsAnalyzers.mock.invocationCallOrder[1]);
        });

        it('only clears the legacy pending install when that version is already installed', async () => {
            mocks.getLegacyPendingUpdate.mockReturnValue('1.0.0');
            mocks.queryLatestVersion.mockResolvedValue('1.0.0');

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.clearLegacyPendingUpdate).toHaveBeenCalledWith('/al/bin');
            // The chain continues with the update check
            expect(mocks.queryLatestVersion).toHaveBeenCalledTimes(1);
        });

        it('runs the reinstall when there is no pending install', async () => {
            setInstalled('1.0.0', '17.0.0');

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['1.0.0']]);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('reinstalls the installed version when files from the manifest are missing', async () => {
            mocks.verifyAnalyzerInstallation.mockReturnValue({ isValid: false, missingFiles: ['ALCops.Common.dll'] });
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');

            await updater.performStartupChecks();

            expect(mocks.verifyAnalyzerInstallation).toHaveBeenCalledWith('/al/bin');
            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['1.0.0']]);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('installs the latest version, not "unknown", for a legacy placeholder manifest', async () => {
            mocks.readManifest.mockReturnValue({ alcopsVersion: 'unknown', alExtensionVersion: 'unknown', files: [] });
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0']]);
            expect(versionManager.isNewVersionAvailable('2.0.0')).toBe(true);
        });

        it('resolves the latest version for a reinstall without a known version', async () => {
            setInstalled(null);
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0']]);
        });

        it('runs the update check last when nothing else is needed', async () => {
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.queryLatestVersion).toHaveBeenCalledTimes(1);
            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
        });

        it('stops the chain without a toast when a non-interactive install is refused as busy', async () => {
            let finish: (outcome: unknown) => void = () => { /* replaced below */ };
            mocks.downloadALCopsAnalyzers.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
            const running = updater.install('2.0.0', { reason: 'install command', interactive: false });

            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0'); // reinstall would also be needed
            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledTimes(1);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.showTimedMessage).not.toHaveBeenCalled();
            expect(mocks.clearLegacyPendingUpdate).toHaveBeenCalledWith('/al/bin');

            finish({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            await running;
        });

        it('does nothing without the AL extension', async () => {
            mocks.getALExtension.mockReturnValue(undefined);
            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');

            await updater.performStartupChecks();

            expect(mocks.cleanupAsideFolders).not.toHaveBeenCalled();
            expect(mocks.getLegacyPendingUpdate).not.toHaveBeenCalled();
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });
    });

    describe('update mode', () => {
        beforeEach(() => {
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');
        });

        it('auto: installs the latest version without prompting', async () => {
            mocks.config['updates.mode'] = 'auto';

            await updater.performStartupChecks();

            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0']]);
        });

        it('records the check time before querying, also when the query fails', async () => {
            let checkTimeWhenQueried: number | undefined;
            mocks.queryLatestVersion.mockImplementationOnce(() => {
                checkTimeWhenQueried = versionManager.getLastCheckTime();
                return Promise.resolve(null);
            });

            await updater.performStartupChecks();

            expect(checkTimeWhenQueried).toBeTypeOf('number');
            expect(versionManager.shouldCheckForUpdates()).toBe(false);
        });

        it('manual: does not check for updates', async () => {
            mocks.config['updates.mode'] = 'manual';

            await updater.performStartupChecks();

            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });

        it('falls back to the legacy user settings when the new key is not set', async () => {
            mocks.config.updateNotification = 'auto-install';

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0']]);
        });

        it('legacy automaticUpdates: false disables the check', async () => {
            mocks.config.automaticUpdates = false;
            mocks.config.updateNotification = 'auto-install';

            await updater.performStartupChecks();

            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('the new key wins over the legacy one', async () => {
            mocks.config['updates.mode'] = 'notify';
            mocks.config.updateNotification = 'auto-install';

            await updater.performStartupChecks();

            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
        });

        it('queries the configured channel', async () => {
            mocks.config['updates.channel'] = 'beta';

            await updater.performStartupChecks();

            expect(mocks.queryLatestVersion).toHaveBeenCalledWith('beta');
        });
    });

    describe('periodic checks', () => {
        const HOUR = 60 * 60 * 1000;

        // Just past the due time (the scheduler adds a 1 s margin; the jitter is 0 here)
        const DUE = 24 * HOUR + 1000;

        beforeEach(() => {
            vi.useFakeTimers();
            vi.spyOn(Math, 'random').mockReturnValue(0);
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');
        });

        afterEach(() => {
            updater.dispose();
            vi.restoreAllMocks();
            vi.useRealTimers();
        });

        it('is busy while an update prompt is open', async () => {
            let answer: (choice: string | undefined) => void = () => { /* replaced below */ };
            mocks.showInformationMessage.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));

            const check = updater.checkUpdatesManually();
            await vi.waitFor(() => expect(mocks.showInformationMessage).toHaveBeenCalled());
            expect(updater.isBusy()).toBe(true);

            answer(undefined);
            await check;
            expect(updater.isBusy()).toBe(false);
        });

        it('runs the update check when the interval has passed', async () => {
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(24 * HOUR);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1000);
            expect(mocks.queryLatestVersion).toHaveBeenCalledTimes(1);
            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
        });

        it('auto mode installs through the same path as every other install', async () => {
            mocks.config['updates.mode'] = 'auto';
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(DUE);

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0']]);
            expect(installedEvents).toEqual(['2.0.0']);
        });

        it('does not run the legacy pending install, reinstalls or the cleanup', async () => {
            await versionManager.setLastCheckTime();
            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0');
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(DUE);

            // Neither the pending 1.5.0 nor the reinstall runs; only the update check (a prompt for 2.0.0)
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.queryLatestVersion).toHaveBeenCalledTimes(1);
            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
            expect(mocks.cleanupAsideFolders).not.toHaveBeenCalled();
            expect(mocks.clearLegacyPendingUpdate).not.toHaveBeenCalled();
        });

        it('does not open a second prompt while one is still open', async () => {
            await versionManager.setLastCheckTime();
            mocks.showInformationMessage.mockReturnValue(new Promise(() => { /* never answered */ }));
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(DUE);
            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);

            // A manual prompt is open as well; the scheduler keeps waiting
            void updater.checkUpdatesManually();
            await vi.advanceTimersByTimeAsync(72 * HOUR);
            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(2);
        });

        it('reschedules when the update settings change and stops in manual mode', async () => {
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();
            expect(mocks.configListeners).toHaveLength(1);

            mocks.config['updates.mode'] = 'manual';
            mocks.configListeners.forEach(l => l({ affectsConfiguration: (section: string) => section === 'alcops.updates' }));
            await vi.advanceTimersByTimeAsync(48 * HOUR);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('dispose stops the timer and the settings listener', async () => {
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            updater.dispose();
            await vi.advanceTimersByTimeAsync(48 * HOUR);

            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.configListeners).toHaveLength(0);
        });
    });

    describe('commands without the AL extension', () => {
        beforeEach(() => {
            mocks.getALExtension.mockReturnValue(undefined);
        });

        const message = 'The ALCops analyzers need the AL Language extension (ms-dynamics-smb.al). Install it to use them.';

        it('install command shows the info message and does not download', async () => {
            await updater.installLatestVersion();

            expect(mocks.showInformationMessage).toHaveBeenCalledWith(message);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
        });

        it('check updates command shows the info message and does not download', async () => {
            await updater.checkUpdatesManually();

            expect(mocks.showInformationMessage).toHaveBeenCalledWith(message);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
        });
    });
});

describe('AutoUpdater companions', () => {
    let versionManager: VersionManager;
    let updater: AutoUpdater;
    let companion: { isBusy: ReturnType<typeof vi.fn>; checkForUpdates: ReturnType<typeof vi.fn>; installLatest: ReturnType<typeof vi.fn> };
    /** Order of the analyzers' and the companion's steps. */
    let order: string[];

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.config = {};
        mocks.configListeners = [];
        mocks.getALExtension.mockReturnValue({ extensionPath: '/al', packageJSON: { version: AL_VERSION } });
        mocks.getAnalyzersPath.mockReturnValue('/al/bin');
        mocks.getLegacyPendingUpdate.mockReturnValue(null);
        mocks.verifyAnalyzerInstallation.mockReturnValue({ isValid: true, missingFiles: [] });
        mocks.executeCommand.mockResolvedValue(undefined);
        setInstalled('1.0.0');
        order = [];
        mocks.downloadALCopsAnalyzers.mockImplementation((version: string) => {
            order.push(`analyzers install ${version}`);
            return Promise.resolve({ kind: 'installed', version, reloadRequired: false });
        });
        mocks.showInformationMessage.mockImplementation((message: string) => {
            order.push(`analyzers prompt: ${message}`);
            return Promise.resolve(undefined);
        });
        mocks.queryLatestVersion.mockResolvedValue('2.0.0');

        companion = {
            isBusy: vi.fn().mockReturnValue(false),
            checkForUpdates: vi.fn().mockImplementation((opts: unknown) => {
                order.push(`companion check ${JSON.stringify(opts)}`);
                return Promise.resolve();
            }),
            installLatest: vi.fn().mockImplementation(() => {
                order.push('companion install');
                return Promise.resolve();
            }),
        };

        const context = { globalState: createGlobalState() } as unknown as vscode.ExtensionContext;
        versionManager = new VersionManager(context);
        updater = new AutoUpdater(versionManager, [companion]);
    });

    it('is busy while a companion is busy', () => {
        expect(updater.isBusy()).toBe(false);
        companion.isBusy.mockReturnValue(true);
        expect(updater.isBusy()).toBe(true);
    });

    it('startup: checks the companion after the analyzers', async () => {
        await updater.performStartupChecks();

        expect(order).toEqual([
            'analyzers prompt: ALCops update available: 1.0.0 → 2.0.0',
            'companion check {"periodic":false,"manual":false}',
        ]);
    });

    it('startup: checks the companion once after a reinstall ends the analyzers chain', async () => {
        setInstalled('1.0.0', '17.0.0'); // AL extension changed: reinstall

        await updater.performStartupChecks();

        expect(order).toEqual([
            'analyzers install 1.0.0',
            'companion check {"periodic":false,"manual":false}',
        ]);
        expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
    });

    it('startup: checks the companion once after a legacy pending install', async () => {
        mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');

        await updater.performStartupChecks();

        expect(order).toEqual([
            'analyzers install 1.5.0',
            'companion check {"periodic":false,"manual":false}',
        ]);
    });

    it('startup: checks the companion also when the analyzers are up to date', async () => {
        mocks.queryLatestVersion.mockResolvedValue('1.0.0');

        await updater.performStartupChecks();

        expect(order).toEqual(['companion check {"periodic":false,"manual":false}']);
    });

    it('does not check the companion in manual mode or before the interval passed', async () => {
        mocks.config['updates.mode'] = 'manual';
        await updater.performStartupChecks();

        mocks.config['updates.mode'] = 'notify';
        await versionManager.setLastCheckTime();
        await updater.performStartupChecks();

        expect(companion.checkForUpdates).not.toHaveBeenCalled();
    });

    it('periodic: passes periodic: true', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        try {
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1000);

            expect(companion.checkForUpdates).toHaveBeenCalledWith({ periodic: true, manual: false });
        } finally {
            updater.dispose();
            vi.restoreAllMocks();
            vi.useRealTimers();
        }
    });

    it('periodic: skips the tick while the companion is busy', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        try {
            companion.isBusy.mockReturnValue(true);
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1000);

            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(companion.checkForUpdates).not.toHaveBeenCalled();
        } finally {
            updater.dispose();
            vi.restoreAllMocks();
            vi.useRealTimers();
        }
    });

    it('manual: checks the companion with manual: true after the analyzers prompt', async () => {
        await updater.checkUpdatesManually();

        expect(order).toEqual([
            'analyzers prompt: ALCops update available: 1.0.0 → 2.0.0',
            'companion check {"periodic":false,"manual":true}',
        ]);
    });

    it('manual: checks the companion also when the analyzers are up to date', async () => {
        mocks.queryLatestVersion.mockResolvedValue('1.0.0');

        await updater.checkUpdatesManually();

        expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops is up to date (v1.0.0)');
        expect(companion.checkForUpdates).toHaveBeenCalledWith({ periodic: false, manual: true });
    });

    describe('without the AL extension', () => {
        beforeEach(() => {
            mocks.getALExtension.mockReturnValue(undefined);
        });

        it('manual: still checks the companion, not the analyzers', async () => {
            await updater.checkUpdatesManually();

            expect(mocks.showInformationMessage).toHaveBeenCalledWith('The ALCops analyzers need the AL Language extension (ms-dynamics-smb.al). Install it to use them.');
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(companion.checkForUpdates).toHaveBeenCalledWith({ periodic: false, manual: true });
        });

        it('install command: still installs the companion, not the analyzers', async () => {
            await updater.installLatestVersion();

            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(companion.installLatest).toHaveBeenCalledTimes(1);
        });

        it('startup: checks only the companion and claims the check slot', async () => {
            await updater.performStartupChecks();

            expect(mocks.cleanupAsideFolders).not.toHaveBeenCalled();
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(companion.checkForUpdates).toHaveBeenCalledWith({ periodic: false, manual: false });
            expect(versionManager.getLastCheckTime()).toBeTypeOf('number');
        });

        it('periodic: checks only the companion', async () => {
            vi.useFakeTimers();
            vi.spyOn(Math, 'random').mockReturnValue(0);
            try {
                await versionManager.setLastCheckTime();
                updater.startPeriodicChecks();

                await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1000);

                expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
                expect(companion.checkForUpdates).toHaveBeenCalledWith({ periodic: true, manual: false });
            } finally {
                updater.dispose();
                vi.restoreAllMocks();
                vi.useRealTimers();
            }
        });
    });

    it('install command: installs the companion after the analyzers', async () => {
        await updater.installLatestVersion();

        expect(order).toEqual(['analyzers install 2.0.0', 'companion install']);
    });

    it('install command: installs the companion also when the analyzers version is unknown', async () => {
        mocks.queryLatestVersion.mockResolvedValue(null);

        await updater.installLatestVersion();

        expect(companion.installLatest).toHaveBeenCalledTimes(1);
    });

    it('logs a rejecting companion instead of throwing', async () => {
        companion.checkForUpdates.mockRejectedValue(new Error('boom'));
        companion.installLatest.mockRejectedValue(new Error('boom'));

        await expect(updater.checkUpdatesManually()).resolves.toBeUndefined();
        await expect(updater.installLatestVersion()).resolves.toBeUndefined();
        await expect(updater.performStartupChecks()).resolves.toBeUndefined();
    });
});
