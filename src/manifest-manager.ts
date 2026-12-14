import * as fs from 'fs';
import * as path from 'path';
import { formatError } from './utils.js';
import { log } from './logger.js';
import { isValidPackageVersion } from './nuget.js';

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
 * True for a plain file name directly in a folder: not empty, not `.` or `..`, and without a
 * path separator (`/` or `\` on every platform), drive colon or NUL.
 */
export function isPlainFileName(name: string): boolean {
    return name.length > 0
        && name !== '.'
        && name !== '..'
        && !/[/\\:\0]/.test(name)
        && path.basename(name) === name;
}

/** The result of {@link parseManifest}: the manifest, or the reason it is invalid. */
export type ManifestParseResult =
    | { manifest: ALCopsManifest; error?: undefined }
    | { manifest: null; error: string };

/** The placeholder older versions wrote when the installed version was not known. */
export const LEGACY_UNKNOWN_VERSION = 'unknown';

const REQUIRED_STRING_FIELDS = ['alcopsVersion', 'alExtensionVersion', 'downloadedAt', 'targetFramework'] as const;

/**
 * Validate parsed manifest JSON. All five fields are required with the right types,
 * `alcopsVersion` must be a valid package version or the legacy placeholder `'unknown'`, every
 * `files` entry must be a plain file name ({@link isPlainFileName}), and the legacy
 * `pendingUpdate`/`pendingVersion` must be a boolean/string when present. Returns a new
 * object with only the known keys.
 */
export function parseManifest(value: unknown): ManifestParseResult {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { manifest: null, error: 'the manifest is not an object' };
    }
    const raw = value as Record<string, unknown>;
    for (const field of REQUIRED_STRING_FIELDS) {
        if (typeof raw[field] !== 'string') {
            return { manifest: null, error: `${field} is not a string` };
        }
    }
    // A version that cannot be installed would be suggested for a reinstall at every startup
    if (raw.alcopsVersion !== LEGACY_UNKNOWN_VERSION && !isValidPackageVersion(raw.alcopsVersion as string)) {
        return { manifest: null, error: 'alcopsVersion is not a valid version' };
    }
    const files = raw.files;
    if (!Array.isArray(files)) {
        return { manifest: null, error: 'files is not an array' };
    }
    const fileNames: string[] = [];
    for (let i = 0; i < files.length; i++) {
        const file: unknown = files[i];
        if (typeof file !== 'string' || !isPlainFileName(file)) {
            return { manifest: null, error: `files[${i}] is not a plain file name` };
        }
        fileNames.push(file);
    }
    if ('pendingUpdate' in raw && typeof raw.pendingUpdate !== 'boolean') {
        return { manifest: null, error: 'pendingUpdate is not a boolean' };
    }
    if ('pendingVersion' in raw && typeof raw.pendingVersion !== 'string') {
        return { manifest: null, error: 'pendingVersion is not a string' };
    }

    const manifest: ALCopsManifest = {
        alcopsVersion: raw.alcopsVersion as string,
        alExtensionVersion: raw.alExtensionVersion as string,
        downloadedAt: raw.downloadedAt as string,
        targetFramework: raw.targetFramework as string,
        files: fileNames,
    };
    if ('pendingUpdate' in raw) {
        manifest.pendingUpdate = raw.pendingUpdate as boolean;
    }
    if ('pendingVersion' in raw) {
        manifest.pendingVersion = raw.pendingVersion as string;
    }
    return { manifest };
}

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
 * Read the manifest file from the Analyzers folder. Returns null (with a warning in the log)
 * when it is missing, unreadable or invalid ({@link parseManifest}).
 */
export function readManifest(targetPath: string): ALCopsManifest | null {
    try {
        const manifestPath = path.join(targetPath, MANIFEST_FILE_NAME);

        if (!fs.existsSync(manifestPath)) {
            return null;
        }

        const data = fs.readFileSync(manifestPath, 'utf-8');
        const result = parseManifest(JSON.parse(data));
        if (!result.manifest) {
            log.warn(`Ignoring invalid manifest: ${result.error}`);
            return null;
        }
        return result.manifest;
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

        const missingFiles = manifest.files.filter(file => !fs.existsSync(path.join(targetPath, file)));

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
 * An invalid version is ignored (null, with a warning in the log) and the pending fields are
 * removed, so it is attempted only once like every other legacy pending update.
 */
export function getLegacyPendingUpdate(targetPath: string): string | null {
    try {
        const manifest = readManifest(targetPath);
        if (manifest?.pendingUpdate && manifest.pendingVersion) {
            if (!isValidPackageVersion(manifest.pendingVersion)) {
                log.warn(`Ignoring the legacy pending update: invalid version "${manifest.pendingVersion}"`);
                clearLegacyPendingUpdate(targetPath);
                return null;
            }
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
