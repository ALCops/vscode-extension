import * as vscode from 'vscode';
import { VersionManager } from './version-manager.js';
import { queryLatestVersion, downloadALCopsAnalyzers, type InstallOutcome } from './downloader.js';
import { getLegacyPendingUpdate, clearLegacyPendingUpdate } from './manifest-manager.js';
import { cleanupAsideFolders } from './file-staging.js';
import { getAnalyzersPath, getALExtension } from './al-extension-handler.js';
import { formatError, showTimedMessage } from './utils.js';
import { log } from './logger.js';
import { getUpdateSettings, LEGACY_SETTING_IDS, UPDATE_SETTINGS_SECTION } from './settings.js';
import { UpdateScheduler } from './update-scheduler.js';
import { formatUpdateMessage, showUpdatePrompt, type UpdatePromptChoice } from './update-prompt.js';

const RELOAD_WINDOW = 'Reload Window';
/** Shown by the commands without the AL extension; the MCP server (a companion) still proceeds. */
const AL_EXTENSION_REQUIRED = 'The ALCops analyzers need the AL Language extension (ms-dynamics-smb.al). Install it to use them.';

/**
 * Result of {@link AutoUpdater.install}: the downloader's outcome, or `busy` when the
 * install was refused because another one is still running.
 */
export type InstallResult = InstallOutcome | { kind: 'busy'; version: string };

/** Options of {@link AutoUpdater.install}. */
export interface InstallOptions {
    reason: string;
    interactive: boolean;
}

/**
 * Another package whose updates ride on the analyzers' update check (the ALCops MCP server).
 * The AutoUpdater calls it after its own check, on the same claimed check slot, and counts it
 * in {@link AutoUpdater.isBusy}. Implementations must handle their own errors; a rejection is logged.
 */
export interface UpdateCompanion {
    /** True while the companion has an update prompt open or an install running. */
    isBusy(): boolean;
    /** Check for an update and act on it following the update settings (`manual`: the command, ignores a skip). */
    checkForUpdates(opts: { periodic: boolean; manual: boolean }): Promise<void>;
    /** Install the latest version (the install command). */
    installLatest(): Promise<void>;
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
    private disposed = false;

    /**
     * @param companions Packages whose update checks ride on this one (the MCP server). They run
     *        after the analyzers' check, also without the AL extension (which only gates the analyzers).
     */
    constructor(private versionManager: VersionManager, private readonly companions: readonly UpdateCompanion[] = []) { }

