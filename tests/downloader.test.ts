import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as zlib from 'node:zlib';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { zipSync } from 'fflate';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('vscode', () => ({
    extensions: {
        getExtension: () => ({ packageJSON: { version: '0.0.0-test' } }),
    },
}));

const mockHttpsGet = vi.fn();
vi.mock('https', () => ({
    get: (...args: unknown[]) => mockHttpsGet(...args),
}));

const alMocks = vi.hoisted(() => ({
    /** What `getALExtension()` returns; set by the downloadALCopsAnalyzers tests. */
    alExtension: null as { extensionPath: string; packageJSON: { version: string }; isActive: boolean } | null,
}));
vi.mock('../src/al-extension-handler.js', () => ({
    getALExtension: () => alMocks.alExtension,
}));

import {
    downloadALCopsAnalyzers, extractLibFolder, findMatchingLibFolder, formatStagingError, isSafeZipEntryPath, MAX_ZIP_ENTRIES,
} from '../src/downloader.js';
import type { InstallProgress } from '../src/downloader.js';
import { MANIFEST_FILE_NAME } from '../src/manifest-manager.js';
import { INSTALL_LOCK_FILE_NAME, STALE_LOCK_AGE_MS } from '../src/install-lock.js';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('findMatchingLibFolder', () => {
    it('returns null without lib folders', () => {
        expect(findMatchingLibFolder([], 'net8.0')).toBeNull();
    });

    it('returns direct match when available', () => {
        expect(findMatchingLibFolder(['net8.0', 'netstandard2.1'], 'net8.0')).toBe('net8.0');
    });

    it('returns direct match for netstandard when available', () => {
        expect(findMatchingLibFolder(['netstandard2.0', 'netstandard2.1'], 'netstandard2.0')).toBe('netstandard2.0');
    });

    it('falls back to netstandard2.1 when target is netstandard2.0', () => {
        expect(findMatchingLibFolder(['netstandard2.1', 'net8.0'], 'netstandard2.0')).toBe('netstandard2.1');
    });

    it('picks the lowest higher netstandard minor version', () => {
        expect(findMatchingLibFolder(['netstandard2.1', 'netstandard2.3'], 'netstandard2.0')).toBe('netstandard2.1');
    });

    it('does not match a lower netstandard minor version', () => {
        expect(findMatchingLibFolder(['netstandard2.0'], 'netstandard2.1')).toBeNull();
    });

    it('does not match a different netstandard major version', () => {
        expect(findMatchingLibFolder(['netstandard3.0'], 'netstandard2.0')).toBeNull();
    });

    it('returns null for netstandard target when only net* folders exist', () => {
        expect(findMatchingLibFolder(['net8.0'], 'netstandard2.0')).toBeNull();
    });

    it('falls back to lower net* version for net targets', () => {
        expect(findMatchingLibFolder(['net8.0'], 'net9.0')).toBe('net8.0');
    });

    it('falls back to netstandard2.1 for net targets when no net* match', () => {
        expect(findMatchingLibFolder(['netstandard2.1'], 'net8.0')).toBe('netstandard2.1');
    });
});

describe('formatStagingError', () => {
    const failed = { success: false, replacedCount: 0, failedFiles: ['A.dll'], reason: 'Failed to replace A.dll: boom' };

    it('adds a reload hint when a file is in use', () => {
        for (const errorCode of ['EPERM', 'EBUSY', 'EACCES']) {
            expect(formatStagingError({ ...failed, errorCode })).toBe(
                'Failed to replace A.dll: boom. A file is in use by another process. Reload the window (and other windows with an AL project) and try again.');
        }
    });

    it('keeps the reason for other errors', () => {
        expect(formatStagingError({ ...failed, errorCode: 'ENOSPC' })).toBe('Failed to replace A.dll: boom');
        expect(formatStagingError({ ...failed, reason: undefined })).toBe('Failed to stage and replace files');
    });
});

