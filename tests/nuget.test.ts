import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as zlib from 'node:zlib';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('vscode', () => ({
    extensions: {
        getExtension: () => ({ packageJSON: { version: '0.0.0-test' } }),
    },
}));

// Keep the debug traces of every request out of the test output
vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockHttpsGet = vi.fn();
vi.mock('https', () => ({
    get: (...args: unknown[]) => mockHttpsGet(...args),
}));

import {
    assertValidPackageVersion, fetchPackageHash, queryLatestVersion, getPackageDownloadUrl, isValidPackageVersion, parseRegistrationIndex,
    queryNuGetRegistration, verifyPackageHash,
} from '../src/nuget.js';
import type { PackageHash, RegistrationIndex } from '../src/nuget.js';

const REGISTRATION_URL = 'https://api.nuget.org/v3/registration5-gz-semver2/alcops.analyzers/index.json';

function catalogUrl(version: string): string {
    return `https://api.nuget.org/v3/catalog0/data/2026.01.01.00.00.00/alcops.analyzers.${version}.json`;
}

function makeRegistrationIndex(
    leaves: Array<{ version: string; listed?: boolean; packageContent?: string }>
): RegistrationIndex {
    return {
        items: [{
            '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/index.json#page/0',
            items: leaves.map(l => ({
                catalogEntry: {
                    '@id': catalogUrl(l.version.toLowerCase()),
                    version: l.version,
                    listed: l.listed,
                },
                packageContent: l.packageContent ??
                    `https://api.nuget.org/v3-flatcontainer/test/${l.version.toLowerCase()}/test.${l.version.toLowerCase()}.nupkg`,
            })),
        }],
    };
}

/** A registration leaf as NuGet returns it. */
function leaf(version: string, listed = true): unknown {
    return {
        catalogEntry: { '@id': catalogUrl(version), version, listed },
        packageContent: `https://api.nuget.org/v3-flatcontainer/test/${version}/test.${version}.nupkg`,
    };
}

type MockResponse = EventEmitter & {
    statusCode: number;
    headers: Record<string, string>;
    resume: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
};

/**
 * Creates a mock HTTP response emitter that emits the given JSON body,
 * optionally gzip-compressed, as a stream.
 */
function createMockResponse(body: unknown, options: { gzip?: boolean; statusCode?: number } = {}): MockResponse {
    const response = Object.assign(new EventEmitter(), {
        statusCode: options.statusCode ?? 200,
        headers: {} as Record<string, string>,
        resume: vi.fn(),
        destroy: vi.fn(),
    });
    const useGzip = options.gzip ?? true;
    response.headers = useGzip ? { 'content-encoding': 'gzip' } : {};

    // Emit data on next tick so the caller can attach listeners first
    process.nextTick(() => {
        const buf = Buffer.from(JSON.stringify(body), 'utf-8');
        response.emit('data', useGzip ? zlib.gzipSync(buf) : buf);
        response.emit('end');
    });

    return response;
}

function createFakeRequest(): EventEmitter {
    return Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() });
}

/** Serve the given bodies by URL; registration bodies are gzip, catalog leaves plain JSON (as on nuget.org). */
function serve(responses: Record<string, unknown>): void {
    mockHttpsGet.mockImplementation((url: string, _opts: unknown, cb: (r: unknown) => void) => {
        if (!(url in responses)) {
            throw new Error(`Unexpected URL: ${url}`);
        }
        cb(createMockResponse(responses[url], { gzip: url.includes('/registration5-gz-semver2/') }));
        return createFakeRequest();
    });
}

afterEach(() => {
    mockHttpsGet.mockReset();
});

describe('isValidPackageVersion', () => {
    it.each(['1.0.0', '1.0.0-beta.1', '2.10.3-alpha.20260101'])('accepts %s', (version) => {
        expect(isValidPackageVersion(version)).toBe(true);
        expect(() => assertValidPackageVersion(version)).not.toThrow();
    });

    it.each(['v1.0.0', '1.0.0/..', '../x', '', '1.0', ' 1.0.0', '1.0.0+build', '1.0.0/../../evil'])('rejects %j', (version) => {
        expect(isValidPackageVersion(version)).toBe(false);
        expect(() => assertValidPackageVersion(version)).toThrow(`Invalid ALCops version "${version}"`);
    });
});

