import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type * as vscode from 'vscode';

const mocks = vi.hoisted(() => ({
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showLog: vi.fn(),
    logError: vi.fn(),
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
    cleanupStaleLockFiles: vi.fn(),
    executeCommand: vi.fn(),
    getALExtension: vi.fn(),
    getAnalyzersPath: vi.fn(),
    showStatusMessage: vi.fn(),
    setStatusBarMessage: vi.fn(),
    progressReport: vi.fn(),
    withProgress: vi.fn(),
    /** The cancellation token handed to the progress task; replaced in beforeEach. */
    cancellation: undefined as unknown as FakeCancellation,
    /** The fake manifest watchers created by `startManifestWatcher`, with their options. */
    manifestWatchers: [] as Array<{ options: FakeManifestWatcherOptions; markOwnInstall: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }>,
    /** Call order of `markOwnInstall` and the install event. */
    callOrder: [] as string[],
}));

interface FakeManifestWatcherOptions {
    analyzersDir: string;
    readSnapshot: () => { alcopsVersion: string; downloadedAt: string } | null;
    isInstalling: () => boolean;
    onExternalInstall: (snapshot: { alcopsVersion: string; downloadedAt: string }) => void;
}

interface FakeCancellation {
    token: { isCancellationRequested: boolean; onCancellationRequested(listener: () => void): { dispose(): void } };
    cancel(): void;
}

function createFakeCancellation(): FakeCancellation {
    let listeners: Array<() => void> = [];
    const token = {
        isCancellationRequested: false,
        onCancellationRequested(listener: () => void) {
            listeners.push(listener);
            return { dispose: () => { listeners = listeners.filter(l => l !== listener); } };
        },
    };
    return {
        token,
        cancel() {
            token.isCancellationRequested = true;
            listeners.forEach(l => l());
        },
    };
}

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
            withProgress: mocks.withProgress,
            setStatusBarMessage: mocks.setStatusBarMessage,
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
    downloadALCopsAnalyzers: mocks.downloadALCopsAnalyzers,
}));

vi.mock('../src/nuget.js', () => ({
    queryLatestVersion: mocks.queryLatestVersion,
}));

vi.mock('../src/manifest-manager.js', () => ({
    readManifest: mocks.readManifest,
    getLegacyPendingUpdate: mocks.getLegacyPendingUpdate,
    clearLegacyPendingUpdate: mocks.clearLegacyPendingUpdate,
    verifyAnalyzerInstallation: mocks.verifyAnalyzerInstallation,
    LEGACY_UNKNOWN_VERSION: 'unknown',
}));

vi.mock('../src/install-lock.js', () => ({
    cleanupStaleLockFiles: mocks.cleanupStaleLockFiles,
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
    showStatusMessage: mocks.showStatusMessage,
}));

vi.mock('../src/manifest-watcher.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/manifest-watcher.js')>();
    class ManifestWatcher {
        markOwnInstall = vi.fn(() => { mocks.callOrder.push('markOwnInstall'); });
        dispose = vi.fn();
        constructor(public options: FakeManifestWatcherOptions) {
            mocks.manifestWatchers.push(this);
        }
    }
    return { ...actual, ManifestWatcher };
});

vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: mocks.logError, debug: vi.fn() },
    showLog: mocks.showLog,
}));

import { AutoUpdater, createInstallProgressReporter } from '../src/auto-updater.js';
import type { DownloadOptions } from '../src/downloader.js';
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

/** The versions passed to the downloader, one per call. */
function downloadedVersions(): string[] {
    return mocks.downloadALCopsAnalyzers.mock.calls.map(call => call[0] as string);
}

/** The progress messages reported to the notification, in order. */
function progressMessages(): Array<{ message?: string; increment?: number }> {
    return mocks.progressReport.mock.calls.map(call => call[0] as { message?: string; increment?: number });
}

/** Simulate an installed manifest (or none when version is null). */
function setInstalled(version: string | null, alExtensionVersion = AL_VERSION): void {
    mocks.readManifest.mockReturnValue(version ? { alcopsVersion: version, alExtensionVersion } : null);
}

