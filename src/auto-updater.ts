import * as vscode from 'vscode';
import { VersionManager } from './version-manager.js';
import { downloadALCopsAnalyzers, type InstallOutcome, type InstallProgress } from './downloader.js';
import { queryLatestVersion } from './nuget.js';
import { getLegacyPendingUpdate, clearLegacyPendingUpdate, readManifest } from './manifest-manager.js';
import { cleanupAsideFolders } from './file-staging.js';
import { cleanupStaleLockFiles } from './install-lock.js';
import { getAnalyzersPath, getALExtension } from './al-extension-handler.js';
import { formatError, showStatusMessage } from './utils.js';
import { log, showLog } from './logger.js';
import { getUpdateSettings, LEGACY_SETTING_IDS, UPDATE_SETTINGS_SECTION } from './settings.js';
import { UpdateScheduler } from './update-scheduler.js';
import { ManifestWatcher, snapshotOf, type ManifestSnapshot } from './manifest-watcher.js';

const INSTALL_NOW = 'Install Now';
const SKIP_VERSION = 'Skip This Version';
const RELOAD_WINDOW = 'Reload Window';
const SHOW_LOG = 'Show Log';

/**
 * Result of {@link AutoUpdater.install}: the downloader's outcome (`installed`, `cancelled`
 * when the user cancelled the download, or `locked` when another window holds the install
 * lock), or `busy` when the install was refused because another one is still running in this window.
 */
export type InstallResult = InstallOutcome | { kind: 'busy'; version: string };

/** Options of {@link AutoUpdater.install}. */
export interface InstallOptions {
    reason: string;
    interactive: boolean;
}

export class AutoUpdater {
    private readonly _onDidInstallAnalyzers = new vscode.EventEmitter<string>();
    /** Fires with the installed version string after every successful analyzer installation. */
    public readonly onDidInstallAnalyzers: vscode.Event<string> = this._onDidInstallAnalyzers.event;

    /** The install currently running, so a second caller does not deploy the same files again. */
    private inFlightInstall: Promise<InstallResult | null> | undefined;

    /** Number of update prompts currently open (a manual and an automatic one can overlap). */
    private openPrompts = 0;

    private scheduler: UpdateScheduler | undefined;
    private manifestWatcher: ManifestWatcher | undefined;
    private disposed = false;

    constructor(private versionManager: VersionManager) { }

    /**
     * True while an update prompt is open or an install is running.
     * The periodic check is skipped then, so it never opens a second prompt.
     */
    isBusy(): boolean {
        return this.openPrompts > 0 || this.inFlightInstall !== undefined;
    }

