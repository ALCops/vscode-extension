import * as vscode from 'vscode';
import { readManifest, verifyAnalyzerInstallation, type ALCopsManifest } from './manifest-manager.js';
import { getALExtension, getAnalyzersPath, type ExtensionPackageJson } from './al-extension-handler.js';
import { log } from './logger.js';
import { getUpdateSettings } from './settings.js';

const LAST_UPDATE_CHECK_KEY = 'alcops.lastUpdateCheck';
const SKIPPED_VERSION_KEY = 'alcops.skippedVersion';
const SKIPPED_MCP_VERSION_KEY = 'alcops.mcp.skippedVersion';

export class VersionManager {
    constructor(private context: vscode.ExtensionContext) { }

    /**
     * Get the timestamp of the last update check
     */
    getLastCheckTime(): number | undefined {
        return this.context.globalState.get<number>(LAST_UPDATE_CHECK_KEY);
    }

    /**
     * Set the timestamp of the last update check to now
     */
    async setLastCheckTime(): Promise<void> {
        await this.context.globalState.update(LAST_UPDATE_CHECK_KEY, Date.now());
    }

    /**
     * Get the version the user chose to skip in the automatic update check
     */
    getSkippedVersion(): string | undefined {
        return this.context.globalState.get<string>(SKIPPED_VERSION_KEY);
    }

    /**
     * Remember a version the automatic update check should no longer offer.
     * Only that exact version is skipped; newer releases are offered again.
     */
    async setSkippedVersion(version: string): Promise<void> {
        await this.context.globalState.update(SKIPPED_VERSION_KEY, version);
    }

    /**
     * Forget the skipped version (e.g. after the user installed it anyway)
     */
    async clearSkippedVersion(): Promise<void> {
        await this.context.globalState.update(SKIPPED_VERSION_KEY, undefined);
    }

    /**
     * Get the ALCops MCP server version the user chose to skip in the automatic update check
     */
    getSkippedMcpVersion(): string | undefined {
        return this.context.globalState.get<string>(SKIPPED_MCP_VERSION_KEY);
    }

    /**
     * Remember an ALCops MCP server version the automatic update check should no longer offer
     */
    async setSkippedMcpVersion(version: string): Promise<void> {
        await this.context.globalState.update(SKIPPED_MCP_VERSION_KEY, version);
    }

    /**
     * Forget the skipped ALCops MCP server version
     */
    async clearSkippedMcpVersion(): Promise<void> {
        await this.context.globalState.update(SKIPPED_MCP_VERSION_KEY, undefined);
    }

    /**
     * Check if we should perform an update check based on `alcops.updates.checkInterval`
     */
    shouldCheckForUpdates(): boolean {
        const checkIntervalMs = getUpdateSettings().checkIntervalHours * 60 * 60 * 1000;
        const lastCheck = this.getLastCheckTime();

        if (lastCheck === undefined) {
            return true; // Never checked before
        }

        return Date.now() - lastCheck >= checkIntervalMs;
    }

    /**
     * Check if a new version is available (different from installed version in manifest)
     */
    isNewVersionAvailable(latestVersion: string): boolean {
        const installedVersion = this.getInstalledALCopsVersionFromManifest();
        return !installedVersion || installedVersion !== latestVersion;
    }

    /**
     * Check if the AL extension has been updated since the last installation
     */
    hasALExtensionChanged(currentExtension: vscode.Extension<unknown>): boolean {
        const manifestVersion = this.getALExtensionVersionFromManifest();
        const currentVersion = (currentExtension.packageJSON as ExtensionPackageJson).version;

        // Extension changed if there's no manifest or version differs
        return !manifestVersion || manifestVersion !== currentVersion;
    }

    /**
     * Generic helper to read and extract a value from the manifest
     * Handles AL extension lookup, manifest reading, and error handling
     * @private
     */
    private readManifestValue<T>(extractor: (manifest: ALCopsManifest) => T | undefined): T | null {
        try {
            const targetPath = getAnalyzersPath();
            if (!targetPath) {
                return null;
            }

            const manifest = readManifest(targetPath);
            if (!manifest) {
                return null;
            }

            return extractor(manifest) || null;
        } catch (error) {
            log.warn(`Failed to read manifest value: ${String(error)}`);
            return null;
        }
    }

    /**
     * Get the installed ALCops version from the manifest file
     * This reads from the manifest in the AL extension's Analyzers folder
     */
    getInstalledALCopsVersionFromManifest(): string | null {
        // A legacy placeholder manifest (written for a pending update) carries 'unknown': not a version
        return this.readManifestValue(m => (m.alcopsVersion === 'unknown' ? undefined : m.alcopsVersion));
    }

    /**
     * Get the AL extension version from the manifest
     * This returns what version of AL extension was present when ALCops was installed
     */
    getALExtensionVersionFromManifest(): string | null {
        return this.readManifestValue(m => m.alExtensionVersion);
    }

    /**
     * Check if ALCops installation is missing or needs reinstallation
     * This includes checking for AL extension changes or missing files
     */
    needsReinstallation(): { needed: boolean; reason?: string; suggestedVersion?: string } {
        const alExtension = getALExtension();

        if (!alExtension) {
            return { needed: false, reason: 'AL extension not installed' };
        }

        // Check if AL extension has changed
        if (this.hasALExtensionChanged(alExtension)) {
            const previousVersion = this.getInstalledALCopsVersionFromManifest();
            return {
                needed: true,
                reason: 'AL extension has been updated',
                suggestedVersion: previousVersion || undefined
            };
        }

        // Check if manifest exists
        const installedVersion = this.getInstalledALCopsVersionFromManifest();
        if (!installedVersion) {
            return {
                needed: true,
                reason: 'No ALCops installation found'
            };
        }

        // Files listed in the manifest can be missing, e.g. after a failed rollback left the
        // old file only in the aside folder. Reinstall the same version.
        const analyzerPath = getAnalyzersPath();
        if (analyzerPath && verifyAnalyzerInstallation(analyzerPath).missingFiles.length > 0) {
            return {
                needed: true,
                reason: 'Analyzer files are missing',
                suggestedVersion: installedVersion
            };
        }

        return { needed: false };
    }
}
