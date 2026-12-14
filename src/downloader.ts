import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as zlib from 'zlib';
import { unzipSync } from 'fflate';
import * as vscode from 'vscode';
import { compare, prerelease, valid } from 'semver';
import { getTargetFrameworkFromAssembly } from './dotnet-parser.js';
import { readManifest, writeManifest, createManifest } from './manifest-manager.js';
import { stageAndReplaceFiles, cleanupAsideFolders, type StagingResult } from './file-staging.js';
import { getALExtension, type ExtensionPackageJson } from './al-extension-handler.js';
import { resolveAnalyzersDir, getAnalyzersDirCandidates, CODE_ANALYSIS_DLL } from './analyzers-layout.js';
import { formatError } from './utils.js';
import { log } from './logger.js';

const PACKAGE_NAME = 'ALCops.Analyzers';

function getUserAgent(): string {
    const extension = vscode.extensions.getExtension('arthurvdv.alcops');
    // packageJSON is typed `any` by VS Code. The User-Agent logic is deliberately left untouched (see AGENTS.md).
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
    const version = extension?.packageJSON?.version ?? '0.0.0';
    return `NuGet VS VSIX/${version} (Node.js ${process.version}; ${os.type()} ${os.release()})`;
}

class InstallationMutex {
    private isLocked = false;
    private queue: Array<() => void> = [];

    async withLock<T>(fn: () => Promise<T>): Promise<T> {
        if (this.isLocked) {
            await new Promise<void>((resolve) => this.queue.push(resolve));
        }
        this.isLocked = true;
        try {
            return await fn();
        } finally {
            const next = this.queue.shift();
            if (next) { next(); } else { this.isLocked = false; }
        }
    }
}

const installationMutex = new InstallationMutex();

/**
 * Query the latest version from NuGet based on the specified release channel
 *
 * Channel behavior:
 * - stable: Only versions without pre-release suffix (e.g., 1.0.0)
 * - beta: Stable + beta versions (e.g., 1.0.0, 1.0.0-beta.1)
 * - alpha: All versions including alpha pre-releases
 */
export async function queryLatestVersion(channel: 'stable' | 'beta' | 'alpha'): Promise<string | null> {
    try {
        const registrationVersions = await queryNuGetRegistration(PACKAGE_NAME);

        const filtered = registrationVersions
            .filter(v => v.listed)
            .filter(v => valid(v.version) !== null)
            .filter(v => {
                const pre = prerelease(v.version);
                switch (channel) {
                    case 'stable': return pre === null;
                    case 'beta': return pre === null || !pre.includes('alpha');
                    case 'alpha': return true;
                    default: return false;
                }
            });

        if (filtered.length === 0) {
            return null;
        }

        return filtered.sort((a, b) => compare(a.version, b.version)).at(-1)!.version;
    } catch (error) {
        log.error('Error querying NuGet for latest version:', error);
        return null;
    }
}

function httpsGetWithRedirects(
    url: string,
    callback: (response: http.IncomingMessage) => void,
    onError: (err: Error) => void,
    signal?: AbortSignal
): void {
    https.get(url, { headers: { 'User-Agent': getUserAgent() }, signal }, (response) => {
        if (response.statusCode === 301 || response.statusCode === 302) {
            const redirectUrl = response.headers.location;
            if (redirectUrl) { httpsGetWithRedirects(redirectUrl, callback, onError, signal); return; }
        }
        callback(response);
    }).on('error', onError);
}

export interface RegistrationVersion {
    version: string;
    listed: boolean;
    packageContent: string;
}

interface RegistrationCatalogEntry {
    version: string;
    listed?: boolean;
}

interface RegistrationLeaf {
    catalogEntry: RegistrationCatalogEntry;
    packageContent: string;
}

interface RegistrationPage {
    '@id': string;
    items?: RegistrationLeaf[];
}

export interface RegistrationIndex {
    items: RegistrationPage[];
}

/**
 * Fetches a URL and returns parsed JSON, handling gzip decompression when the
 * server responds with `Content-Encoding: gzip`. Used for NuGet V3 Registration
 * API requests which are always gzip-compressed in the `-gz-semver2` hive.
 */
function fetchJsonWithGzip<T>(url: string): Promise<T> {
    return new Promise((resolve, reject) => {
        httpsGetWithRedirects(url, (response) => {
            if (response.statusCode !== 200) {
                reject(new Error(`HTTP ${response.statusCode} for ${url}`));
                return;
            }

            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => { chunks.push(chunk); });
            response.on('end', () => {
                try {
                    const buffer = Buffer.concat(chunks);
                    const isGzip = response.headers['content-encoding'] === 'gzip';
                    const text = isGzip ? zlib.gunzipSync(buffer).toString('utf-8') : buffer.toString('utf-8');
                    resolve(JSON.parse(text) as T);
                } catch (error) {
                    reject(new Error(`Failed to parse response from ${url}: ${formatError(error)}`));
                }
            });
        }, reject);
    });
}

