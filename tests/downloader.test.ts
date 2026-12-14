import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as zlib from 'node:zlib';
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
    downloadALCopsAnalyzers, downloadFile, findMatchingLibFolder, formatStagingError, parseRegistrationIndex, queryNuGetRegistration,
} from '../src/downloader.js';
import type { InstallProgress, RegistrationIndex } from '../src/downloader.js';
import { MANIFEST_FILE_NAME } from '../src/manifest-manager.js';

describe('findMatchingLibFolder', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-test-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function createLibFolders(...folders: string[]): void {
        const libPath = path.join(tempDir, 'lib');
        fs.mkdirSync(libPath, { recursive: true });
        for (const folder of folders) {
            fs.mkdirSync(path.join(libPath, folder), { recursive: true });
        }
    }

    it('returns null when lib folder does not exist', () => {
        expect(findMatchingLibFolder(tempDir, 'net8.0')).toBeNull();
    });

    it('returns direct match when available', () => {
        createLibFolders('net8.0', 'netstandard2.1');
        expect(findMatchingLibFolder(tempDir, 'net8.0')).toBe('net8.0');
    });

    it('returns direct match for netstandard when available', () => {
        createLibFolders('netstandard2.0', 'netstandard2.1');
        expect(findMatchingLibFolder(tempDir, 'netstandard2.0')).toBe('netstandard2.0');
    });

    it('falls back to netstandard2.1 when target is netstandard2.0', () => {
        createLibFolders('netstandard2.1', 'net8.0');
        expect(findMatchingLibFolder(tempDir, 'netstandard2.0')).toBe('netstandard2.1');
    });

    it('picks the lowest higher netstandard minor version', () => {
        createLibFolders('netstandard2.1', 'netstandard2.3');
        expect(findMatchingLibFolder(tempDir, 'netstandard2.0')).toBe('netstandard2.1');
    });

    it('does not match a lower netstandard minor version', () => {
        createLibFolders('netstandard2.0');
        expect(findMatchingLibFolder(tempDir, 'netstandard2.1')).toBeNull();
    });

    it('does not match a different netstandard major version', () => {
        createLibFolders('netstandard3.0');
        expect(findMatchingLibFolder(tempDir, 'netstandard2.0')).toBeNull();
    });

    it('returns null for netstandard target when only net* folders exist', () => {
        createLibFolders('net8.0');
        expect(findMatchingLibFolder(tempDir, 'netstandard2.0')).toBeNull();
    });

    it('falls back to lower net* version for net targets', () => {
        createLibFolders('net8.0');
        expect(findMatchingLibFolder(tempDir, 'net9.0')).toBe('net8.0');
    });

    it('falls back to netstandard2.1 for net targets when no net* match', () => {
        createLibFolders('netstandard2.1');
        expect(findMatchingLibFolder(tempDir, 'net8.0')).toBe('netstandard2.1');
    });
});

function makeRegistrationIndex(
    leaves: Array<{ version: string; listed?: boolean; packageContent?: string }>
): RegistrationIndex {
    return {
        items: [{
            '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/index.json#page/0',
            items: leaves.map(l => ({
                catalogEntry: {
                    version: l.version,
                    listed: l.listed,
                },
                packageContent: l.packageContent ??
                    `https://api.nuget.org/v3-flatcontainer/test/${l.version.toLowerCase()}/test.${l.version.toLowerCase()}.nupkg`,
            })),
        }],
    };
}