describe('getPackageDownloadUrl', () => {
    it('builds the lowercased flat-container URL', () => {
        expect(getPackageDownloadUrl('1.0.0-Beta.1')).toBe(
            'https://api.nuget.org/v3-flatcontainer/alcops.analyzers/1.0.0-beta.1/alcops.analyzers.1.0.0-beta.1.nupkg');
    });

    it('throws on an invalid version', () => {
        expect(() => getPackageDownloadUrl('../1.0.0')).toThrow('Invalid ALCops version "../1.0.0"');
    });
});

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

    it('extracts packageContent and catalog entry URLs', () => {
        const url = 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg';
        const index = makeRegistrationIndex([
            { version: '1.0.0', listed: true, packageContent: url },
        ]);
        const result = parseRegistrationIndex(index);
        expect(result[0].packageContent).toBe(url);
        expect(result[0].catalogEntryUrl).toBe(catalogUrl('1.0.0'));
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
                        catalogEntry: { '@id': catalogUrl('2.0.0'), version: '2.0.0', listed: true },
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
                        { catalogEntry: { '@id': catalogUrl('1.0.0'), version: '1.0.0', listed: true }, packageContent: 'https://example.com/1' },
                    ],
                },
                {
                    '@id': 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/1',
                    items: [
                        { catalogEntry: { '@id': catalogUrl('2.0.0'), version: '2.0.0', listed: false }, packageContent: 'https://example.com/2' },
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

describe('queryNuGetRegistration', () => {
    const testIndexUrl = 'https://api.nuget.org/v3/registration5-gz-semver2/test/index.json';

    it('returns versions from a fully-inlined index', async () => {
        serve({
            [testIndexUrl]: {
                items: [{
                    '@id': `${testIndexUrl}#page/0`,
                    items: [leaf('1.0.0'), leaf('2.0.0', false)],
                }],
            },
        });

        const result = await queryNuGetRegistration('Test');
        expect(result).toHaveLength(2);
        expect(result[0]).toEqual({
            version: '1.0.0', listed: true,
            packageContent: 'https://api.nuget.org/v3-flatcontainer/test/1.0.0/test.1.0.0.nupkg',
            catalogEntryUrl: catalogUrl('1.0.0'),
        });
        expect(result[1].listed).toBe(false);
    });

    it('fetches external pages and merges results', async () => {
        const page0 = 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/1.0.0/1.9.9.json';
        const page1 = 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/2.0.0/2.9.9.json';
        serve({
            [testIndexUrl]: {
                items: [
                    { '@id': page0, count: 1, lower: '1.0.0', upper: '1.9.9' },
                    { '@id': page1, count: 1, lower: '2.0.0', upper: '2.9.9' },
                ],
            },
            [page0]: { '@id': page0, items: [leaf('1.0.0')] },
            [page1]: { '@id': page1, items: [leaf('2.0.0')] },
        });

        const result = await queryNuGetRegistration('Test');
        expect(result).toHaveLength(2);
        expect(result[0].version).toBe('1.0.0');
        expect(result[1].version).toBe('2.0.0');
    });

    it('handles mix of inlined and external pages', async () => {
        const page1 = 'https://api.nuget.org/v3/registration5-gz-semver2/test/page/2.0.0/2.9.9.json';
        serve({
            [testIndexUrl]: {
                items: [
                    { '@id': `${testIndexUrl}#page/0`, items: [leaf('1.0.0')] },
                    { '@id': page1, count: 1, lower: '2.0.0', upper: '2.9.9' },
                ],
            },
            [page1]: { items: [leaf('2.0.0', false)] },
        });

        const result = await queryNuGetRegistration('Test');
        expect(result.map(v => [v.version, v.listed])).toEqual([['1.0.0', true], ['2.0.0', false]]);
    });

    it('refuses an external page that is not on the allowlist', async () => {
        serve({
            [testIndexUrl]: { items: [{ '@id': 'https://evil.example.com/page.json', count: 1 }] },
        });

        await expect(queryNuGetRegistration('Test')).rejects.toThrow('Refusing request to host "evil.example.com"');
        expect(mockHttpsGet).toHaveBeenCalledTimes(1);
    });

    it('rejects a response that is not a registration index', async () => {
        serve({ [testIndexUrl]: { items: [{ '@id': 'x', items: [{ catalogEntry: { version: 1 } }] }] } });

        await expect(queryNuGetRegistration('Test')).rejects.toThrow('Unexpected NuGet registration response');
    });

    it('lowercases the package ID in the registration URL', async () => {
        serve({ [testIndexUrl]: { items: [] } });

        await queryNuGetRegistration('TeSt');
        expect(mockHttpsGet.mock.calls[0][0]).toBe(testIndexUrl);
    });

    it('rejects when index fetch returns non-200 status', async () => {
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: (r: unknown) => void) => {
            cb(createMockResponse({}, { statusCode: 404, gzip: false }));
            return createFakeRequest();
        });

        await expect(queryNuGetRegistration('nonexistent')).rejects.toThrow('HTTP 404');
    });

    it('sends NuGet VS VSIX User-Agent header with version and OS info', async () => {
        serve({ [testIndexUrl]: { items: [] } });

        await queryNuGetRegistration('Test');
        const headers = (mockHttpsGet.mock.calls[0][1] as { headers: Record<string, string> }).headers;
        expect(headers['User-Agent']).toBe(`NuGet VS VSIX/0.0.0-test (Node.js ${process.version}; ${os.type()} ${os.release()})`);
    });
});