/**
 * Parses a NuGet V3 Registration index response into a flat list of versions.
 * Handles the nested page/leaf/catalogEntry structure. All pages must have their
 * items inlined (external pages should be resolved before calling this function).
 */
export function parseRegistrationIndex(json: RegistrationIndex): RegistrationVersion[] {
    const versions: RegistrationVersion[] = [];
    for (const page of json.items) {
        if (page.items) {
            for (const leaf of page.items) {
                versions.push({
                    version: leaf.catalogEntry.version,
                    listed: leaf.catalogEntry.listed ?? true,
                    packageContent: leaf.packageContent,
                });
            }
        }
    }
    return versions;
}

/**
 * Queries the NuGet V3 Registration API for package versions with metadata.
 *
 * Uses the `registration5-gz-semver2` hive which includes SemVer 2.0.0 packages
 * and provides listing status per version. The response is gzip-compressed.
 *
 * For packages with <128 versions, all page data is inlined in the index response.
 * For packages with 128+ versions, pages are external references that must be
 * fetched separately. External pages are fetched in parallel.
 */
export async function queryNuGetRegistration(packageId: string): Promise<RegistrationVersion[]> {
    const registrationUrl = `https://api.nuget.org/v3/registration5-gz-semver2/${packageId.toLowerCase()}/index.json`;
    const index = await fetchJsonWithGzip<RegistrationIndex>(registrationUrl);

    const externalPages = index.items.filter(page => !page.items);
    if (externalPages.length > 0) {
        const fetched = await Promise.all(
            externalPages.map(page => fetchJsonWithGzip<RegistrationPage>(page['@id']))
        );
        for (let i = 0; i < externalPages.length; i++) {
            externalPages[i].items = fetched[i].items;
        }
    }

    return parseRegistrationIndex(index);
}

/**
 * Result of an install. Errors are thrown, not returned.
 * - `installed`: `reloadRequired` is true when the AL Language extension was active: its
 *   language server keeps the old analyzers loaded until the window is reloaded.
 * - `cancelled`: the download was cancelled through the signal; nothing was changed.
 */
export type InstallOutcome =
    | { kind: 'installed'; version: string; reloadRequired: boolean }
    | { kind: 'cancelled'; version: string };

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

export async function downloadALCopsAnalyzers(version: string, opts: DownloadOptions = {}): Promise<InstallOutcome> {
    // Use mutex to ensure only one installation at a time - prevents race conditions
    return installationMutex.withLock(() => downloadALCopsAnalyzersInternal(version, opts));
}

/**
 * Internal implementation (wrapped by mutex)
 */