    /**
     * True while an update prompt is open or an install is running, here or in a companion.
     * The periodic check is skipped then, so it never opens a second prompt.
     */
    isBusy(): boolean {
        return this.openPrompts > 0 || this.inFlightInstall !== undefined || this.companions.some(c => c.isBusy());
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
     * One tick of the periodic check: only the update check. The legacy pending install and
     * reinstalls stay startup-only.
     */
    private async performPeriodicCheck(): Promise<void> {
        await this.performUpdateCheck({ periodic: true });
    }

    /**
     * The single install path. Owns logging, user-facing messages and the install event.
     * Never throws: failures are logged and reported, and the method returns null.
     * Returns `busy` without downloading when another install is already running.
     */
    async install(version: string, opts: InstallOptions): Promise<InstallResult | null> {
        if (this.inFlightInstall) {
            log.info(`Skipping ALCops v${version} install (${opts.reason}): an installation is already in progress.`);
            if (opts.interactive) {
                showTimedMessage('ALCops: an installation is already in progress.');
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
        if (opts.interactive) {
            showTimedMessage(`ALCops: Installing v${version}...`);
        }

        try {
            const outcome = await downloadALCopsAnalyzers(version);
            this._onDidInstallAnalyzers.fire(version);
            if (outcome.reloadRequired) {
                // Not awaited: the install is done, so isBusy() clears while the prompt stays open
                void this.promptReload(version);
            } else {
                showTimedMessage(`ALCops v${version} installed successfully.`);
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
     * Non-modal prompt to reload the window, so the AL Language server loads the new analyzers.
     * Never rejects.
     */
    private async promptReload(version: string): Promise<void> {
        try {
            const choice = await vscode.window.showInformationMessage(
                `ALCops v${version} installed. Reload the window to activate it. Other open windows with an AL project need a reload too.`,
                RELOAD_WINDOW);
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
     * Install the latest version from the configured channel (install command), then let the
     * companions install theirs.
     */
    async installLatestVersion(): Promise<void> {
        if (this.requireALExtension(true)) {
            const latestVersion = await this.resolveVersionForCommand();
            if (latestVersion) {
                await this.install(latestVersion, { reason: 'install command', interactive: true });
            }
        }
        // The companions do not need the AL extension
        for (const companion of this.companions) {
            try {
                await companion.installLatest();
            } catch (error) {
                log.error('Install command of an update companion failed:', error);
            }
        }
    }

    /**
     * Manually check for updates (check updates command), then let the companions check theirs.
     * Ignores a skipped version.
     */
    async checkUpdatesManually(): Promise<void> {
        if (this.requireALExtension(true)) {
            await this.checkAnalyzersManually();
        }
        // The companions do not need the AL extension
        await this.runCompanionChecks({ periodic: false, manual: true });
    }

    private async checkAnalyzersManually(): Promise<void> {
        try {
            const latestVersion = await this.resolveVersionForCommand();
            if (!latestVersion) {
                return;
            }
            await this.versionManager.setLastCheckTime();

            const currentVersion = this.versionManager.getInstalledALCopsVersionFromManifest();
            if (currentVersion === latestVersion) {
                showTimedMessage(`ALCops is up to date (v${currentVersion})`);
                return;
            }

            await this.promptForUpdate(latestVersion, { manual: true });
        } catch (error) {
            void vscode.window.showErrorMessage(`Failed to check for updates: ${formatError(error)}`);
        }
    }

    /** Run the companions' update checks one after the other; a failing companion is logged. */
    private async runCompanionChecks(opts: { periodic: boolean; manual: boolean }): Promise<void> {
        for (const companion of this.companions) {
            try {
                await companion.checkForUpdates(opts);
            } catch (error) {
                log.error('Update check of an update companion failed:', error);
            }
        }
    }

    /**
     * Perform all startup checks: clean up replaced files, a legacy pending install,
     * reinstallation, and auto-updates.
     * Any install result (installed or busy) ends the chain; only a failed install falls through.
     */
    async performStartupChecks(): Promise<void> {
        try {
            if (!this.requireALExtension(false)) {
                // Only the companions' update check (they do not need the AL extension)
                await this.performUpdateCheck({ periodic: false });
                return;
            }

            const analyzerPath = getAnalyzersPath();
            if (analyzerPath) {
                cleanupAsideFolders(analyzerPath);
            }

            // A handled pending install or reinstall ends the analyzers' chain, not the companions' check
            if (await this.handleLegacyPendingUpdate() || await this.ensureValidInstallation()) {
                await this.runCompanionChecks({ periodic: false, manual: false });
                return;
            }

            await this.performUpdateCheck({ periodic: false });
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
            void vscode.window.showInformationMessage(AL_EXTENSION_REQUIRED);
        } else {
            log.info('AL extension is not installed. Skipping ALCops startup checks.');
        }
        return false;
    }

    /**
     * Resolve the latest version from the configured channel
     */
    private async resolveTargetVersion(): Promise<string | null> {
        return queryLatestVersion(getUpdateSettings().channel);
    }

    /**
     * Shared preamble of the commands (after the AL extension check): resolve the latest version.
     */
    private async resolveVersionForCommand(): Promise<string | null> {
        const latestVersion = await this.resolveTargetVersion();
        if (!latestVersion) {
            void vscode.window.showErrorMessage('Could not determine latest ALCops version');
        }
        return latestVersion;
    }

    /**
     * Install the version that an older extension version deferred to the next startup
     * (`pendingUpdate`/`pendingVersion` in the manifest). One attempt only: the fields are
     * removed afterwards whatever the result.
     * @returns true if the install was handled (installed or busy), so the startup chain stops;
     *          false if there was nothing to do or the install failed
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

        try {
            const result = await this.install(pendingVersion, { reason: 'legacy pending installation', interactive: false });
            return result !== null;
        } finally {
            clearLegacyPendingUpdate(analyzerPath);
        }
    }

    /**
     * Handle reinstallation if needed (e.g., AL extension was updated, files are missing)
     * @returns true if the reinstall was handled (installed or busy), so the
     *          startup chain stops; false if there was nothing to do or the install failed
     */
    private async ensureValidInstallation(): Promise<boolean> {
        const reinstallCheck = this.versionManager.needsReinstallation();
        if (!reinstallCheck.needed) {
            return false;
        }

        const reason = reinstallCheck.reason ?? 'installation invalid';
        const version = reinstallCheck.suggestedVersion
            ?? this.versionManager.getInstalledALCopsVersionFromManifest()
            ?? await this.resolveTargetVersion();
        if (!version) {
            log.error(`Could not determine version to install (${reason})`);
            return false;
        }

        const outcome = await this.install(version, { reason, interactive: false });
        return outcome !== null;
    }

    /**
     * Perform the automatic update check, honouring the update settings, then the companions'
     * checks on the same claimed slot. A skipped version is never offered or auto-installed.
     */
    private async performUpdateCheck(opts: { periodic: boolean }): Promise<void> {
        // Without the AL extension only the companions are checked
        const checkAnalyzers = !!getALExtension();
        if (!checkAnalyzers && this.companions.length === 0) {
            log.debug('AL extension is not installed. Skipping the update check.');
            return;
        }
        if (getUpdateSettings().mode === 'manual' || !this.versionManager.shouldCheckForUpdates()) {
            return;
        }

        // Claim the check slot before querying, so other windows that share the check time
        // skip this round. A failed query then waits a full interval.
        await this.versionManager.setLastCheckTime();

        if (checkAnalyzers) {
            try {
                await this.checkAnalyzersUpdate(opts);
            } catch (error) {
                log.error('Error during the ALCops update check:', error);
            }
        }
        await this.runCompanionChecks({ periodic: opts.periodic, manual: false });
    }

    /** The analyzers' part of {@link performUpdateCheck}. */
    private async checkAnalyzersUpdate(opts: { periodic: boolean }): Promise<void> {
        const latestVersion = await this.resolveTargetVersion();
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
        const message = formatUpdateMessage('ALCops', currentVersion, version);

        let result: UpdatePromptChoice;
        this.openPrompts++;
        try {
            result = await showUpdatePrompt(message);
        } finally {
            this.openPrompts--;
        }
        if (result && !this.versionManager.isNewVersionAvailable(version)) {
            // The prompt can stay open for a long time; meanwhile the version may have been installed.
            log.debug(`ALCops v${version} is already installed. Ignoring the update prompt choice.`);
            return;
        }
        if (result === 'install') {
            const reason = opts.manual ? 'manual update check' : 'update notification';
            await this.install(version, { reason, interactive: true });
        } else if (result === 'skip') {
            await this.versionManager.setSkippedVersion(version);
            showTimedMessage(`ALCops v${version} will be skipped. Use "Check for Updates" to install it later.`);
        }
    }

    dispose(): void {
        this.disposed = true;
        this.scheduler?.dispose();
        this.scheduler = undefined;
        this._onDidInstallAnalyzers.dispose();
    }
}
