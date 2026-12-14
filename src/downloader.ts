import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { unzipSync } from 'fflate';
import { getTargetFrameworkFromAssembly } from './dotnet-parser.js';
import { readManifest, writeManifest, createManifest } from './manifest-manager.js';
import { stageAndReplaceFiles, cleanupAsideFolders, type StagingResult } from './file-staging.js';
import { getALExtension, type ExtensionPackageJson } from './al-extension-handler.js';
import { resolveAnalyzersDir, getAnalyzersDirCandidates, CODE_ANALYSIS_DLL } from './analyzers-layout.js';
import { downloadToFile, MAX_PACKAGE_BYTES } from './http.js';
import {
    PACKAGE_NAME, assertValidPackageVersion, fetchPackageHash, getPackageDownloadUrl, nugetHeaders, verifyPackageHash,
} from './nuget.js';
import { withInstallLock } from './install-lock.js';
import { log } from './logger.js';

/** The most entries a package may have. */
export const MAX_ZIP_ENTRIES = 1000;

/** The largest total uncompressed size of all entries of a package. */
export const MAX_ZIP_TOTAL_BYTES = 200 * 1024 * 1024;

/**
 * Result of an install. Errors are thrown, not returned.
 * - `installed`: `reloadRequired` is true when the AL Language extension was active: its
 *   language server keeps the old analyzers loaded until the window is reloaded.
 * - `cancelled`: the download was cancelled through the signal; nothing was changed.
 * - `locked`: another process (another VS Code window) holds the install lock; nothing was
 *   downloaded or changed. `holderPid` is the pid in the lock file, when it could be read.
 */
export type InstallOutcome =
    | { kind: 'installed'; version: string; reloadRequired: boolean }
    | { kind: 'cancelled'; version: string }
    | { kind: 'locked'; version: string; holderPid?: number };

/** The steps of an install, in order. Only `downloading` can be cancelled. */
export type InstallStep = 'downloading' | 'extracting' | 'installing';

/** Progress of an install. The byte counts are only set while downloading. */
export interface InstallProgress {
    step: InstallStep;
    bytesReceived?: number;
    /** Undefined when the server sent no usable `content-length`. */
    totalBytes?: number;
}

/** Options of {@link downloadALCopsAnalyzers}. */
export interface DownloadOptions {
    /** Aborting it cancels the download. Ignored once the download has finished. */
    signal?: AbortSignal;
    onProgress?: (progress: InstallProgress) => void;
}

/**
 * Download, verify and install the given ALCops version into the AL extension's analyzers folder.
 * Everything after the local checks runs while holding the cross-process install lock
 * ({@link withInstallLock}), so no request is made and no progress is reported before the lock
 * is taken. When another window holds it, nothing happens and the outcome is `locked`.
 */
export async function downloadALCopsAnalyzers(version: string, opts: DownloadOptions = {}): Promise<InstallOutcome> {
    assertValidPackageVersion(version);

    // Everything that can fail locally is checked before any network request
    const alExtension = getALExtension();
    if (!alExtension) {
        throw new Error('AL extension (ms-dynamics-smb.al) is not installed');
    }

    const targetPath = resolveAnalyzersDir(alExtension.extensionPath);
    if (!targetPath) {
        const probed = getAnalyzersDirCandidates(alExtension.extensionPath).join(', ');
        throw new Error(`Could not locate ${CODE_ANALYSIS_DLL} in the AL extension. Probed: ${probed}`);
    }

    const locked = await withInstallLock(targetPath, () => installWithLock(version, opts, alExtension, targetPath));
    if (!locked.acquired) {
        const holder = locked.holder ? `pid ${locked.holder.pid}` : 'unknown process';
        log.info(`Not installing ALCops v${version}: another process (${holder}) holds the install lock.`);
        return { kind: 'locked', version, holderPid: locked.holder?.pid };
    }
    return locked.result;
}

