import * as fs from 'fs';
import * as path from 'path';
import { formatError } from './utils.js';
import { log } from './logger.js';

/**
 * Represents the manifest metadata for ALCops analyzer installation
 */
export interface ALCopsManifest {
    alcopsVersion: string;
    alExtensionVersion: string;
    downloadedAt: string;
    targetFramework: string;
    files: string[];
    /**
     * @deprecated Written by versions before rename-aside replacement (#97) to install on the next
     * startup. Still read once at startup ({@link getLegacyPendingUpdate}), never written.
     */
    pendingUpdate?: boolean;
    /** @deprecated See {@link ALCopsManifest.pendingUpdate}. */
    pendingVersion?: string;
}

export const MANIFEST_FILE_NAME = '.alcops-manifest.json';

/**
 * Write the manifest file to the Analyzers folder. Writes a temp file and renames it over the
 * manifest, so a failed write (e.g. a full disk) leaves the previous manifest intact.
 */
export function writeManifest(
    targetPath: string,
    manifest: ALCopsManifest
): void {
    const manifestPath = path.join(targetPath, MANIFEST_FILE_NAME);
    const tempPath = `${manifestPath}.tmp`;
    try {
        fs.writeFileSync(tempPath, JSON.stringify(manifest, null, 2));
        fs.renameSync(tempPath, manifestPath);
    } catch (error) {
        try {
            fs.rmSync(tempPath, { force: true });
        } catch {
            // Best effort; the original error matters
        }
        throw new Error(`Failed to write manifest file: ${formatError(error)}`);
    }
}

/**
 * Read the manifest file from the Analyzers folder
 */
export function readManifest(targetPath: string): ALCopsManifest | null {
    try {
        const manifestPath = path.join(targetPath, MANIFEST_FILE_NAME);

        if (!fs.existsSync(manifestPath)) {
            return null;
        }

        const data = fs.readFileSync(manifestPath, 'utf-8');
        return JSON.parse(data) as ALCopsManifest;
    } catch (error) {
        log.warn(`Failed to read manifest file: ${formatError(error)}`);
        return null;
    }
}

/**
 * Result of verifying analyzer installation
 */
export interface VerificationResult {
    isValid: boolean;
    missingFiles: string[];
    reason?: string;
}

/**
 * Verify that every file listed in the manifest exists in the analyzers folder
 */
export function verifyAnalyzerInstallation(targetPath: string): VerificationResult {
    try {
        const manifest = readManifest(targetPath);

        if (!manifest) {
            return { isValid: false, missingFiles: [], reason: 'No manifest file found' };
        }

        const files = Array.isArray(manifest.files) ? manifest.files : [];
        const missingFiles = files.filter(file => !fs.existsSync(path.join(targetPath, file)));

        if (missingFiles.length > 0) {
            return { isValid: false, missingFiles, reason: `Missing ${missingFiles.length} file(s)` };
        }

        return { isValid: true, missingFiles: [] };
    } catch (error) {
        return { isValid: false, missingFiles: [], reason: `Verification error: ${formatError(error)}` };
    }
}

/**
 * Create a manifest from downloaded files (regular files only)
 */
export function createManifest(
    alcopsVersion: string,
    alExtensionVersion: string,
    targetFramework: string,
    sourceLibPath: string
): ALCopsManifest {
    const files = fs.readdirSync(sourceLibPath, { withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => entry.name);

    return {
        alcopsVersion,
        alExtensionVersion,
        downloadedAt: new Date().toISOString(),
        targetFramework,
        files,
    };
}

/**
 * The version a legacy manifest marked for installation on the next startup, if any.
 */
export function getLegacyPendingUpdate(targetPath: string): string | null {
    try {
        const manifest = readManifest(targetPath);
        if (manifest?.pendingUpdate && manifest.pendingVersion) {
            return manifest.pendingVersion;
        }
    } catch (error) {
        log.warn(`Failed to read the legacy pending update: ${formatError(error)}`);
    }
    return null;
}

/**
 * Remove the legacy pending update fields from the manifest. Does not write when they are absent.
 */
export function clearLegacyPendingUpdate(targetPath: string): void {
    try {
        const manifest = readManifest(targetPath);
        if (manifest && ('pendingUpdate' in manifest || 'pendingVersion' in manifest)) {
            delete manifest.pendingUpdate;
            delete manifest.pendingVersion;
            writeManifest(targetPath, manifest);
        }
    } catch (error) {
        log.warn(`Failed to clear the legacy pending update: ${formatError(error)}`);
    }
}