describe('parseRegistrationIndex', () => {
    it('extracts versions from inlined page items', () => {
        const index = makeRegistrationIndex([
            { version: '1.0.0', listed: true },
            { version: '2.0.0', listed: true },
        ]);
        const result = parseRegistrationIndex(index);
        expect(result).toHaveLength(2);
        expect(result[0].version).toBe('1.0.0');
        expect(result[1].version).toBe('2.0.0');
    });

    it('preserves listing status', () => {
        const index = makeRegistrationIndex([
            { version: '1.0.0', listed: true },
            { version: '1.1.0-alpha.1', listed: false },
        ]);
        const result = parseRegistrationIndex(index);
        expect(result[0].listed).toBe(true);
        expect(result[1].listed).toBe(false);
    });

    it('defaults listed to true when undefined', () => {
        const index = makeRegistrationIndex([
            { version: '1.0.0', listed: undefined },
        ]);
        const result = parseRegistrationIndex(index);
        expect(result[0].listed).toBe(true);
    });

    it('extracts packageContent URLs', () => {
        const url = 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg';
        const index = makeRegistrationIndex([
            { version: '1.0.0', listed: true, packageContent: url },
        ]);
        const result = parseRegistrationIndex(index);
        expect(result[0].packageContent).toBe(url);
    });

    it('skips pages without inlined items', () => {
        const index: RegistrationIndex = {
            items: [
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/0',
                },
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/1',
                    items: [{
                        catalogEntry: { version: '2.0.0', listed: true },
                        packageContent: 'https://example.com/test.2.0.0.nupkg',
                    }],
                },
            ],
        };
        const result = parseRegistrationIndex(index);
        expect(result).toHaveLength(1);
        expect(result[0].version).toBe('2.0.0');
    });

    it('handles multiple pages with inlined items', () => {
        const index: RegistrationIndex = {
            items: [
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/0',
                    items: [
                        { catalogEntry: { version: '1.0.0', listed: true }, packageContent: 'https://example.com/1' },
                    ],
                },
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/1',
                    items: [
                        { catalogEntry: { version: '2.0.0', listed: false }, packageContent: 'https://example.com/2' },
                    ],
                },
            ],
        };
        const result = parseRegistrationIndex(index);
        expect(result).toHaveLength(2);
        expect(result[0].version).toBe('1.0.0');
        expect(result[1].version).toBe('2.0.0');
    });

    it('returns empty array for empty index', () => {
        const index: RegistrationIndex = { items: [] };
        expect(parseRegistrationIndex(index)).toEqual([]);
    });
});

/**
 * Creates a mock HTTP response emitter that emits the given JSON body,
 * optionally gzip-compressed, as a stream.
 */
function createMockResponse(
    body: unknown,
    options: { gzip?: boolean; statusCode?: number } = {}
): EventEmitter & { statusCode: number; headers: Record<string, string> } {
    const response = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
    };
    response.statusCode = options.statusCode ?? 200;
    const json = JSON.stringify(body);
    const useGzip = options.gzip ?? true;
    response.headers = useGzip ? { 'content-encoding': 'gzip' } : {};

    // Emit data on next tick so the caller can attach listeners first
    process.nextTick(() => {
        const buf = Buffer.from(json, 'utf-8');
        response.emit('data', useGzip ? zlib.gzipSync(buf) : buf);
        response.emit('end');
    });

    return response;
}