    /**
     * Start the periodic update check during long sessions. Call after the startup checks,
     * which already ran the first update check. Reschedules when the update settings change.
     */
    startPeriodicChecks(): void {
        if (this.scheduler || this.disposed) {
            return;
        }
        this.scheduler = new UpdateScheduler({
            getSettings: getUpdateSettings,
            getLastCheckTime: () => this.versionManager.getLastCheckTime(),
            isBusy: () => this.isBusy(),
            runCheck: () => this.performPeriodicCheck(),
            onSettingsChanged: (listener) => vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration(UPDATE_SETTINGS_SECTION)
                    || LEGACY_SETTING_IDS.some(id => event.affectsConfiguration(id))) {
                    listener();
                }
            }),
        });
        this.scheduler.start();
    }

    /**
     * Watch the manifest for installs written by another VS Code window: refresh through the
     * install event and offer a reload. Skipped when the analyzers folder cannot be found.
     */
    startManifestWatcher(): void {
        if (this.manifestWatcher || this.disposed) {
            return;
        }
        const analyzersDir = getAnalyzersPath();
        if (!analyzersDir) {
            log.debug('AL analyzers folder not found. Not watching for installs from other windows.');
            return;
        }
        this.manifestWatcher = new ManifestWatcher({
            analyzersDir,
            readSnapshot: () => snapshotOf(readManifest(analyzersDir)),
            isInstalling: () => this.inFlightInstall !== undefined,
            onExternalInstall: (snapshot) => this.handleExternalInstall(snapshot),
        });
    }

    /**
     * Another window installed ALCops: fire the install event (the status bar refreshes) and,
     * when the AL extension runs in this window, offer a reload; otherwise a status message.
     */
    private handleExternalInstall(snapshot: ManifestSnapshot): void {
        const version = snapshot.alcopsVersion;
        log.info(`ALCops v${version} was installed by another window.`);
        this._onDidInstallAnalyzers.fire(version);
        void this.clearSkipIfInstalled(version);
        if (getALExtension()?.isActive) {
            void this.promptReload(version, `ALCops v${version} was installed in another window. Reload this window to activate it.`);
        } else {
            showStatusMessage(`ALCops v${version} installed in another window.`);
        }
    }

    /**
     * One tick of the periodic check: only the update check. The legacy pending install and
     * reinstalls stay startup-only.
     */
    private async performPeriodicCheck(): Promise<void> {
        if (!getALExtension()) {
            log.debug('AL extension is not installed. Skipping the periodic update check.');
            return;
        }
        await this.performUpdateCheck({ periodic: true });
    }

    /**
     * The single install path. Owns logging, the progress notification, user-facing messages
     * and the install event. Never throws: failures are logged and reported, and the method
     * returns null. Returns `busy` without downloading when another install is already running,
     * `locked` without downloading when another window holds the install lock (logged, and a
     * status message when interactive), and `cancelled` (logged only) when the user cancelled the download.
     */
    async install(version: string, opts: InstallOptions): Promise<InstallResult | null> {
        if (this.inFlightInstall) {
            log.info(`Skipping ALCops v${version} install (${opts.reason}): an installation is already in progress.`);
            if (opts.interactive) {
                showStatusMessage('ALCops: an installation is already in progress.');
            }
            return { kind: 'busy', version };
        }

        this.inFlightInstall = this.runInstall(version, opts);
        try {
            return await this.inFlightInstall;
        } finally {
            this.inFlightInstall = undefined;
        }
    }

    private async runInstall(version: string, opts: InstallOptions): Promise<InstallResult | null> {
        log.info(`Installing ALCops v${version} (${opts.reason})...`);

        try {
            // Every install shows the progress notification, interactive or not
            const outcome = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: `ALCops v${version}`, cancellable: true },
                (progress, token) => this.downloadWithProgress(version, progress, token));
            if (outcome.kind === 'cancelled') {
                log.info(`Installation of ALCops v${version} was cancelled (${opts.reason}).`);
                return outcome;
            }
            if (outcome.kind === 'locked') {
                const holder = outcome.holderPid !== undefined ? ` (pid ${outcome.holderPid})` : '';
                log.info(`Skipping ALCops v${version} install (${opts.reason}): an installation is already running in another window${holder}.`);
                if (opts.interactive) {
                    showStatusMessage('ALCops: an installation is already running in another window.');
                }
                return outcome;
            }

            // The manifest watcher must not report this window's own install as one from another window
            this.manifestWatcher?.markOwnInstall();
            this._onDidInstallAnalyzers.fire(version);
            if (outcome.reloadRequired) {
                // Not awaited: the install is done, so isBusy() clears while the prompt stays open
                void this.promptReload(version);
            } else {
                showStatusMessage(`ALCops v${version} installed successfully.`);
            }
            await this.clearSkipIfInstalled(version);
            return outcome;
        } catch (error) {
            log.error(`Failed to install ALCops v${version}:`, error);
            void vscode.window.showErrorMessage(`Failed to install ALCops v${version}: ${formatError(error)}`);
            return null;
        }
    }

    /**
     * Run the download inside the progress notification. Cancelling the notification aborts
     * the download; once the download has finished, a cancel request is ignored.
     */
    private async downloadWithProgress(
        version: string,
        progress: vscode.Progress<{ message?: string; increment?: number }>,
        token: vscode.CancellationToken
    ): Promise<InstallOutcome> {
        const controller = new AbortController();
        const reporter = createInstallProgressReporter(progress);
        // After the download a cancel request is ignored, so "Cancelling..." would be misleading then
        let downloading = true;
        const subscription = token.onCancellationRequested(() => {
            if (downloading) {
                progress.report({ message: 'Cancelling...' });
            }
            controller.abort();
        });
        if (token.isCancellationRequested) {
            controller.abort();
        }
        try {
            return await downloadALCopsAnalyzers(version, {
                signal: controller.signal,
                onProgress: (update) => {
                    if (update.step !== 'downloading') {
                        downloading = false;
                    }
                    reporter(update);
                },
            });
        } finally {
            subscription.dispose();
        }
    }

    /**
     * Non-modal prompt to reload the window, so the AL Language server loads the new analyzers.
     * Never rejects.
     */
    private async promptReload(
        version: string,
        message = `ALCops v${version} installed. Reload the window to activate it. Other open windows with an AL project need a reload too.`
    ): Promise<void> {
        try {
            const choice = await vscode.window.showInformationMessage(message, RELOAD_WINDOW);
            if (choice === RELOAD_WINDOW) {
                await vscode.commands.executeCommand('workbench.action.reloadWindow');
            }
        } catch (error) {
            log.warn(`Failed to show the reload prompt: ${formatError(error)}`);
        }
    }

    /**
     * Forget the skipped version once it has been installed anyway. A failure here must not
     * turn a successful install into a failed one, so it is only logged.
     */
    private async clearSkipIfInstalled(version: string): Promise<void> {
        try {
            if (this.versionManager.getSkippedVersion() === version) {
                await this.versionManager.clearSkippedVersion();
            }
        } catch (error) {
            log.warn(`Failed to clear the skipped ALCops version: ${formatError(error)}`);
        }
    }

    /**
     * Install the latest version from the configured channel (install command)
     */
    async installLatestVersion(): Promise<void> {
        log.debug('[install command] resolving the latest version...');
        const latestVersion = await this.resolveVersionForCommand();
        log.debug(`[install command] resolved version: ${latestVersion ?? 'none'}`);
        if (latestVersion) {
            await this.install(latestVersion, { reason: 'install command', interactive: true });
        }
    }

    /**
     * Manually check for updates (check updates command). Ignores a skipped version.
     */
    async checkUpdatesManually(): Promise<void> {
        try {
            const latestVersion = await this.resolveVersionForCommand();
            if (!latestVersion) {
                return;
            }
            await this.versionManager.setLastCheckTime();

            const currentVersion = this.versionManager.getInstalledALCopsVersionFromManifest();
            if (currentVersion === latestVersion) {
                showStatusMessage(`ALCops is up to date (v${currentVersion})`);
                return;
            }

            await this.promptForUpdate(latestVersion, { manual: true });
        } catch (error) {
            void vscode.window.showErrorMessage(`Failed to check for updates: ${formatError(error)}`);
        }
    }

    /**
     * Perform all startup checks: clean up replaced files, a legacy pending install,
     * reinstallation, and auto-updates.
     * Any install result (installed, busy, cancelled or locked) ends the chain; only a failed install falls through.
     * After a `locked` result the manifest watcher picks up the other window's install.
     */
    async performStartupChecks(): Promise<void> {
        try {
            if (!this.requireALExtension(false)) {
                return;
            }

            const analyzerPath = getAnalyzersPath();
            log.debug(`[startup] analyzers folder: ${analyzerPath ?? 'not found'}`);
            if (analyzerPath) {
                cleanupAsideFolders(analyzerPath);
                cleanupStaleLockFiles(analyzerPath);
            }

            log.debug('[startup] checking the legacy pending install...');
            if (await this.handleLegacyPendingUpdate()) {
                return;
            }

            log.debug('[startup] checking the installation...');
            if (await this.ensureValidInstallation()) {
                return;
            }

            log.debug('[startup] checking for updates...');
            await this.performUpdateCheck({ periodic: false });
            log.debug('[startup] done');
        } catch (error) {
            log.error('Error during startup checks:', error);
        }
    }

    /**
     * The single "is the AL extension present?" check.
     * Interactive callers get an information message, background callers a log line.
     */
    private requireALExtension(interactive: boolean): boolean {
        if (getALExtension()) {
            return true;
        }
        if (interactive) {
            void vscode.window.showInformationMessage('ALCops requires the AL Language extension (ms-dynamics-smb.al) to be installed.');
        } else {
            log.info('AL extension is not installed. Skipping ALCops startup checks.');
        }
        return false;
    }

    /**
     * Resolve the latest version from the configured channel.
     * Resolves null when no version matches; rejects when NuGet could not be queried.
     */
    private async resolveTargetVersion(): Promise<string | null> {
        const channel = getUpdateSettings().channel;
        log.debug(`Querying NuGet for the latest ALCops version (${channel} channel)...`);
        const version = await queryLatestVersion(channel);
        log.debug(`NuGet query finished: ${version ?? 'no matching version'}`);
        return version;
    }

    /**
     * {@link resolveTargetVersion} for the background checks (startup, periodic): a failed
     * query is only logged and resolves null. Never rejects.
     */
    private async resolveTargetVersionInBackground(): Promise<string | null> {
        try {
            return await this.resolveTargetVersion();
        } catch (error) {
            log.error('Error querying NuGet for latest version:', error);
            return null;
        }
    }

    /**
     * Shared preamble of the commands: require the AL extension, then resolve the latest
     * version inside a progress notification. A failed query shows an error with the reason
     * and a "Show Log" button; no matching version shows its own error. Never rejects for a
     * failed query: it resolves null.
     */
    private async resolveVersionForCommand(): Promise<string | null> {
        if (!this.requireALExtension(true)) {
            return null;
        }
        let latestVersion: string | null;
        try {
            latestVersion = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: 'Checking for the latest ALCops version...',
                    cancellable: false,
                },
                () => this.resolveTargetVersion()
            );
        } catch (error) {
            log.error('Error querying NuGet for latest version:', error);
            this.showLookupError(error);
            return null;
        }
        if (!latestVersion) {
            void vscode.window.showErrorMessage('Could not determine latest ALCops version');
        }
        return latestVersion;
    }

    /**
     * Error for a failed version lookup from a command, with a "Show Log" button. Not awaited:
     * the command does not wait for the answer, and the choice handler never rejects.
     */
    private showLookupError(error: unknown): void {
        const reason = formatError(error).replace(/\.+$/, '');
        const message = `Could not query NuGet (api.nuget.org) for the latest ALCops version: ${reason}. If this keeps happening, check your network or proxy settings.`;
        void vscode.window.showErrorMessage(message, SHOW_LOG).then(
            (choice) => {
                if (choice === SHOW_LOG) {
                    showLog();
                }
            },
            (showError: unknown) => log.warn(`Failed to show the NuGet error: ${formatError(showError)}`)
        );
    }

    /**
     * Install the version that an older extension version deferred to the next startup
     * (`pendingUpdate`/`pendingVersion` in the manifest). One attempt only: the fields are
     * removed after the install ran (installed, cancelled or failed). When it did not run
     * (`busy`, or `locked` by another window) they stay: removing them rewrites the manifest
     * outside the install lock and could overwrite the one another window is writing.
     * @returns true if the install was handled (installed, busy, cancelled or locked), so the startup
     *          chain stops; false if there was nothing to do or the install failed
     */
    private async handleLegacyPendingUpdate(): Promise<boolean> {
        const analyzerPath = getAnalyzersPath();
        const pendingVersion = analyzerPath ? getLegacyPendingUpdate(analyzerPath) : null;
        if (!analyzerPath || !pendingVersion) {
            return false;
        }

        if (pendingVersion === this.versionManager.getInstalledALCopsVersionFromManifest()) {
            log.info(`Legacy pending ALCops v${pendingVersion} is already installed. Clearing the pending flag.`);
            clearLegacyPendingUpdate(analyzerPath);
            return false;
        }

        // install() never rejects
        const result = await this.install(pendingVersion, { reason: 'legacy pending installation', interactive: false });
        if (result?.kind !== 'busy' && result?.kind !== 'locked') {
            clearLegacyPendingUpdate(analyzerPath);
        }
        return result !== null;
    }

    /**
     * Handle reinstallation if needed (e.g., AL extension was updated, files are missing)
     * @returns true if the reinstall was handled (installed, busy, cancelled or locked), so the
     *          startup chain stops; false if there was nothing to do or the install failed
     */
    private async ensureValidInstallation(): Promise<boolean> {
        const reinstallCheck = this.versionManager.needsReinstallation();
        if (!reinstallCheck.needed) {
            return false;
        }

        const reason = reinstallCheck.reason ?? 'installation invalid';
        log.debug(`[startup] reinstall needed (${reason}); suggested version: ${reinstallCheck.suggestedVersion ?? 'none'}`);
        const version = reinstallCheck.suggestedVersion
            ?? this.versionManager.getInstalledALCopsVersionFromManifest()
            ?? await this.resolveTargetVersionInBackground();
        if (!version) {
            log.error(`Could not determine version to install (${reason})`);
            return false;
        }

        const outcome = await this.install(version, { reason, interactive: false });
        return outcome !== null;
    }

    /**
     * Perform the automatic update check, honouring the update settings.
     * A skipped version is never offered or auto-installed.
     */
    private async performUpdateCheck(opts: { periodic: boolean }): Promise<void> {
        if (getUpdateSettings().mode === 'manual' || !this.versionManager.shouldCheckForUpdates()) {
            return;
        }

        // Claim the check slot before querying, so other windows that share the check time
        // skip this round. A failed query then waits a full interval.
        await this.versionManager.setLastCheckTime();

        const latestVersion = await this.resolveTargetVersionInBackground();
        if (!latestVersion) {
            log.info('Could not determine latest ALCops version');
            return;
        }

        if (!this.versionManager.isNewVersionAvailable(latestVersion)) {
            return;
        }

        if (latestVersion === this.versionManager.getSkippedVersion()) {
            log.debug(`ALCops v${latestVersion} was skipped by the user. Not offering it.`);
            return;
        }

        // Read again: the mode may have changed while the latest version was queried
        switch (getUpdateSettings().mode) {
            case 'auto':
                await this.install(latestVersion, {
                    reason: opts.periodic ? 'periodic automatic update' : 'automatic update',
                    interactive: true,
                });
                break;
            case 'notify':
                await this.promptForUpdate(latestVersion, { manual: false });
                break;
            case 'manual':
                break;
        }
    }

    /**
     * Offer an update with "Install Now" and "Skip This Version". Dismissing does nothing,
     * so the next automatic check (one `alcops.updates.checkInterval` later) asks again.
     */
    private async promptForUpdate(version: string, opts: { manual: boolean }): Promise<void> {
        const currentVersion = this.versionManager.getInstalledALCopsVersionFromManifest();
        const message = currentVersion
            ? `ALCops update available: ${currentVersion} → ${version}`
            : `ALCops: Ready to install version ${version}`;

        let result: string | undefined;
        this.openPrompts++;
        try {
            result = await vscode.window.showInformationMessage(message, INSTALL_NOW, SKIP_VERSION);
        } finally {
            this.openPrompts--;
        }
        if (result && !this.versionManager.isNewVersionAvailable(version)) {
            // The prompt can stay open for a long time; meanwhile the version may have been installed.
            log.debug(`ALCops v${version} is already installed. Ignoring the update prompt choice.`);
            return;
        }
        if (result === INSTALL_NOW) {
            const reason = opts.manual ? 'manual update check' : 'update notification';
            await this.install(version, { reason, interactive: true });
        } else if (result === SKIP_VERSION) {
            await this.versionManager.setSkippedVersion(version);
            showStatusMessage(`ALCops v${version} will be skipped. Use "Check for Updates" to install it later.`);
        }
    }

    dispose(): void {
        this.disposed = true;
        this.scheduler?.dispose();
        this.scheduler = undefined;
        this.manifestWatcher?.dispose();
        this.manifestWatcher = undefined;
        this._onDidInstallAnalyzers.dispose();
    }
}