/** The install itself; only called while holding the install lock. */
async function installWithLock(
    version: string,
    opts: DownloadOptions,
    alExtension: NonNullable<ReturnType<typeof getALExtension>>,
    targetPath: string
): Promise<InstallOutcome> {
    let tempDir: string | null = null;

    try {
        // The lib folder to install is chosen from the AL extension's target framework
        const targetFramework = await getTargetFramework(targetPath);

        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-temp-'));
        const packagePath = path.join(tempDir, `${PACKAGE_NAME}.nupkg`);

        opts.onProgress?.({ step: 'downloading' });
        const expectedHash = await fetchPackageHash(version);
        const result = await downloadToFile(getPackageDownloadUrl(version), packagePath, {
            headers: nugetHeaders(),
            signal: opts.signal,
            onProgress: (bytesReceived, totalBytes) => opts.onProgress?.({ step: 'downloading', bytesReceived, totalBytes }),
            // A body larger than the published size can never match the hash
            maxBytes: expectedHash.size !== undefined ? Math.min(expectedHash.size, MAX_PACKAGE_BYTES) : MAX_PACKAGE_BYTES,
        });
        // Also covers a cancel that arrives between the end of the download and this check.
        // After this point a cancel request is ignored: the remaining steps are short and
        // staging rolls back on failure. The finally block removes the temp directory.
        if (result === 'cancelled' || opts.signal?.aborted) {
            return { kind: 'cancelled', version };
        }

        // Nothing from the package is read before its hash matches the one NuGet publishes
        await verifyPackageHash(packagePath, expectedHash, version);

        opts.onProgress?.({ step: 'extracting' });
        const sourceLibPath = extractLibFolder(packagePath, path.join(tempDir, 'extracted'), targetFramework);

        opts.onProgress?.({ step: 'installing' });
        // Files of the previous install that the new package no longer ships are moved aside too
        const previousFiles = readManifest(targetPath)?.files ?? [];
        const newFiles = fs.readdirSync(sourceLibPath);
        const staleFiles = previousFiles.filter(file => !newFiles.includes(file));

        // The new manifest has no (legacy) pending update fields
        const manifest = createManifest(version, (alExtension.packageJSON as ExtensionPackageJson).version, targetFramework, sourceLibPath);

        // Rename the old files aside, copy the new ones in, then write the manifest.
        // Any failure, including the manifest write, rolls the files back.
        const stagingResult = stageAndReplaceFiles(sourceLibPath, targetPath, {
            staleFiles,
            commit: () => writeManifest(targetPath, manifest),
        });
        if (!stagingResult.success) {
            throw new Error(formatStagingError(stagingResult));
        }

        // Only sweeps aside folders older than the age threshold and legacy `.backup-*` folders;
        // the folder this install just created normally stays until a later start
        cleanupAsideFolders(targetPath);
        return { kind: 'installed', version, reloadRequired: alExtension.isActive };
    } finally {
        if (tempDir && fs.existsSync(tempDir)) {
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            } catch (err) {
                log.warn(`Failed to clean up temp directory: ${String(err)}`);
            }
        }
    }
}

const LOCK_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * The error message for failed staging, with a hint when a file was in use. Exported for unit tests.
 */
export function formatStagingError(result: StagingResult): string {
    const message = result.reason ?? 'Failed to stage and replace files';
    if (result.errorCode && LOCK_ERROR_CODES.has(result.errorCode)) {
        return `${message}. A file is in use by another process. Reload the window (and other windows with an AL project) and try again.`;
    }
    return message;
}

/**
 * True when a zip entry name is safe to extract under `extractDir`: not empty, no NUL or `:`,
 * not absolute (no drive letter, no leading `/` or `\`), no `.` or `..` segment (split on both
 * `/` and `\`), and it resolves inside `extractDir`.
 */
export function isSafeZipEntryPath(name: string, extractDir: string): boolean {
    if (name.length === 0 || name.includes('\0') || name.includes(':')) {
        return false;
    }
    if (path.isAbsolute(name) || /^[A-Za-z]:/.test(name) || name.startsWith('/') || name.startsWith('\\')) {
        return false;
    }
    if (name.split(/[/\\]/).some(segment => segment === '.' || segment === '..')) {
        return false;
    }
    const root = path.resolve(extractDir);
    return path.resolve(root, name).startsWith(root + path.sep);
}

/** The folder and file of a `lib/<folder>/<file>` entry (exactly one segment after the folder), else null. */
function parseLibEntry(name: string): { folder: string; file: string } | null {
    const match = /^lib\/([^/\\]+)\/([^/\\]+)$/.exec(name);
    return match ? { folder: match[1], file: match[2] } : null;
}

/**
 * Extract the files of the lib folder that matches `targetFramework` into `extractDir` and
 * return the path of the extracted folder (`<extractDir>/lib/<folder>`).
 *
 * The whole package is checked first, without decompressing anything: too many entries, a too
 * large total size, or any unsafe entry name ({@link isSafeZipEntryPath}) rejects the package
 * and nothing is written. Then only the `lib/<folder>/<file>` entries of the chosen folder are
 * extracted; everything else in the package is ignored.
 */
