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
    getPendingUpdate: vi.fn(),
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
    getPendingUpdate: mocks.getPendingUpdate,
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
        mocks.getPendingUpdate.mockReturnValue(null);
        mocks.downloadALCopsAnalyzers.mockImplementation((version: string) => Promise.resolve({ kind: 'installed', version }));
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

            expect(outcome).toEqual({ kind: 'installed', version: '2.0.0' });
            expect(installedEvents).toEqual(['2.0.0']);
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops: Installing v2.0.0...');
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops v2.0.0 installed successfully.');
        });

        it('deferred: no event and no success toast', async () => {
            mocks.downloadALCopsAnalyzers.mockResolvedValue({ kind: 'deferred', version: '2.0.0' });

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(outcome?.kind).toBe('deferred');
            expect(installedEvents).toEqual([]);
            expect(mocks.showTimedMessage).not.toHaveBeenCalled();
        });

        it('cancelled: no event, shows the cancelled toast', async () => {
            mocks.downloadALCopsAnalyzers.mockResolvedValue({ kind: 'cancelled', version: '2.0.0' });

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(outcome?.kind).toBe('cancelled');
            expect(installedEvents).toEqual([]);
            expect(installedTimedMessages()).toEqual([]);
            expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops v2.0.0 installation cancelled.');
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

            finish({ kind: 'installed', version: '2.0.0' });
            expect(await first).toEqual({ kind: 'installed', version: '2.0.0' });
            expect(installedEvents).toEqual(['2.0.0']);

            // The guard is released once the first install finishes
            await updater.install('2.0.0', { reason: 'again', interactive: false });
            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledTimes(2);
        });

        it('installed: a failure to clear the skip does not fail the install', async () => {
            await versionManager.setSkippedVersion('2.0.0');
            vi.spyOn(versionManager, 'clearSkippedVersion').mockRejectedValue(new Error('globalState'));

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(outcome).toEqual({ kind: 'installed', version: '2.0.0' });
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
        it('only runs the pending install when it succeeds', async () => {
            mocks.getPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0'); // reinstall would also be needed

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledTimes(1);
            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledWith('1.5.0');
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('runs the reinstall when the pending install fails', async () => {
            mocks.getPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0');
            mocks.downloadALCopsAnalyzers.mockRejectedValueOnce(new Error('network'));

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['1.5.0'], ['1.0.0']]);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('runs the reinstall when there is no pending install', async () => {
            setInstalled('1.0.0', '17.0.0');

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['1.0.0']]);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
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

        it('stops the chain when the pending install is deferred again', async () => {
            mocks.getPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0'); // reinstall would also be needed
            mocks.downloadALCopsAnalyzers.mockResolvedValueOnce({ kind: 'deferred', version: '1.5.0' });

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['1.5.0']]);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(installedEvents).toEqual([]);
        });

        it('stops the chain when the pending install is cancelled', async () => {
            mocks.getPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0');
            mocks.downloadALCopsAnalyzers.mockResolvedValueOnce({ kind: 'cancelled', version: '1.5.0' });

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['1.5.0']]);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(installedEvents).toEqual([]);
        });

        it('stops before the update check when the reinstall is deferred', async () => {
            setInstalled('1.0.0', '17.0.0');
            mocks.downloadALCopsAnalyzers.mockResolvedValueOnce({ kind: 'deferred', version: '1.0.0' });

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['1.0.0']]);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });

        it('stops the chain without a toast when a non-interactive install is refused as busy', async () => {
            let finish: (outcome: unknown) => void = () => { /* replaced below */ };
            mocks.downloadALCopsAnalyzers.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
            const running = updater.install('2.0.0', { reason: 'install command', interactive: false });

            mocks.getPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0'); // reinstall would also be needed
            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledTimes(1);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.showTimedMessage).not.toHaveBeenCalled();

            finish({ kind: 'installed', version: '2.0.0' });
            await running;
        });

        it('does nothing without the AL extension', async () => {
            mocks.getALExtension.mockReturnValue(undefined);
            mocks.getPendingUpdate.mockReturnValue('1.5.0');

            await updater.performStartupChecks();

            expect(mocks.getPendingUpdate).not.toHaveBeenCalled();
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });
    });

    describe('update mode', () => {
        beforeEach(() => {
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');
        });

        it('auto: installs the latest version without prompting (startup keeps the locked-files prompt)', async () => {
            mocks.config['updates.mode'] = 'auto';

            await updater.performStartupChecks();

            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0', { lockedFiles: 'prompt' }]]);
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

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0', { lockedFiles: 'prompt' }]]);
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

        it('auto mode defers the install without the locked-files modal', async () => {
            mocks.config['updates.mode'] = 'auto';
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(DUE);

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0', { lockedFiles: 'defer' }]]);
        });

        it('does not run pending installs or reinstalls', async () => {
            await versionManager.setLastCheckTime();
            mocks.getPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0');
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(DUE);

            // Neither the pending 1.5.0 nor the reinstall runs; only the update check (a prompt for 2.0.0)
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.queryLatestVersion).toHaveBeenCalledTimes(1);
            expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
        });

        it('does not download, prompt or toast again when that version is already pending', async () => {
            mocks.config['updates.mode'] = 'auto';
            mocks.getPendingUpdate.mockReturnValue('2.0.0');
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(DUE);

            expect(mocks.queryLatestVersion).toHaveBeenCalledTimes(1);
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(mocks.showTimedMessage).not.toHaveBeenCalled();
        });

        it('still offers the latest version when a different version is pending', async () => {
            mocks.getPendingUpdate.mockReturnValue('1.5.0');
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(DUE);

            expect(mocks.showInformationMessage).toHaveBeenCalledWith(
                'ALCops update available: 1.0.0 → 2.0.0', 'Install Now', 'Skip This Version');
        });

        it('a different pending version does not block a periodic auto-install', async () => {
            mocks.config['updates.mode'] = 'auto';
            mocks.getPendingUpdate.mockReturnValue('1.5.0');
            await versionManager.setLastCheckTime();
            updater.startPeriodicChecks();

            await vi.advanceTimersByTimeAsync(DUE);

            expect(mocks.downloadALCopsAnalyzers.mock.calls).toEqual([['2.0.0', { lockedFiles: 'defer' }]]);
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

        const message = 'ALCops requires the AL Language extension (ms-dynamics-smb.al) to be installed.';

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