describe('queryNuGetRegistration', () => {
    afterEach(() => {
        mockHttpsGet.mockReset();
    });

    it('returns versions from a fully-inlined index', async () => {
        const indexBody: RegistrationIndex = {
            items: [{
                '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/index.json#page/0',
                items: [
                    {
                        catalogEntry: { version: '1.0.0', listed: true },
                        packageContent: 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg',
                    },
                    {
                        catalogEntry: { version: '2.0.0', listed: false },
                        packageContent: 'https://api.nuget.org/v3-flatcontainer/test/2.0.0/test.2.0.0.nupkg',
                    },
                ],
            }],
        };

        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: unknown) => {
            (cb as (r: unknown) => void)(createMockResponse(indexBody));
            const req = new EventEmitter();
            return Object.assign(req, { on: vi.fn().mockReturnThis() });
        });

        const result = await queryNuGetRegistration('Test');
        expect(result).toHaveLength(2);
        expect(result[0]).toEqual({
            version: '1.0.0', listed: true,
            packageContent: 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg',
        });
        expect(result[1].listed).toBe(false);
    });

    it('fetches external pages and merges results', async () => {
        const indexBody = {
            items: [
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/1.0.0/1.9.9.json',
                    count: 1,
                    lower: '1.0.0',
                    upper: '1.9.9',
                    // No items — external page
                },
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/2.0.0/2.9.9.json',
                    count: 1,
                    lower: '2.0.0',
                    upper: '2.9.9',
                    // No items — external page
                },
            ],
        };

        const page0Body = {
            '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/1.0.0/1.9.9.json',
            items: [{
                catalogEntry: { version: '1.0.0', listed: true },
                packageContent: 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg',
            }],
        };

        const page1Body = {
            '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/2.0.0/2.9.9.json',
            items: [{
                catalogEntry: { version: '2.0.0', listed: true },
                packageContent: 'https://api.nuget.org/v3-flatcontainer/test/2.0.0/test.2.0.0.nupkg',
            }],
        };

        const responses: Record<string, unknown> = {
            'https://api.nuget.org/v3/registration5-gz-semver2/test/index.json': indexBody,
            'https://api.nuget.org/v3/registration5-gz-semver2/test/page/1.0.0/1.9.9.json': page0Body,
            'https://api.nuget.org/v3/registration5-gz-semver2/test/page/2.0.0/2.9.9.json': page1Body,
        };

        mockHttpsGet.mockImplementation((url: unknown, _opts: unknown, cb: unknown) => {
            const body = responses[url as string];
            if (!body) {
                throw new Error(`Unexpected URL: ${url}`);
            }
            (cb as (r: unknown) => void)(createMockResponse(body));
            const req = new EventEmitter();
            return Object.assign(req, { on: vi.fn().mockReturnThis() });
        });

        const result = await queryNuGetRegistration('Test');
        expect(result).toHaveLength(2);
        expect(result[0].version).toBe('1.0.0');
        expect(result[1].version).toBe('2.0.0');
    });

    it('handles mix of inlined and external pages', async () => {
        const indexBody = {
            items: [
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/index.json#page/0',
                    items: [{
                        catalogEntry: { version: '1.0.0', listed: true },
                        packageContent: 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg',
                    }],
                },
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/2.0.0/2.9.9.json',
                    count: 1,
                    lower: '2.0.0',
                    upper: '2.9.9',
                },
            ],
        };

        const externalPageBody = {
            items: [{
                catalogEntry: { version: '2.0.0', listed: false },
                packageContent: 'https://api.nuget.org/v3-flatcontainer/test/2.0.0/test.2.0.0.nupkg',
            }],
        };

        const responses: Record<string, unknown> = {
            'https://api.nuget.org/v3/registration5-gz-semver2/test/index.json': indexBody,
            'https://api.nuget.org/v3/registration5-gz-semver2/test/page/2.0.0/2.9.9.json': externalPageBody,
        };

        mockHttpsGet.mockImplementation((url: unknown, _opts: unknown, cb: unknown) => {
            const body = responses[url as string];
            if (!body) {
                throw new Error(`Unexpected URL: ${url}`);
            }
            (cb as (r: unknown) => void)(createMockResponse(body));
            const req = new EventEmitter();
            return Object.assign(req, { on: vi.fn().mockReturnThis() });
        });

        const result = await queryNuGetRegistration('Test');
        expect(result).toHaveLength(2);
        expect(result[0]).toEqual({
            version: '1.0.0', listed: true,
            packageContent: 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg',
        });
        expect(result[1]).toEqual({
            version: '2.0.0', listed: false,
            packageContent: 'https://api.nuget.org/v3-flatcontainer/test/2.0.0/test.2.0.0.nupkg',
        });
    });

    it('lowercases the package ID in the registration URL', async () => {
        const indexBody: RegistrationIndex = {
            items: [{
                '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/mypackage/index.json#page/0',
                items: [{
                    catalogEntry: { version: '1.0.0', listed: true },
                    packageContent: 'https://api.nuget.org/v3-flatcontainer/mypackage/1.0.0/mypackage.1.0.0.nupkg',
                }],
            }],
        };

        let capturedUrl = '';
        mockHttpsGet.mockImplementation((url: unknown, _opts: unknown, cb: unknown) => {
            capturedUrl = url as string;
            (cb as (r: unknown) => void)(createMockResponse(indexBody));
            const req = new EventEmitter();
            return Object.assign(req, { on: vi.fn().mockReturnThis() });
        });

        await queryNuGetRegistration('MyPackage');
        expect(capturedUrl).toBe('https://api.nuget.org/v3/registration5-gz-semver2/mypackage/index.json');
    });

    it('rejects when index fetch returns non-200 status', async () => {
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: unknown) => {
            (cb as (r: unknown) => void)(createMockResponse({}, { statusCode: 404, gzip: false }));
            const req = new EventEmitter();
            return Object.assign(req, { on: vi.fn().mockReturnThis() });
        });

        await expect(queryNuGetRegistration('nonexistent')).rejects.toThrow('HTTP 404');
    });

    it('sends NuGet VS VSIX User-Agent header with version and OS info', async () => {
        const indexBody: RegistrationIndex = {
            items: [{
                '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/index.json#page/0',
                items: [{
                    catalogEntry: { version: '1.0.0', listed: true },
                    packageContent: 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg',
                }],
            }],
        };

        let capturedOpts: Record<string, unknown> = {};
        mockHttpsGet.mockImplementation((_url: unknown, opts: unknown, cb: unknown) => {
            capturedOpts = opts as Record<string, unknown>;
            (cb as (r: unknown) => void)(createMockResponse(indexBody));
            const req = new EventEmitter();
            return Object.assign(req, { on: vi.fn().mockReturnThis() });
        });

        await queryNuGetRegistration('Test');
        const headers = capturedOpts.headers as Record<string, string>;
        expect(headers['User-Agent']).toMatch(/^NuGet VS VSIX\/\d+\.\d+\.\d+\S* \(Node\.js v\d+\.\d+\.\d+; /);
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

type FakeResponse = PassThrough & { statusCode: number; headers: Record<string, string> };

/** A response stream: `pipe` and `data` work, the test writes the body. */
function createStreamResponse(statusCode = 200, headers: Record<string, string> = {}): FakeResponse {
    return Object.assign(new PassThrough(), { statusCode, headers });
}

/** A request: errors are emitted by the test; the real one is destroyed through the signal. */
function createFakeRequest(): EventEmitter & { destroy: ReturnType<typeof vi.fn> } {
    return Object.assign(new EventEmitter(), { destroy: vi.fn() });
}

type HttpsGetCallback = (response: FakeResponse) => void;

/** The signal passed in the options of the n-th `https.get` call. */
function signalOfCall(index: number): unknown {
    return (mockHttpsGet.mock.calls[index][1] as { signal?: AbortSignal }).signal;
}

describe('downloadFile', () => {
    let tempDir: string;
    let filePath: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-download-test-'));
        filePath = path.join(tempDir, 'package.nupkg');
    });

    afterEach(() => {
        mockHttpsGet.mockReset();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    /** Respond with a 200 stream; `writeBody` writes (part of) the body after the callback attached its listeners. */
    function respondWith(headers: Record<string, string>, writeBody: (response: FakeResponse) => void): void {
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            const response = createStreamResponse(200, headers);
            cb(response);
            writeBody(response);
            return createFakeRequest();
        });
    }

    it('writes the file and reports the progress per chunk', async () => {
        respondWith({ 'content-length': '6' }, (response) => {
            response.write(Buffer.from('abc'));
            response.end(Buffer.from('def'));
        });
        const onProgress = vi.fn();

        const result = await downloadFile('https://example.com/p.nupkg', filePath, { onProgress });

        expect(result).toBe('completed');
        expect(onProgress.mock.calls).toEqual([[3, 6], [6, 6]]);
        expect(fs.readFileSync(filePath, 'utf-8')).toBe('abcdef');
    });

    it('reports an unknown total size without a content-length', async () => {
        respondWith({}, (response) => response.end(Buffer.from('abc')));
        const onProgress = vi.fn();

        await downloadFile('https://example.com/p.nupkg', filePath, { onProgress });

        expect(onProgress.mock.calls).toEqual([[3, undefined]]);
    });

    it('cancels mid-download and removes the partial file', async () => {
        const controller = new AbortController();
        respondWith({ 'content-length': '6' }, (response) => response.write(Buffer.from('abc')));

        const result = await downloadFile('https://example.com/p.nupkg', filePath, {
            signal: controller.signal,
            onProgress: () => controller.abort(),
        });

        expect(result).toBe('cancelled');
        expect(fs.existsSync(filePath)).toBe(false);
        expect(signalOfCall(0)).toBe(controller.signal);
    });

    it('returns cancelled without a request when the signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();

        const result = await downloadFile('https://example.com/p.nupkg', filePath, { signal: controller.signal });

        expect(result).toBe('cancelled');
        expect(mockHttpsGet).not.toHaveBeenCalled();
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('rejects on a request error and removes the file', async () => {
        const request = createFakeRequest();
        mockHttpsGet.mockReturnValue(request);

        const download = downloadFile('https://example.com/p.nupkg', filePath, { signal: new AbortController().signal });
        request.emit('error', new Error('socket hang up'));

        await expect(download).rejects.toThrow('socket hang up');
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('rejects on a non-200 status', async () => {
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            cb(createStreamResponse(404));
            return createFakeRequest();
        });

        await expect(downloadFile('https://example.com/p.nupkg', filePath)).rejects.toThrow('Status: 404');
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('still rejects a failure when the user cancels during its cleanup', async () => {
        const controller = new AbortController();
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            cb(createStreamResponse(404));
            return createFakeRequest();
        });

        // The 404 starts the cleanup synchronously; the file is removed asynchronously afterwards
        const download = downloadFile('https://example.com/p.nupkg', filePath, { signal: controller.signal });
        controller.abort();

        await expect(download).rejects.toThrow('Status: 404');
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('passes the signal to every request of a redirect', async () => {
        const controller = new AbortController();
        mockHttpsGet.mockImplementation((url: string, _opts: unknown, cb: HttpsGetCallback) => {
            if (url === 'https://example.com/p.nupkg') {
                cb(createStreamResponse(302, { location: 'https://cdn.example.com/p.nupkg' }));
            } else {
                const response = createStreamResponse(200);
                cb(response);
                response.end(Buffer.from('abc'));
            }
            return createFakeRequest();
        });

        const result = await downloadFile('https://example.com/p.nupkg', filePath, { signal: controller.signal });

        expect(result).toBe('completed');
        expect(mockHttpsGet).toHaveBeenCalledTimes(2);
        expect(mockHttpsGet.mock.calls[1][0]).toBe('https://cdn.example.com/p.nupkg');
        expect(signalOfCall(0)).toBe(controller.signal);
        expect(signalOfCall(1)).toBe(controller.signal);
        expect(fs.readFileSync(filePath, 'utf-8')).toBe('abc');
    });
});

describe('downloadALCopsAnalyzers', () => {
    const fixtureDll = path.join(__dirname, 'fixtures', 'compiler-net80', 'Microsoft.Dynamics.Nav.CodeAnalysis.dll');
    let tempDir: string;
    let binDir: string;
    let nupkg: Buffer;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-orchestration-test-'));
        binDir = path.join(tempDir, 'al', 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        fs.copyFileSync(fixtureDll, path.join(binDir, 'Microsoft.Dynamics.Nav.CodeAnalysis.dll'));
        alMocks.alExtension = { extensionPath: path.join(tempDir, 'al'), packageJSON: { version: '18.0.0' }, isActive: false };
        nupkg = Buffer.from(zipSync({ 'lib/net8.0/ALCops.dll': new TextEncoder().encode('analyzer') }));
    });

    afterEach(() => {
        mockHttpsGet.mockReset();
        alMocks.alExtension = null;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function alcopsTempDirs(): string[] {
        return fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('alcops-temp-'));
    }

    it('reports the steps in order and installs the analyzers', async () => {
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            const response = createStreamResponse(200, { 'content-length': String(nupkg.length) });
            cb(response);
            response.end(nupkg);
            return createFakeRequest();
        });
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
    });

    it('cancels during the download without changing the analyzers folder', async () => {
        const tempDirsBefore = alcopsTempDirs();
        const controller = new AbortController();
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            const response = createStreamResponse(200, { 'content-length': String(nupkg.length) });
            cb(response);
            response.write(nupkg.subarray(0, 10));
            return createFakeRequest();
        });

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
});