describe('isSafeZipEntryPath', () => {
    const root = path.join(os.tmpdir(), 'alcops-extract');

    it.each(['lib/net8.0/ALCops.dll', 'lib/net8.0/', '[Content_Types].xml', 'package/services/metadata/core-properties/x.psmdcp'])(
        'accepts %j', (name) => {
            expect(isSafeZipEntryPath(name, root)).toBe(true);
        });

    it.each([
        '', '../evil.dll', '/abs/evil.dll', '\\abs\\evil.dll', 'C:\\evil.dll', 'C:evil.dll', 'c:/evil.dll',
        'lib/net8.0/../../evil.dll', 'lib\\..\\..\\evil.dll', 'lib/./x.dll', '..', '.', 'lib/net8.0/x.dll\0.txt',
        'lib/net8.0/x.dll:stream',
    ])('rejects %j', (name) => {
        expect(isSafeZipEntryPath(name, root)).toBe(false);
    });
});

describe('extractLibFolder', () => {
    let tempDir: string;
    let zipPath: string;
    let extractDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-extract-test-'));
        zipPath = path.join(tempDir, 'p.nupkg');
        extractDir = path.join(tempDir, 'extracted');
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    /** All files under a directory, as `/`-separated relative paths. */
    function listFiles(dir: string): string[] {
        if (!fs.existsSync(dir)) {
            return [];
        }
        return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }))
            .filter(entry => entry.isFile())
            .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
            .sort();
    }

    function writeZip(entries: Record<string, Uint8Array>): void {
        fs.writeFileSync(zipPath, zipSync(entries));
    }

    it('extracts only the files directly in the matching lib folder', () => {
        writeZip({
            'lib/net8.0/ALCops.dll': encode('net8'),
            'lib/net8.0/ALCops.Common.dll': encode('common'),
            'lib/net8.0/sub/Nested.dll': encode('nested'),
            'lib/netstandard2.1/ALCops.dll': encode('ns21'),
            'tools/install.ps1': encode('script'),
            'ALCops.Analyzers.nuspec': encode('<nuspec/>'),
        });

        const libPath = extractLibFolder(zipPath, extractDir, 'net8.0');

        expect(libPath).toBe(path.join(extractDir, 'lib', 'net8.0'));
        expect(listFiles(extractDir)).toEqual(['lib/net8.0/ALCops.Common.dll', 'lib/net8.0/ALCops.dll']);
        expect(fs.readFileSync(path.join(libPath, 'ALCops.dll'), 'utf-8')).toBe('net8');
    });

    it('picks the fallback folder from the entry list', () => {
        writeZip({ 'lib/netstandard2.1/ALCops.dll': encode('ns21') });

        expect(extractLibFolder(zipPath, extractDir, 'net8.0')).toBe(path.join(extractDir, 'lib', 'netstandard2.1'));
        expect(listFiles(extractDir)).toEqual(['lib/netstandard2.1/ALCops.dll']);
    });

    it('throws without a matching lib folder and writes nothing', () => {
        writeZip({ 'lib/net8.0/ALCops.dll': encode('net8'), 'lib/net9.0/sub/x.dll': encode('x') });

        expect(() => extractLibFolder(zipPath, extractDir, 'netstandard2.0')).toThrow('No matching lib folder found for target framework: netstandard2.0');
        expect(listFiles(extractDir)).toEqual([]);
    });

    it.each(['../evil.dll', '/abs/evil.dll', 'C:\\evil.dll', 'lib/net8.0/../../evil.dll', 'lib/net8.0/..\\..\\evil.dll'])(
        'rejects the whole package with an unsafe entry %j and writes nothing', (name) => {
            writeZip({ 'lib/net8.0/ALCops.dll': encode('net8'), [name]: encode('evil') });

            expect(() => extractLibFolder(zipPath, extractDir, 'net8.0')).toThrow('Refusing package with an unsafe entry name');
            expect(fs.existsSync(extractDir)).toBe(false);
            expect(fs.readdirSync(tempDir)).toEqual(['p.nupkg']);
        });

    it('rejects a package with too many entries', () => {
        const entries: Record<string, Uint8Array> = {};
        for (let i = 0; i <= MAX_ZIP_ENTRIES; i++) {
            entries[`lib/net8.0/F${i}.dll`] = encode('x');
        }
        writeZip(entries);

        expect(() => extractLibFolder(zipPath, extractDir, 'net8.0')).toThrow(`Refusing package with more than ${MAX_ZIP_ENTRIES} entries`);
        expect(fs.existsSync(extractDir)).toBe(false);
    });

    it('rejects a package whose declared uncompressed size is too large', () => {
        const zip = Buffer.from(zipSync({ 'lib/net8.0/ALCops.dll': encode('net8') }, { level: 0 }));
        // Patch the uncompressed size in the central directory header (offset 24 of the 0x02014b50 record)
        const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
        zip.writeUInt32LE(0xF0000000, central + 24);
        fs.writeFileSync(zipPath, zip);

        expect(() => extractLibFolder(zipPath, extractDir, 'net8.0')).toThrow('Refusing package larger than');
        expect(fs.existsSync(extractDir)).toBe(false);
    });
});