export function extractLibFolder(zipPath: string, extractDir: string, targetFramework: string): string {
    const data = new Uint8Array(fs.readFileSync(zipPath));

    // Pass 1: list the entries; the filter returns false, so nothing is decompressed
    const entries: Array<{ name: string; originalSize: number }> = [];
    unzipSync(data, {
        filter: (file) => {
            if (entries.length >= MAX_ZIP_ENTRIES) {
                throw new Error(`Refusing package with more than ${MAX_ZIP_ENTRIES} entries`);
            }
            entries.push({ name: file.name, originalSize: file.originalSize });
            return false;
        },
    });

    let totalBytes = 0;
    for (const entry of entries) {
        if (!isSafeZipEntryPath(entry.name, extractDir)) {
            throw new Error(`Refusing package with an unsafe entry name: ${JSON.stringify(entry.name)}`);
        }
        totalBytes += entry.originalSize;
    }
    if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
        throw new Error(`Refusing package larger than ${MAX_ZIP_TOTAL_BYTES} bytes uncompressed`);
    }

    const folders = [...new Set(entries.map(entry => parseLibEntry(entry.name)?.folder).filter((folder): folder is string => folder !== undefined))];
    const libFolder = findMatchingLibFolder(folders, targetFramework);
    if (!libFolder) {
        throw new Error(`No matching lib folder found for target framework: ${targetFramework}`);
    }

    // Pass 2: decompress only the files directly in the chosen lib folder
    const files = unzipSync(data, { filter: (file) => parseLibEntry(file.name)?.folder === libFolder });
    const libPath = path.join(extractDir, 'lib', libFolder);
    fs.mkdirSync(libPath, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        const entry = parseLibEntry(name);
        if (entry?.folder !== libFolder) {
            continue;
        }
        fs.writeFileSync(path.join(libPath, entry.file), content);
    }
    return libPath;
}

/**
 * Extract the target framework from the Microsoft.Dynamics.Nav.CodeAnalysis.dll file
 */
async function getTargetFramework(dllPath: string): Promise<string> {
    const dllFile = path.join(dllPath, CODE_ANALYSIS_DLL);

    if (!fs.existsSync(dllFile)) {
        throw new Error(`DLL file not found: ${dllFile}`);
    }

    const frameworkName = await getTargetFrameworkFromAssembly(dllFile);
    if (!frameworkName) {
        throw new Error(`Could not determine target framework from: ${dllFile}`);
    }
    return frameworkName;
}

/**
 * Find the lib folder (from the folder names of the package's `lib/`) that matches the target framework
 */
export function findMatchingLibFolder(folders: string[], targetFramework: string): string | null {
    // Direct match first
    if (folders.includes(targetFramework)) {
        return targetFramework;
    }

    // Try to find a compatible folder (for backward/forward compatibility)
    // E.g., if target is net8.0, try net8.0, net7.0, net6.0, etc., then netstandard versions
    if (targetFramework.startsWith('net') && !targetFramework.startsWith('netstandard')) {
        const version = parseInt(targetFramework.replace('net', ''));

        // Try higher versions first
        for (let v = version + 5; v >= 6; v--) {
            const candidate = `net${v}.0`;
            if (folders.includes(candidate)) {
                return candidate;
            }
        }

        // Try netstandard as fallback
        if (folders.includes('netstandard2.1')) {
            return 'netstandard2.1';
        }
    }

    // netstandard fallback: accept a higher minor version (e.g., netstandard2.1 for netstandard2.0)
    if (targetFramework.startsWith('netstandard')) {
        const match = targetFramework.match(/^netstandard(\d+)\.(\d+)$/);
        if (match) {
            const major = parseInt(match[1]);
            const minor = parseInt(match[2]);
            let bestCandidate: string | null = null;
            let bestMinor = Infinity;

            for (const folder of folders) {
                const fm = folder.match(/^netstandard(\d+)\.(\d+)$/);
                if (!fm) { continue; }
                const fMajor = parseInt(fm[1]);
                const fMinor = parseInt(fm[2]);
                if (fMajor === major && fMinor > minor && fMinor < bestMinor) {
                    bestMinor = fMinor;
                    bestCandidate = folder;
                }
            }

            if (bestCandidate) {
                return bestCandidate;
            }
        }
    }

    return null;
}