/** Megabyte for the download size shown when the total size is unknown. */
const BYTES_PER_MB = 1024 * 1024;

/**
 * Translate the downloader's progress into progress notification reports. Stateful: the
 * percentage only goes up (with the matching `increment`), and equal reports are skipped.
 * Without a total size it shows the downloaded megabytes and leaves the bar indeterminate.
 */
export function createInstallProgressReporter(
    progress: vscode.Progress<{ message?: string; increment?: number }>
): (update: InstallProgress) => void {
    let lastPercent = 0;
    let lastMbBucket = -1;
    return (update) => {
        switch (update.step) {
            case 'downloading': {
                const received = update.bytesReceived;
                if (received === undefined) {
                    progress.report({ message: 'Downloading...' });
                    return;
                }
                const total = update.totalBytes;
                if (total !== undefined && total > 0) {
                    const percent = Math.min(100, Math.floor(received * 100 / total));
                    if (percent > lastPercent) {
                        progress.report({ message: `Downloading... ${percent}%`, increment: percent - lastPercent });
                        lastPercent = percent;
                    }
                    return;
                }
                const mbBucket = Math.floor(received / BYTES_PER_MB * 10);
                if (mbBucket !== lastMbBucket) {
                    lastMbBucket = mbBucket;
                    progress.report({ message: `Downloading... ${(received / BYTES_PER_MB).toFixed(1)} MB` });
                }
                return;
            }
            case 'extracting':
                progress.report({ message: 'Extracting...' });
                return;
            case 'installing':
                progress.report({ message: 'Installing...' });
                return;
        }
    };
}