function installedStatusMessages(): string[] {
    return mocks.showStatusMessage.mock.calls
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
        mocks.showErrorMessage.mockResolvedValue(undefined);
        mocks.cancellation = createFakeCancellation();
        mocks.withProgress.mockImplementation((_options: unknown, task: (progress: unknown, token: unknown) => unknown) =>
            task({ report: mocks.progressReport }, mocks.cancellation.token));
        setInstalled('1.0.0');

        const context = { globalState: createGlobalState() } as unknown as vscode.ExtensionContext;
        versionManager = new VersionManager(context);
        updater = new AutoUpdater(versionManager);
        installedEvents = [];
        updater.onDidInstallAnalyzers(v => installedEvents.push(v));
    });

    describe('install outcome', () => {
        it('installed: fires the event and shows the success status message', async () => {
            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: true });

            expect(outcome).toEqual({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            expect(installedEvents).toEqual(['2.0.0']);
            expect(mocks.showStatusMessage.mock.calls).toEqual([['ALCops v2.0.0 installed successfully.']]);
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
        });

        it('reload required: fires the event and shows the reload prompt instead of the toast', async () => {
            mocks.downloadALCopsAnalyzers.mockResolvedValue({ kind: 'installed', version: '2.0.0', reloadRequired: true });

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(outcome).toEqual({ kind: 'installed', version: '2.0.0', reloadRequired: true });
            expect(installedEvents).toEqual(['2.0.0']);
            expect(installedStatusMessages()).toEqual([]);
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
            expect(mocks.showStatusMessage).toHaveBeenCalledWith('ALCops: an installation is already in progress.');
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
            expect(mocks.showStatusMessage).toHaveBeenCalledWith('ALCops v2.0.0 installed successfully.');
            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
        });

        it('error: no event, shows an error message and does not reject', async () => {
            mocks.downloadALCopsAnalyzers.mockRejectedValue(new Error('boom'));

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: true });

            expect(outcome).toBeNull();
            expect(installedEvents).toEqual([]);
            expect(installedStatusMessages()).toEqual([]);
            expect(mocks.showErrorMessage).toHaveBeenCalledWith('Failed to install ALCops v2.0.0: boom');
        });
    });

    describe('locked by another window', () => {
        beforeEach(() => {
            mocks.downloadALCopsAnalyzers.mockImplementation((version: string) =>
                Promise.resolve({ kind: 'locked', version, holderPid: 4321 }));
        });

        it('interactive: no event, no error, no reload prompt, only a status message', async () => {
            await versionManager.setSkippedVersion('2.0.0');

            const outcome = await updater.install('2.0.0', { reason: 'install command', interactive: true });

            expect(outcome).toEqual({ kind: 'locked', version: '2.0.0', holderPid: 4321 });
            expect(installedEvents).toEqual([]);
            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(mocks.showStatusMessage.mock.calls).toEqual([['ALCops: an installation is already running in another window.']]);
            expect(versionManager.getSkippedVersion()).toBe('2.0.0');
            expect(updater.isBusy()).toBe(false);
        });

        it('non-interactive: logged only', async () => {
            const outcome = await updater.install('2.0.0', { reason: 'startup', interactive: false });

            expect(outcome?.kind).toBe('locked');
            expect(mocks.showStatusMessage).not.toHaveBeenCalled();
            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(updater.isBusy()).toBe(false);
        });

        it('a locked legacy pending install stops the startup chain and keeps the pending fields', async () => {
            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0'); // reinstall would also be needed

            await updater.performStartupChecks();

            expect(downloadedVersions()).toEqual(['1.5.0']);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            // Clearing would rewrite the manifest outside the lock while the other window installs
            expect(mocks.clearLegacyPendingUpdate).not.toHaveBeenCalled();
        });

        it('a locked reinstall stops the startup chain', async () => {
            setInstalled('1.0.0', '17.0.0');

            await updater.performStartupChecks();

            expect(downloadedVersions()).toEqual(['1.0.0']);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(installedEvents).toEqual([]);
        });
    });

    describe('progress notification', () => {
        it('shows a cancellable notification for every install, also non-interactive ones', async () => {
            await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(mocks.withProgress).toHaveBeenCalledTimes(1);
            expect(mocks.withProgress.mock.calls[0][0]).toEqual({ location: 15, title: 'ALCops v2.0.0', cancellable: true });
        });

        it('reports the steps in order, with the download percentage', async () => {
            mocks.downloadALCopsAnalyzers.mockImplementation((version: string, opts: DownloadOptions) => {
                opts.onProgress?.({ step: 'downloading' });
                opts.onProgress?.({ step: 'downloading', bytesReceived: 50, totalBytes: 100 });
                opts.onProgress?.({ step: 'downloading', bytesReceived: 50, totalBytes: 100 });
                opts.onProgress?.({ step: 'downloading', bytesReceived: 75, totalBytes: 100 });
                opts.onProgress?.({ step: 'downloading', bytesReceived: 100, totalBytes: 100 });
                opts.onProgress?.({ step: 'extracting' });
                opts.onProgress?.({ step: 'installing' });
                return Promise.resolve({ kind: 'installed', version, reloadRequired: false });
            });

            await updater.install('2.0.0', { reason: 'test', interactive: true });

            expect(progressMessages()).toEqual([
                { message: 'Downloading...' },
                { message: 'Downloading... 50%', increment: 50 },
                { message: 'Downloading... 75%', increment: 25 },
                { message: 'Downloading... 100%', increment: 25 },
                { message: 'Extracting...' },
                { message: 'Installing...' },
            ]);
        });

        it('shows the downloaded size without an increment when the total size is unknown', async () => {
            mocks.downloadALCopsAnalyzers.mockImplementation((version: string, opts: DownloadOptions) => {
                opts.onProgress?.({ step: 'downloading', bytesReceived: 1572864 });
                return Promise.resolve({ kind: 'installed', version, reloadRequired: false });
            });

            await updater.install('2.0.0', { reason: 'test', interactive: true });

            expect(progressMessages()).toEqual([{ message: 'Downloading... 1.5 MB' }]);
        });
    });

    describe('cancel', () => {
        /** The downloader resolves `cancelled` as soon as its signal is aborted. */
        function downloadUntilAborted(): void {
            mocks.downloadALCopsAnalyzers.mockImplementationOnce((version: string, opts: DownloadOptions) =>
                new Promise((resolve) => {
                    opts.signal?.addEventListener('abort', () => resolve({ kind: 'cancelled', version }));
                }));
        }

        it('returns cancelled without event, messages or skip clearing', async () => {
            await versionManager.setSkippedVersion('2.0.0');
            downloadUntilAborted();

            const running = updater.install('2.0.0', { reason: 'test', interactive: true });
            expect(updater.isBusy()).toBe(true);
            mocks.cancellation.cancel();
            const outcome = await running;

            expect(outcome).toEqual({ kind: 'cancelled', version: '2.0.0' });
            expect(progressMessages()).toContainEqual({ message: 'Cancelling...' });
            expect(installedEvents).toEqual([]);
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
            expect(mocks.showStatusMessage).not.toHaveBeenCalled();
            expect(versionManager.getSkippedVersion()).toBe('2.0.0');
            expect(updater.isBusy()).toBe(false);

            // The next install downloads again
            mocks.cancellation = createFakeCancellation();
            expect(await updater.install('2.0.0', { reason: 'again', interactive: true }))
                .toEqual({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            expect(downloadedVersions()).toEqual(['2.0.0', '2.0.0']);
        });

        it('does not report cancelling after the download, and the install completes', async () => {
            mocks.downloadALCopsAnalyzers.mockImplementationOnce((version: string, opts: DownloadOptions) => {
                opts.onProgress?.({ step: 'downloading' });
                opts.onProgress?.({ step: 'extracting' });
                mocks.cancellation.cancel();
                opts.onProgress?.({ step: 'installing' });
                return Promise.resolve({ kind: 'installed', version, reloadRequired: false });
            });

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: true });

            expect(outcome).toEqual({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            expect(progressMessages()).toEqual([
                { message: 'Downloading...' },
                { message: 'Extracting...' },
                { message: 'Installing...' },
            ]);
            expect(installedEvents).toEqual(['2.0.0']);
        });

        it('aborts right away when the notification was cancelled before the download started', async () => {
            mocks.cancellation.cancel();
            mocks.downloadALCopsAnalyzers.mockImplementationOnce((version: string, opts: DownloadOptions) =>
                Promise.resolve(opts.signal?.aborted ? { kind: 'cancelled', version } : { kind: 'installed', version, reloadRequired: false }));

            const outcome = await updater.install('2.0.0', { reason: 'test', interactive: true });

            expect(outcome).toEqual({ kind: 'cancelled', version: '2.0.0' });
        });

        it('a cancelled legacy pending install stops the startup chain and is cleared', async () => {
            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0'); // reinstall would also be needed
            mocks.cancellation.cancel();
            mocks.downloadALCopsAnalyzers.mockResolvedValueOnce({ kind: 'cancelled', version: '1.5.0' });

            await updater.performStartupChecks();

            expect(downloadedVersions()).toEqual(['1.5.0']);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.clearLegacyPendingUpdate).toHaveBeenCalledWith('/al/bin');
        });

        it('a cancelled reinstall stops the startup chain', async () => {
            setInstalled('1.0.0', '17.0.0');
            mocks.downloadALCopsAnalyzers.mockResolvedValueOnce({ kind: 'cancelled', version: '1.0.0' });

            await updater.performStartupChecks();

            expect(downloadedVersions()).toEqual(['1.0.0']);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(installedEvents).toEqual([]);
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
            expect(downloadedVersions()).toEqual(['2.0.0']);
            expect(installedEvents).toEqual(['2.0.0']);
        });
    });

    describe('manual check', () => {
        it('records the check time when already up to date', async () => {
            mocks.queryLatestVersion.mockResolvedValue('1.0.0');
            expect(versionManager.getLastCheckTime()).toBeUndefined();

            await updater.checkUpdatesManually();

            expect(mocks.showStatusMessage).toHaveBeenCalledWith('ALCops is up to date (v1.0.0)');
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

        it('removes leftover stale lock files with the cleanup', async () => {
            mocks.getLegacyPendingUpdate.mockImplementation(() => {
                expect(mocks.cleanupStaleLockFiles).toHaveBeenCalledWith('/al/bin');
                return null;
            });

            await updater.performStartupChecks();

            expect(mocks.cleanupStaleLockFiles).toHaveBeenCalledTimes(1);
        });

        it('only runs the legacy pending install when it succeeds, then clears it', async () => {
            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0'); // reinstall would also be needed

            await updater.performStartupChecks();

            expect(mocks.downloadALCopsAnalyzers).toHaveBeenCalledTimes(1);
            expect(downloadedVersions()).toEqual(['1.5.0']);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
            expect(mocks.clearLegacyPendingUpdate).toHaveBeenCalledWith('/al/bin');
        });

        it('clears the legacy pending install and runs the reinstall when it fails', async () => {
            mocks.getLegacyPendingUpdate.mockReturnValue('1.5.0');
            setInstalled('1.0.0', '17.0.0');
            mocks.downloadALCopsAnalyzers.mockRejectedValueOnce(new Error('network'));

            await updater.performStartupChecks();

            expect(downloadedVersions()).toEqual(['1.5.0', '1.0.0']);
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

            expect(downloadedVersions()).toEqual(['1.0.0']);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('reinstalls the installed version when files from the manifest are missing', async () => {
            mocks.verifyAnalyzerInstallation.mockReturnValue({ isValid: false, missingFiles: ['ALCops.Common.dll'] });
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');

            await updater.performStartupChecks();

            expect(mocks.verifyAnalyzerInstallation).toHaveBeenCalledWith('/al/bin');
            expect(downloadedVersions()).toEqual(['1.0.0']);
            expect(mocks.queryLatestVersion).not.toHaveBeenCalled();
        });

        it('installs the latest version, not "unknown", for a legacy placeholder manifest', async () => {
            mocks.readManifest.mockReturnValue({ alcopsVersion: 'unknown', alExtensionVersion: 'unknown', files: [] });
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');

            await updater.performStartupChecks();

            expect(downloadedVersions()).toEqual(['2.0.0']);
            expect(versionManager.isNewVersionAvailable('2.0.0')).toBe(true);
        });

        it('resolves the latest version for a reinstall without a known version', async () => {
            setInstalled(null);
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');

            await updater.performStartupChecks();

            expect(downloadedVersions()).toEqual(['2.0.0']);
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
            expect(mocks.showStatusMessage).not.toHaveBeenCalled();
            // The install did not run: the pending fields stay for the next startup
            expect(mocks.clearLegacyPendingUpdate).not.toHaveBeenCalled();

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
            expect(downloadedVersions()).toEqual(['2.0.0']);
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

            expect(downloadedVersions()).toEqual(['2.0.0']);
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

            expect(downloadedVersions()).toEqual(['2.0.0']);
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

    describe('manifest watcher', () => {
        const external = { alcopsVersion: '2.0.0', downloadedAt: '2026-02-01T00:00:00.000Z' };

        beforeEach(() => {
            mocks.manifestWatchers = [];
            mocks.callOrder = [];
        });

        function startWatcher(): FakeManifestWatcherOptions {
            updater.startManifestWatcher();
            expect(mocks.manifestWatchers).toHaveLength(1);
            return mocks.manifestWatchers[0].options;
        }

        it('watches the analyzers folder and reads the manifest snapshot', () => {
            mocks.readManifest.mockReturnValue({ ...external, alExtensionVersion: AL_VERSION, targetFramework: 'net8.0', files: [] });

            const options = startWatcher();

            expect(options.analyzersDir).toBe('/al/bin');
            expect(options.readSnapshot()).toEqual(external);
            expect(mocks.readManifest).toHaveBeenCalledWith('/al/bin');
            expect(options.isInstalling()).toBe(false);
        });

        it('is started only once, and not without the analyzers folder', () => {
            updater.startManifestWatcher();
            updater.startManifestWatcher();
            expect(mocks.manifestWatchers).toHaveLength(1);

            mocks.getAnalyzersPath.mockReturnValue(null);
            const other = new AutoUpdater(versionManager);
            other.startManifestWatcher();
            expect(mocks.manifestWatchers).toHaveLength(1);
        });

        it('isInstalling is true while this window installs', async () => {
            const options = startWatcher();
            let finish: (outcome: unknown) => void = () => { /* replaced below */ };
            mocks.downloadALCopsAnalyzers.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));

            const running = updater.install('2.0.0', { reason: 'test', interactive: false });
            expect(options.isInstalling()).toBe(true);
            finish({ kind: 'installed', version: '2.0.0', reloadRequired: false });
            await running;

            expect(options.isInstalling()).toBe(false);
        });

        it('an external install fires the event and prompts for a reload when AL is active', async () => {
            mocks.getALExtension.mockReturnValue({ extensionPath: '/al', packageJSON: { version: AL_VERSION }, isActive: true });
            mocks.showInformationMessage.mockResolvedValueOnce('Reload Window');
            const options = startWatcher();

            options.onExternalInstall(external);

            expect(installedEvents).toEqual(['2.0.0']);
            expect(mocks.showInformationMessage).toHaveBeenCalledWith(
                'ALCops v2.0.0 was installed in another window. Reload this window to activate it.', 'Reload Window');
            await vi.waitFor(() => expect(mocks.executeCommand).toHaveBeenCalledWith('workbench.action.reloadWindow'));
            expect(mocks.showStatusMessage).not.toHaveBeenCalled();
        });

        it('an external install shows a status message when AL is not active', () => {
            const options = startWatcher();

            options.onExternalInstall(external);

            expect(installedEvents).toEqual(['2.0.0']);
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(mocks.showStatusMessage).toHaveBeenCalledWith('ALCops v2.0.0 installed in another window.');
        });

        it('an external install clears a matching skipped version only', async () => {
            const options = startWatcher();
            await versionManager.setSkippedVersion('3.0.0');
            options.onExternalInstall(external);
            await vi.waitFor(() => expect(installedEvents).toEqual(['2.0.0']));
            expect(versionManager.getSkippedVersion()).toBe('3.0.0');

            await versionManager.setSkippedVersion('2.0.0');
            options.onExternalInstall(external);
            await vi.waitFor(() => expect(versionManager.getSkippedVersion()).toBeUndefined());
        });

        it('the own install marks the manifest before firing the event', async () => {
            startWatcher();
            updater.onDidInstallAnalyzers(() => mocks.callOrder.push('event'));

            await updater.install('2.0.0', { reason: 'test', interactive: false });

            expect(mocks.callOrder).toEqual(['markOwnInstall', 'event']);
        });

        it('a locked, cancelled or failed install does not mark the manifest', async () => {
            startWatcher();
            mocks.downloadALCopsAnalyzers.mockResolvedValueOnce({ kind: 'locked', version: '2.0.0' });
            mocks.downloadALCopsAnalyzers.mockResolvedValueOnce({ kind: 'cancelled', version: '2.0.0' });
            mocks.downloadALCopsAnalyzers.mockRejectedValueOnce(new Error('boom'));

            for (let i = 0; i < 3; i++) {
                await updater.install('2.0.0', { reason: 'test', interactive: false });
            }

            expect(mocks.manifestWatchers[0].markOwnInstall).not.toHaveBeenCalled();
        });

        it('dispose disposes the watcher', () => {
            startWatcher();

            updater.dispose();

            expect(mocks.manifestWatchers[0].dispose).toHaveBeenCalled();
        });
    });

    describe('version lookup', () => {
        const LOOKUP_TITLE = 'Checking for the latest ALCops version...';
        const networkError = new Error('Request to api.nuget.org got no response within 30 s');
        const nugetMessage = 'Could not query NuGet (api.nuget.org) for the latest ALCops version: Request to api.nuget.org got no response within 30 s. If this keeps happening, check your network or proxy settings.';

        /** The titles of the progress notifications, in order. */
        function progressTitles(): string[] {
            return mocks.withProgress.mock.calls.map(call => (call[0] as { title: string }).title);
        }

        it('install command looks up the version inside a non-cancellable progress notification', async () => {
            let lookupInsideProgress = false;
            mocks.withProgress.mockImplementationOnce((_options: unknown, task: (progress: unknown, token: unknown) => unknown) => {
                const result = task({ report: mocks.progressReport }, mocks.cancellation.token);
                lookupInsideProgress = mocks.queryLatestVersion.mock.calls.length === 1;
                return result;
            });
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');

            await updater.installLatestVersion();

            expect(lookupInsideProgress).toBe(true);
            expect(mocks.withProgress.mock.calls[0][0]).toEqual({ location: 15, title: LOOKUP_TITLE, cancellable: false });
            expect(progressTitles()).toEqual([LOOKUP_TITLE, 'ALCops v2.0.0']);
            expect(downloadedVersions()).toEqual(['2.0.0']);
        });

        it('check for updates command looks up the version inside a progress notification', async () => {
            mocks.queryLatestVersion.mockResolvedValue('1.0.0');

            await updater.checkUpdatesManually();

            expect(progressTitles()).toEqual([LOOKUP_TITLE]);
        });

        it('install command shows the NuGet error with the reason and a Show Log button', async () => {
            mocks.queryLatestVersion.mockRejectedValue(networkError);

            await updater.installLatestVersion();

            expect(mocks.showErrorMessage).toHaveBeenCalledTimes(1);
            expect(mocks.showErrorMessage).toHaveBeenCalledWith(nugetMessage, 'Show Log');
            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.logError).toHaveBeenCalled();
        });

        it('check for updates command shows the NuGet error instead of the generic failure', async () => {
            mocks.queryLatestVersion.mockRejectedValue(networkError);

            await updater.checkUpdatesManually();

            expect(mocks.showErrorMessage).toHaveBeenCalledTimes(1);
            expect(mocks.showErrorMessage).toHaveBeenCalledWith(nugetMessage, 'Show Log');
            expect(versionManager.getLastCheckTime()).toBeUndefined();
        });

        it('check for updates command keeps the generic error for other failures', async () => {
            mocks.queryLatestVersion.mockResolvedValue('2.0.0');
            mocks.showInformationMessage.mockRejectedValueOnce(new Error('prompt failed'));

            await updater.checkUpdatesManually();

            expect(mocks.showErrorMessage).toHaveBeenCalledWith('Failed to check for updates: prompt failed');
        });

        it('opens the log when Show Log is chosen, without the command waiting for the answer', async () => {
            let answer: (choice: string | undefined) => void = () => { /* replaced below */ };
            mocks.showErrorMessage.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
            mocks.queryLatestVersion.mockRejectedValue(networkError);

            await updater.installLatestVersion();
            expect(mocks.showLog).not.toHaveBeenCalled();

            answer('Show Log');
            await vi.waitFor(() => expect(mocks.showLog).toHaveBeenCalledTimes(1));
        });

        it('shows the existing error when no version matches', async () => {
            mocks.queryLatestVersion.mockResolvedValue(null);

            await updater.installLatestVersion();
            await updater.checkUpdatesManually();

            expect(mocks.showErrorMessage.mock.calls).toEqual([
                ['Could not determine latest ALCops version'],
                ['Could not determine latest ALCops version'],
            ]);
        });

        it('startup update check only logs a failed lookup, without progress or a message', async () => {
            mocks.queryLatestVersion.mockRejectedValue(networkError);

            await expect(updater.performStartupChecks()).resolves.toBeUndefined();

            expect(mocks.queryLatestVersion).toHaveBeenCalledTimes(1);
            expect(mocks.withProgress).not.toHaveBeenCalled();
            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
            expect(mocks.showInformationMessage).not.toHaveBeenCalled();
            expect(mocks.logError).toHaveBeenCalledWith('Error querying NuGet for latest version:', networkError);
        });

        it('reinstall only logs a failed lookup', async () => {
            setInstalled(null);
            mocks.queryLatestVersion.mockRejectedValue(networkError);

            await expect(updater.performStartupChecks()).resolves.toBeUndefined();

            expect(mocks.downloadALCopsAnalyzers).not.toHaveBeenCalled();
            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
            expect(mocks.logError).toHaveBeenCalledWith('Error querying NuGet for latest version:', networkError);
        });

        it('periodic update check only logs a failed lookup', async () => {
            vi.useFakeTimers();
            try {
                vi.spyOn(Math, 'random').mockReturnValue(0);
                mocks.queryLatestVersion.mockRejectedValue(networkError);
                await versionManager.setLastCheckTime();
                updater.startPeriodicChecks();

                await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1000);

                expect(mocks.queryLatestVersion).toHaveBeenCalledTimes(1);
                expect(mocks.withProgress).not.toHaveBeenCalled();
                expect(mocks.showErrorMessage).not.toHaveBeenCalled();
                expect(mocks.logError).toHaveBeenCalledWith('Error querying NuGet for latest version:', networkError);
            } finally {
                updater.dispose();
                vi.restoreAllMocks();
                vi.useRealTimers();
            }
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

describe('createInstallProgressReporter', () => {
    it('reports only increasing percentages and clamps at 100%', () => {
        const report = vi.fn();
        const reporter = createInstallProgressReporter({ report });

        reporter({ step: 'downloading', bytesReceived: 10, totalBytes: 40 });
        reporter({ step: 'downloading', bytesReceived: 10, totalBytes: 40 });
        reporter({ step: 'downloading', bytesReceived: 60, totalBytes: 40 });
        reporter({ step: 'downloading', bytesReceived: 80, totalBytes: 40 });

        expect(report.mock.calls).toEqual([
            [{ message: 'Downloading... 25%', increment: 25 }],
            [{ message: 'Downloading... 100%', increment: 75 }],
        ]);
    });

    it('reports the size per 0.1 MB without a total size', () => {
        const report = vi.fn();
        const reporter = createInstallProgressReporter({ report });

        reporter({ step: 'downloading', bytesReceived: 0 });
        reporter({ step: 'downloading', bytesReceived: 1000 });
        reporter({ step: 'downloading', bytesReceived: 2 * 1024 * 1024 });

        expect(report.mock.calls).toEqual([
            [{ message: 'Downloading... 0.0 MB' }],
            [{ message: 'Downloading... 2.0 MB' }],
        ]);
    });

    it('reports the extracting and installing steps', () => {
        const report = vi.fn();
        const reporter = createInstallProgressReporter({ report });

        reporter({ step: 'extracting' });
        reporter({ step: 'installing' });

        expect(report.mock.calls).toEqual([[{ message: 'Extracting...' }], [{ message: 'Installing...' }]]);
    });
});