type FakeResponse = PassThrough & { statusCode: number; headers: Record<string, string> };
type HttpsGetCallback = (response: FakeResponse) => void;

function createStreamResponse(statusCode = 200, headers: Record<string, string> = {}): FakeResponse {
    return Object.assign(new PassThrough(), { statusCode, headers });
}

function createFakeRequest(): EventEmitter {
    return Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() });
}

describe('downloadALCopsAnalyzers', () => {
    const fixtureDll = path.join(__dirname, 'fixtures', 'compiler-net80', 'Microsoft.Dynamics.Nav.CodeAnalysis.dll');
    const registrationUrl = 'https://api.nuget.org/v3/registration5-gz-semver2/alcops.analyzers/index.json';
    const catalogUrl = 'https://api.nuget.org/v3/catalog0/data/2026.01.01.00.00.00/alcops.analyzers.1.2.3.json';
    const downloadUrl = 'https://api.nuget.org/v3-flatcontainer/alcops.analyzers/1.2.3/alcops.analyzers.1.2.3.nupkg';
    let tempDir: string;
    let binDir: string;
    let nupkg: Buffer;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-orchestration-test-'));
        binDir = path.join(tempDir, 'al', 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        fs.copyFileSync(fixtureDll, path.join(binDir, 'Microsoft.Dynamics.Nav.CodeAnalysis.dll'));
        alMocks.alExtension = { extensionPath: path.join(tempDir, 'al'), packageJSON: { version: '18.0.0' }, isActive: false };
        nupkg = Buffer.from(zipSync({ 'lib/net8.0/ALCops.dll': encode('analyzer') }));
    });

    afterEach(() => {
        mockHttpsGet.mockReset();
        alMocks.alExtension = null;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function alcopsTempDirs(): string[] {
        return fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('alcops-temp-'));
    }

    /** Every file in the analyzers folder with its content. */
    function snapshotBin(): Record<string, string> {
        return Object.fromEntries(fs.readdirSync(binDir).sort().map(name => [name, fs.readFileSync(path.join(binDir, name), 'base64')]));
    }

    /**
     * Route `https.get` like nuget.org: the gzip registration index, the plain catalog leaf with the
     * hash of `published` (default: the served package), and the package stream (`writePackage`).
     */
    function serveNuGet(opts: {
        published?: Buffer;
        /** The catalog `packageSize`; defaults to the length of the served package. */
        packageSize?: number;
        writePackage?: (response: FakeResponse) => void;
    } = {}): void {
        const hash = crypto.createHash('sha512').update(opts.published ?? nupkg).digest('base64');
        const index = {
            items: [{
                '@id': `${registrationUrl}#page/0`,
                items: [{
                    catalogEntry: { '@id': catalogUrl, version: '1.2.3', listed: true },
                    packageContent: downloadUrl,
                }],
            }],
        };
        mockHttpsGet.mockImplementation((url: string, _opts: unknown, cb: HttpsGetCallback) => {
            if (url === registrationUrl) {
                const response = createStreamResponse(200, { 'content-encoding': 'gzip' });
                cb(response);
                response.end(zlib.gzipSync(Buffer.from(JSON.stringify(index))));
            } else if (url === catalogUrl) {
                const response = createStreamResponse(200);
                cb(response);
                response.end(Buffer.from(JSON.stringify({ packageHash: hash, packageHashAlgorithm: 'SHA512', packageSize: opts.packageSize ?? nupkg.length })));
            } else if (url === downloadUrl) {
                const response = createStreamResponse(200, { 'content-length': String(nupkg.length) });
                cb(response);
                (opts.writePackage ?? ((r) => r.end(nupkg)))(response);
            } else {
                throw new Error(`Unexpected URL: ${url}`);
            }
            return createFakeRequest();
        });
    }

    it('reports the steps in order and installs the analyzers', async () => {
        serveNuGet();
        const progress: InstallProgress[] = [];

        const outcome = await downloadALCopsAnalyzers('1.2.3', { onProgress: p => progress.push(p) });

        expect(outcome).toEqual({ kind: 'installed', version: '1.2.3', reloadRequired: false });
        const steps = progress.map(p => p.step).filter((step, i, all) => i === 0 || all[i - 1] !== step);
        expect(steps).toEqual(['downloading', 'extracting', 'installing']);
        expect(progress[0]).toEqual({ step: 'downloading' });
        expect(progress).toContainEqual({ step: 'downloading', bytesReceived: nupkg.length, totalBytes: nupkg.length });
        expect(fs.readFileSync(path.join(binDir, 'ALCops.dll'), 'utf-8')).toBe('analyzer');
        const manifest = JSON.parse(fs.readFileSync(path.join(binDir, MANIFEST_FILE_NAME), 'utf-8')) as Record<string, unknown>;
        expect(manifest).toMatchObject({ alcopsVersion: '1.2.3', alExtensionVersion: '18.0.0', targetFramework: 'net8.0', files: ['ALCops.dll'] });
        expect(mockHttpsGet.mock.calls.map(call => call[0] as string)).toEqual([registrationUrl, catalogUrl, downloadUrl]);
        for (const call of mockHttpsGet.mock.calls) {
            expect((call[1] as { headers: Record<string, string> }).headers['User-Agent']).toMatch(/^NuGet VS VSIX\/0\.0\.0-test \(Node\.js /);
        }
    });

    it('cancels during the download without changing the analyzers folder', async () => {
        const tempDirsBefore = alcopsTempDirs();
        const controller = new AbortController();
        serveNuGet({ writePackage: (response) => response.write(nupkg.subarray(0, 10)) });

        const outcome = await downloadALCopsAnalyzers('1.2.3', {
            signal: controller.signal,
            onProgress: (p) => {
                if (p.bytesReceived !== undefined) {
                    controller.abort();
                }
            },
        });

        expect(outcome).toEqual({ kind: 'cancelled', version: '1.2.3' });
        expect(fs.readdirSync(binDir)).toEqual(['Microsoft.Dynamics.Nav.CodeAnalysis.dll']);
        expect(alcopsTempDirs().filter(name => !tempDirsBefore.includes(name))).toEqual([]);
    });

    it('throws on an invalid version before any request', async () => {
        serveNuGet();

        await expect(downloadALCopsAnalyzers('1.2.3/../../x')).rejects.toThrow('Invalid ALCops version "1.2.3/../../x"');
        expect(mockHttpsGet).not.toHaveBeenCalled();
    });

    it('fails before any request without the AL extension', async () => {
        serveNuGet();
        alMocks.alExtension = null;

        await expect(downloadALCopsAnalyzers('1.2.3')).rejects.toThrow('AL extension (ms-dynamics-smb.al) is not installed');
        expect(mockHttpsGet).not.toHaveBeenCalled();
    });

    it('aborts on a hash mismatch without changing the analyzers folder', async () => {
        const tempDirsBefore = alcopsTempDirs();
        fs.writeFileSync(path.join(binDir, 'ALCops.dll'), 'old');
        fs.writeFileSync(path.join(binDir, MANIFEST_FILE_NAME), JSON.stringify({
            alcopsVersion: '1.0.0', alExtensionVersion: '18.0.0', downloadedAt: 'then', targetFramework: 'net8.0', files: ['ALCops.dll'],
        }));
        const before = snapshotBin();
        serveNuGet({ published: Buffer.from('the package NuGet published') });

        await expect(downloadALCopsAnalyzers('1.2.3')).rejects.toThrow(
            'Integrity check failed: the downloaded ALCops.Analyzers 1.2.3 package does not match the SHA-512 hash published by NuGet. Nothing was installed.');

        expect(snapshotBin()).toEqual(before);
        expect(alcopsTempDirs().filter(name => !tempDirsBefore.includes(name))).toEqual([]);
    });

    it('refuses a package larger than the size NuGet publishes without changing the analyzers folder', async () => {
        const tempDirsBefore = alcopsTempDirs();
        const before = snapshotBin();
        serveNuGet({ packageSize: nupkg.length - 1 });

        await expect(downloadALCopsAnalyzers('1.2.3')).rejects.toThrow(`larger than the limit of ${nupkg.length - 1} bytes`);

        expect(snapshotBin()).toEqual(before);
        expect(alcopsTempDirs().filter(name => !tempDirsBefore.includes(name))).toEqual([]);
    });

    it.each(['../evil.dll', '/abs/evil.dll', 'C:\\evil.dll', 'lib/net8.0/../../evil.dll'])(
        'refuses a package with the entry %j without changing the analyzers folder', async (name) => {
            const tempDirsBefore = alcopsTempDirs();
            nupkg = Buffer.from(zipSync({ 'lib/net8.0/ALCops.dll': encode('analyzer'), [name]: encode('evil') }));
            const before = snapshotBin();
            serveNuGet();

            await expect(downloadALCopsAnalyzers('1.2.3')).rejects.toThrow('Refusing package with an unsafe entry name');

            expect(snapshotBin()).toEqual(before);
            expect(fs.existsSync(path.join(os.tmpdir(), 'evil.dll'))).toBe(false);
            expect(fs.existsSync(path.join(tempDir, 'evil.dll'))).toBe(false);
            expect(alcopsTempDirs().filter(dir => !tempDirsBefore.includes(dir))).toEqual([]);
        });

    describe('install lock', () => {
        const lockPath = (): string => path.join(binDir, INSTALL_LOCK_FILE_NAME);

        it('returns locked without any request or progress while another process holds the lock', async () => {
            // The parent process (the test runner) is alive, so this lock is held as by another window
            const holder = { pid: process.ppid, startedAt: Date.now() };
            fs.writeFileSync(lockPath(), JSON.stringify(holder));
            const before = snapshotBin();
            serveNuGet();
            const progress: InstallProgress[] = [];

            const outcome = await downloadALCopsAnalyzers('1.2.3', { onProgress: p => progress.push(p) });

            expect(outcome).toEqual({ kind: 'locked', version: '1.2.3', holderPid: process.ppid });
            expect(mockHttpsGet).not.toHaveBeenCalled();
            expect(progress).toEqual([]);
            expect(snapshotBin()).toEqual(before);
        });

        it('releases the lock after a successful install', async () => {
            serveNuGet();

            const outcome = await downloadALCopsAnalyzers('1.2.3');

            expect(outcome.kind).toBe('installed');
            expect(fs.existsSync(lockPath())).toBe(false);
        });

        it('releases the lock after a failed install', async () => {
            serveNuGet({ published: Buffer.from('the package NuGet published') });

            await expect(downloadALCopsAnalyzers('1.2.3')).rejects.toThrow('Integrity check failed');

            expect(fs.existsSync(lockPath())).toBe(false);
        });

        it('takes over a stale lock and installs', async () => {
            fs.writeFileSync(lockPath(), JSON.stringify({ pid: process.ppid, startedAt: Date.now() - STALE_LOCK_AGE_MS - 60_000 }));
            serveNuGet();

            const outcome = await downloadALCopsAnalyzers('1.2.3');

            expect(outcome.kind).toBe('installed');
            expect(fs.readFileSync(path.join(binDir, 'ALCops.dll'), 'utf-8')).toBe('analyzer');
            expect(fs.existsSync(lockPath())).toBe(false);
        });
    });

    it('installs only the files of the matching lib folder', async () => {
        nupkg = Buffer.from(zipSync({
            'lib/net8.0/ALCops.dll': encode('analyzer'),
            'lib/net8.0/sub/Nested.dll': encode('nested'),
            'lib/netstandard2.1/Other.dll': encode('other'),
            'tools/x.dll': encode('tool'),
        }));
        serveNuGet();

        await downloadALCopsAnalyzers('1.2.3');

        expect(fs.readdirSync(binDir).sort()).toEqual([MANIFEST_FILE_NAME, 'ALCops.dll', 'Microsoft.Dynamics.Nav.CodeAnalysis.dll'].sort());
    });
});