describe('queryLatestVersion', () => {
    it('skips versions that are not normalized package versions', async () => {
        serve({ [REGISTRATION_URL]: { items: [{ '@id': `${REGISTRATION_URL}#page/0`, items: [leaf('1.0.0'), leaf('v2.0.0')] }] } });

        await expect(queryLatestVersion('stable')).resolves.toBe('1.0.0');
    });

    it('returns null when no version matches the channel', async () => {
        serve({ [REGISTRATION_URL]: { items: [{ '@id': `${REGISTRATION_URL}#page/0`, items: [leaf('1.0.0-beta.1'), leaf('1.0.0-alpha.1')] }] } });

        await expect(queryLatestVersion('stable')).resolves.toBeNull();
    });

    it('rejects on a network error instead of returning null', async () => {
        const request = createFakeRequest();
        mockHttpsGet.mockReturnValue(request);

        const result = queryLatestVersion('stable');
        request.emit('error', new Error('getaddrinfo ENOTFOUND api.nuget.org'));

        await expect(result).rejects.toThrow('getaddrinfo ENOTFOUND api.nuget.org');
    });

    it('rejects on an unexpected response', async () => {
        serve({ [REGISTRATION_URL]: { unexpected: true } });

        await expect(queryLatestVersion('stable')).rejects.toThrow('Unexpected NuGet registration response');
    });
});

describe('fetchPackageHash', () => {
    const hash = crypto.createHash('sha512').update('package').digest('base64');

    function serveWithCatalog(catalogLeaf: unknown): void {
        serve({
            [REGISTRATION_URL]: { items: [{ '@id': `${REGISTRATION_URL}#page/0`, items: [leaf('1.0.0'), leaf('1.1.0-beta.1')] }] },
            [catalogUrl('1.1.0-beta.1')]: catalogLeaf,
        });
    }

    it('returns the SHA-512 from the catalog leaf of the version', async () => {
        serveWithCatalog({ packageHash: hash, packageHashAlgorithm: 'SHA512', packageSize: 7 });

        await expect(fetchPackageHash('1.1.0-beta.1')).resolves.toEqual({ algorithm: 'SHA512', base64: hash, size: 7 });
        expect(mockHttpsGet.mock.calls.map(call => call[0] as string)).toEqual([REGISTRATION_URL, catalogUrl('1.1.0-beta.1')]);
        for (const call of mockHttpsGet.mock.calls) {
            expect((call[1] as { headers: Record<string, string> }).headers['User-Agent']).toMatch(/^NuGet VS VSIX\/0\.0\.0-test /);
        }
    });

    it('throws when the version is not in the registration', async () => {
        serveWithCatalog({});

        await expect(fetchPackageHash('9.9.9')).rejects.toThrow('ALCops.Analyzers 9.9.9 is not published on NuGet');
    });

    it('throws on an invalid version before any request', async () => {
        await expect(fetchPackageHash('../1.0.0')).rejects.toThrow('Invalid ALCops version');
        expect(mockHttpsGet).not.toHaveBeenCalled();
    });

    it.each([
        ['no hash', { packageHashAlgorithm: 'SHA512' }],
        ['another algorithm', { packageHash: hash, packageHashAlgorithm: 'SHA256' }],
        ['no algorithm', { packageHash: hash }],
        ['a hash that is not 64 bytes', { packageHash: crypto.createHash('sha256').update('x').digest('base64'), packageHashAlgorithm: 'SHA512' }],
        ['a hash that is not base64', { packageHash: '!'.repeat(88), packageHashAlgorithm: 'SHA512' }],
    ])('throws when the catalog leaf has %s', async (_case, catalogLeaf) => {
        serveWithCatalog(catalogLeaf);

        await expect(fetchPackageHash('1.1.0-beta.1')).rejects.toThrow('NuGet does not publish a SHA-512 hash for ALCops.Analyzers 1.1.0-beta.1');
    });
});

describe('verifyPackageHash', () => {
    let tempDir: string;
    let filePath: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-hash-test-'));
        filePath = path.join(tempDir, 'p.nupkg');
        fs.writeFileSync(filePath, 'package');
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function hashOf(content: string): PackageHash {
        return { algorithm: 'SHA512', base64: crypto.createHash('sha512').update(content).digest('base64') };
    }

    it('accepts a matching file', async () => {
        await expect(verifyPackageHash(filePath, hashOf('package'), '1.0.0')).resolves.toBeUndefined();
    });

    it('throws on a mismatch', async () => {
        await expect(verifyPackageHash(filePath, hashOf('tampered'), '1.0.0')).rejects.toThrow(
            'Integrity check failed: the downloaded ALCops.Analyzers 1.0.0 package does not match the SHA-512 hash published by NuGet. Nothing was installed.');
    });
});