async function downloadALCopsAnalyzersInternal(version: string, opts: DownloadOptions): Promise<InstallOutcome> {
    const lowerPackageName = PACKAGE_NAME.toLowerCase();
    const lowerVersion = version.toLowerCase();
    const downloadUrl = `https://api.nuget.org/v3-flatcontainer/${lowerPackageName}/${lowerVersion}/${lowerPackageName}.${lowerVersion}.nupkg`;
    let tempDir: string | null = null;

    try {
        const alExtension = getALExtension();
        if (!alExtension) {
            throw new Error('AL extension (ms-dynamics-smb.al) is not installed');
        }

        const targetPath = resolveAnalyzersDir(alExtension.extensionPath);
        if (!targetPath) {
            const probed = getAnalyzersDirCandidates(alExtension.extensionPath).join(', ');
            throw new Error(`Could not locate ${CODE_ANALYSIS_DLL} in the AL extension. Probed: ${probed}`);
        }

        // Download and extract to a temp directory
        tempDir = path.join(os.tmpdir(), `alcops-temp-${Date.now()}`);
        fs.mkdirSync(tempDir, { recursive: true });

        const packagePath = path.join(tempDir, `${PACKAGE_NAME}.nupkg`);
        opts.onProgress?.({ step: 'downloading' });
        const result = await downloadFile(downloadUrl, packagePath, {
            signal: opts.signal,
            onProgress: (bytesReceived, totalBytes) => opts.onProgress?.({ step: 'downloading', bytesReceived, totalBytes }),
        });
        // Also covers a cancel that arrives between the end of the download and this check.
        // After this point a cancel request is ignored: the remaining steps are short and
        // staging rolls back on failure. The finally block removes the temp directory.
        if (result === 'cancelled' || opts.signal?.aborted) {
            return { kind: 'cancelled', version };
        }

        opts.onProgress?.({ step: 'extracting' });
        const extractTempPath = path.join(tempDir, 'extracted');
        fs.mkdirSync(extractTempPath, { recursive: true });
        await extractZip(packagePath, extractTempPath);

        opts.onProgress?.({ step: 'installing' });
        // Resolve which lib folder to use based on the AL extension's target framework
        const targetFramework = await getTargetFramework(targetPath);
        const libFolderName = findMatchingLibFolder(extractTempPath, targetFramework);

        if (!libFolderName) {
            throw new Error(`No matching lib folder found for target framework: ${targetFramework}`);
        }

        const sourceLibPath = path.join(extractTempPath, 'lib', libFolderName);
        if (!fs.existsSync(sourceLibPath)) {
            throw new Error(`Source lib folder not found: ${sourceLibPath}`);
        }

        // Files of the previous install that the new package no longer ships are moved aside too
        const previousFiles = readManifest(targetPath)?.files;
        const newFiles = fs.readdirSync(sourceLibPath);
        const staleFiles = Array.isArray(previousFiles) ? previousFiles.filter(file => !newFiles.includes(file)) : [];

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

/** Options of {@link downloadFile}. */
export interface DownloadFileOptions {
    /** Aborting it cancels the download and removes the partial file. */
    signal?: AbortSignal;
    /** Called for every received chunk. `totalBytes` is undefined without a usable `content-length`. */
    onProgress?: (bytesReceived: number, totalBytes: number | undefined) => void;
}

/**
 * Download a file from a URL. Exported for unit tests.
 *
 * Resolves `'cancelled'` when the signal is aborted (before or during the download), and
 * rejects on any other failure. In both cases the promise settles only after the partial
 * file has been removed.
 */
export function downloadFile(url: string, filePath: string, opts: DownloadFileOptions = {}): Promise<'completed' | 'cancelled'> {
    const { signal, onProgress } = opts;
    if (signal?.aborted) {
        return Promise.resolve('cancelled');
    }

    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(filePath);
        let activeResponse: http.IncomingMessage | undefined;
        // One cancel can surface several times (our abort listener, the request's AbortError,
        // an error on the response); only the first one settles the promise.
        let settled = false;

        const settle = (): boolean => {
            if (settled) {
                return false;
            }
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            return true;
        };

        const fail = (err: Error): void => {
            if (!settle()) {
                return;
            }
            // Cancellation is detected through the signal, never through the error. Read it now:
            // a cancel during the cleanup below must not turn a real failure into a cancel.
            const cancelled = signal?.aborted === true;
            activeResponse?.unpipe(file);
            activeResponse?.destroy();
            // Remove the file only once the stream has closed (an open handle blocks the delete on Windows).
            const removeFile = (): void => fs.rm(filePath, { force: true }, () => {
                if (cancelled) {
                    resolve('cancelled');
                } else {
                    reject(err);
                }
            });
            if (file.closed) {
                removeFile();
            } else {
                file.once('close', removeFile);
                file.destroy();
            }
        };

        // Settles the promise even when the request callback never fires
        const onAbort = (): void => fail(new Error('Download cancelled'));
        signal?.addEventListener('abort', onAbort, { once: true });

        file.on('error', fail);

        httpsGetWithRedirects(url, (response) => {
            if (settled) {
                response.destroy();
                return;
            }
            activeResponse = response;
            if (response.statusCode !== 200) {
                fail(new Error(`Failed to download file. Status: ${response.statusCode}`));
                return;
            }

            const contentLength = Number(response.headers['content-length']);
            const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined;
            let bytesReceived = 0;
            response.on('data', (chunk: Buffer) => {
                bytesReceived += chunk.length;
                onProgress?.(bytesReceived, totalBytes);
            });
            response.on('error', fail);
            file.on('finish', () => file.close(() => {
                if (settle()) {
                    resolve('completed');
                }
            }));
            response.pipe(file);
        }, fail, signal);
    });
}

/**
 * Extract a zip file to a directory
 */
function extractZip(zipPath: string, extractPath: string): Promise<void> {
    // The Promise constructor rejects with whatever the executor throws,
    // so errors from fs and fflate propagate unchanged.
    return new Promise((resolve) => {
        const data = fs.readFileSync(zipPath);
        const entries = unzipSync(new Uint8Array(data));
        for (const [entryPath, content] of Object.entries(entries)) {
            const destPath = path.join(extractPath, entryPath);
            if (entryPath.endsWith('/')) {
                fs.mkdirSync(destPath, { recursive: true });
            } else {
                fs.mkdirSync(path.dirname(destPath), { recursive: true });
                fs.writeFileSync(destPath, content);
            }
        }
        resolve();
    });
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
 * Find the matching lib folder that corresponds to the target framework
 */
export function findMatchingLibFolder(extractedPackagePath: string, targetFramework: string): string | null {
    const libPath = path.join(extractedPackagePath, 'lib');

    if (!fs.existsSync(libPath)) {
        return null;
    }

    const folders = fs.readdirSync(libPath);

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
