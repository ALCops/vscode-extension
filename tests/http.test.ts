import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('vscode', () => ({}));

const mockHttpsGet = vi.fn();
vi.mock('https', () => ({
    get: (...args: unknown[]) => mockHttpsGet(...args),
}));

import { downloadToFile, fetchJson, validateRequestUrl, IDLE_TIMEOUT_MS, MAX_REDIRECTS } from '../src/http.js';

type FakeResponse = PassThrough & { statusCode: number; headers: Record<string, string> };
type FakeRequest = EventEmitter & {
    destroy: ReturnType<typeof vi.fn>;
    setTimeout: ReturnType<typeof vi.fn>;
    /** The idle timeout callback passed to `setTimeout`. */
    fireTimeout(): void;
};
type HttpsGetCallback = (response: FakeResponse) => void;

/** A response stream: `pipe` and `data` work, the test writes the body. */
function createStreamResponse(statusCode = 200, headers: Record<string, string> = {}): FakeResponse {
    return Object.assign(new PassThrough(), { statusCode, headers });
}

/** A request: errors are emitted by the test; the idle timeout callback is recorded. */
function createFakeRequest(): FakeRequest {
    let onTimeout: (() => void) | undefined;
    const request = Object.assign(new EventEmitter(), {
        destroy: vi.fn(),
        setTimeout: vi.fn((_ms: number, cb: () => void) => {
            onTimeout = cb;
            return request;
        }),
        fireTimeout: () => onTimeout?.(),
    });
    return request;
}

/** Route `https.get` by URL; a handler gets the callback and returns nothing (it responds itself). */
function routeRequests(routes: Record<string, (cb: HttpsGetCallback) => void>): FakeRequest[] {
    const requests: FakeRequest[] = [];
    mockHttpsGet.mockImplementation((url: string, _opts: unknown, cb: HttpsGetCallback) => {
        const handler = routes[url];
        if (!handler) {
            throw new Error(`Unexpected URL: ${url}`);
        }
        handler(cb);
        const request = createFakeRequest();
        requests.push(request);
        return request;
    });
    return requests;
}

function redirect(status: number, location: string): (cb: HttpsGetCallback) => FakeResponse {
    return (cb) => {
        const response = createStreamResponse(status, { location });
        cb(response);
        return response;
    };
}

function json(body: unknown, headers: Record<string, string> = {}): (cb: HttpsGetCallback) => void {
    return (cb) => {
        const response = createStreamResponse(200, headers);
        cb(response);
        response.end(Buffer.from(JSON.stringify(body)));
    };
}

const BASE = 'https://api.nuget.org/v3';

afterEach(() => {
    mockHttpsGet.mockReset();
});

describe('validateRequestUrl', () => {
    it('accepts an https URL on the allowlist', () => {
        expect(validateRequestUrl(`${BASE}/index.json`).hostname).toBe('api.nuget.org');
    });

    it('refuses a non-https URL', () => {
        expect(() => validateRequestUrl('http://api.nuget.org/v3/index.json')).toThrow('Refusing non-https URL http://api.nuget.org/v3/index.json');
    });

    it('refuses a host that is not on the allowlist', () => {
        expect(() => validateRequestUrl('https://example.com/x')).toThrow('Refusing request to host "example.com": not on the allowlist');
        expect(() => validateRequestUrl('https://api.nuget.org.evil.com/x')).toThrow('not on the allowlist');
    });

    it('refuses a relative or unparsable URL', () => {
        expect(() => validateRequestUrl('/v3/index.json')).toThrow('Refusing invalid URL');
        expect(() => validateRequestUrl('not a url')).toThrow('Refusing invalid URL');
    });

    it('refuses a port or credentials', () => {
        expect(() => validateRequestUrl('https://api.nuget.org:8443/x')).toThrow('Refusing URL with a port or credentials');
        expect(() => validateRequestUrl('https://user:pw@api.nuget.org/x')).toThrow('Refusing URL with a port or credentials');
    });
});

describe('fetchJson', () => {
    it('parses a plain and a gzip JSON body and passes the headers', async () => {
        routeRequests({
            [`${BASE}/plain.json`]: json({ a: 1 }),
            [`${BASE}/gzip.json`]: (cb) => {
                const response = createStreamResponse(200, { 'content-encoding': 'gzip' });
                cb(response);
                response.end(zlib.gzipSync(Buffer.from(JSON.stringify({ b: 2 }))));
            },
        });

        await expect(fetchJson(`${BASE}/plain.json`, { headers: { 'User-Agent': 'ua' } })).resolves.toEqual({ a: 1 });
        await expect(fetchJson(`${BASE}/gzip.json`, { headers: {} })).resolves.toEqual({ b: 2 });
        expect((mockHttpsGet.mock.calls[0][1] as { headers: Record<string, string> }).headers).toEqual({ 'User-Agent': 'ua' });
    });

    it('refuses a URL off the allowlist without a request', async () => {
        await expect(fetchJson('https://example.com/x.json', { headers: {} })).rejects.toThrow('not on the allowlist');
        expect(mockHttpsGet).not.toHaveBeenCalled();
    });

    it('follows a relative redirect and consumes the redirect response', async () => {
        let redirectResponse: FakeResponse | undefined;
        routeRequests({
            [`${BASE}/a.json`]: (cb) => {
                redirectResponse = redirect(302, '/v3/b.json')(cb);
            },
            [`${BASE}/b.json`]: json({ ok: true }),
        });
        const resume = vi.spyOn(PassThrough.prototype, 'resume');

        await expect(fetchJson(`${BASE}/a.json`, { headers: {} })).resolves.toEqual({ ok: true });

        expect(mockHttpsGet.mock.calls.map(call => call[0] as string)).toEqual([`${BASE}/a.json`, `${BASE}/b.json`]);
        expect(resume.mock.contexts).toContain(redirectResponse);
        resume.mockRestore();
    });

    it.each([301, 303, 307, 308])('follows a %i redirect', async (status) => {
        routeRequests({
            [`${BASE}/a.json`]: (cb) => { redirect(status, `${BASE}/b.json`)(cb); },
            [`${BASE}/b.json`]: json({ status }),
        });

        await expect(fetchJson(`${BASE}/a.json`, { headers: {} })).resolves.toEqual({ status });
    });

    it('fails on a redirect loop after the maximum number of redirects', async () => {
        routeRequests({ [`${BASE}/loop.json`]: (cb) => { redirect(302, `${BASE}/loop.json`)(cb); } });

        await expect(fetchJson(`${BASE}/loop.json`, { headers: {} })).rejects.toThrow(`Too many redirects (max ${MAX_REDIRECTS})`);
        expect(mockHttpsGet).toHaveBeenCalledTimes(MAX_REDIRECTS + 1);
    });

    it('refuses a redirect to http or to another host without a second request', async () => {
        routeRequests({
            [`${BASE}/http.json`]: (cb) => { redirect(301, 'http://api.nuget.org/v3/b.json')(cb); },
            [`${BASE}/host.json`]: (cb) => { redirect(307, 'https://evil.example.com/b.json')(cb); },
        });

        await expect(fetchJson(`${BASE}/http.json`, { headers: {} })).rejects.toThrow('Refusing non-https URL http://api.nuget.org/v3/b.json');
        await expect(fetchJson(`${BASE}/host.json`, { headers: {} })).rejects.toThrow('Refusing request to host "evil.example.com": not on the allowlist');
        expect(mockHttpsGet).toHaveBeenCalledTimes(2);
    });

    it('fails on a redirect without a location', async () => {
        routeRequests({ [`${BASE}/a.json`]: (cb) => cb(createStreamResponse(302)) });

        await expect(fetchJson(`${BASE}/a.json`, { headers: {} })).rejects.toThrow('Redirect (HTTP 302) without a location');
    });

    it('rejects a non-200 status and consumes the response', async () => {
        let response: FakeResponse | undefined;
        routeRequests({
            [`${BASE}/a.json`]: (cb) => {
                response = createStreamResponse(404);
                cb(response);
            },
        });
        const resume = vi.spyOn(PassThrough.prototype, 'resume');

        await expect(fetchJson(`${BASE}/a.json`, { headers: {} })).rejects.toThrow(`HTTP 404 for ${BASE}/a.json`);
        expect(resume.mock.contexts).toContain(response);
        resume.mockRestore();
    });

    it('rejects a body larger than maxBytes', async () => {
        routeRequests({
            [`${BASE}/declared.json`]: (cb) => cb(createStreamResponse(200, { 'content-length': '100' })),
            [`${BASE}/streamed.json`]: (cb) => {
                const response = createStreamResponse(200);
                cb(response);
                response.write(Buffer.alloc(60, 0x20));
                response.write(Buffer.alloc(60, 0x20));
            },
        });

        await expect(fetchJson(`${BASE}/declared.json`, { headers: {}, maxBytes: 50 })).rejects.toThrow('larger than the limit of 50 bytes');
        await expect(fetchJson(`${BASE}/streamed.json`, { headers: {}, maxBytes: 100 })).rejects.toThrow('larger than the limit of 100 bytes');
    });

    it('rejects a gzip body that decompresses beyond maxBytes', async () => {
        const bomb = zlib.gzipSync(Buffer.alloc(1024 * 1024, 0x20));
        routeRequests({
            [`${BASE}/bomb.json`]: (cb) => {
                const response = createStreamResponse(200, { 'content-encoding': 'gzip' });
                cb(response);
                response.end(bomb);
            },
        });

        expect(bomb.length).toBeLessThan(64 * 1024);
        await expect(fetchJson(`${BASE}/bomb.json`, { headers: {}, maxBytes: 64 * 1024 })).rejects.toThrow(`Failed to parse response from ${BASE}/bomb.json`);
    });

    it('rejects invalid JSON', async () => {
        routeRequests({
            [`${BASE}/a.json`]: (cb) => {
                const response = createStreamResponse(200);
                cb(response);
                response.end(Buffer.from('{not json'));
            },
        });

        await expect(fetchJson(`${BASE}/a.json`, { headers: {} })).rejects.toThrow(`Failed to parse response from ${BASE}/a.json`);
    });

    it('fails with a timeout error when the server sends no data', async () => {
        const requests = routeRequests({ [`${BASE}/slow.json`]: (cb) => cb(createStreamResponse(200)) });

        const result = fetchJson(`${BASE}/slow.json`, { headers: {} });
        expect(requests[0].setTimeout).toHaveBeenCalledWith(IDLE_TIMEOUT_MS, expect.any(Function));
        requests[0].fireTimeout();

        await expect(result).rejects.toThrow('Request to api.nuget.org timed out after 30 s without data');
        expect(requests[0].destroy).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('timed out') as unknown }));
    });

    it('rejects on a request error', async () => {
        const request = createFakeRequest();
        mockHttpsGet.mockReturnValue(request);

        const result = fetchJson(`${BASE}/a.json`, { headers: {} });
        request.emit('error', new Error('socket hang up'));

        await expect(result).rejects.toThrow('socket hang up');
    });
});

describe('downloadToFile', () => {
    const url = 'https://api.nuget.org/v3-flatcontainer/p/1.0.0/p.1.0.0.nupkg';
    let tempDir: string;
    let filePath: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-download-test-'));
        filePath = path.join(tempDir, 'package.nupkg');
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    /** Respond with a 200 stream; `writeBody` writes (part of) the body after the callback attached its listeners. */
    function respondWith(headers: Record<string, string>, writeBody: (response: FakeResponse) => void): FakeRequest[] {
        const requests: FakeRequest[] = [];
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            const response = createStreamResponse(200, headers);
            cb(response);
            writeBody(response);
            const request = createFakeRequest();
            requests.push(request);
            return request;
        });
        return requests;
    }

    /** The signal passed in the options of the n-th `https.get` call. */
    function signalOfCall(index: number): unknown {
        return (mockHttpsGet.mock.calls[index][1] as { signal?: AbortSignal }).signal;
    }

    it('writes the file, reports the progress per chunk and sends the headers', async () => {
        respondWith({ 'content-length': '6' }, (response) => {
            response.write(Buffer.from('abc'));
            response.end(Buffer.from('def'));
        });
        const onProgress = vi.fn();

        const result = await downloadToFile(url, filePath, { headers: { 'User-Agent': 'ua' }, onProgress });

        expect(result).toBe('completed');
        expect(onProgress.mock.calls).toEqual([[3, 6], [6, 6]]);
        expect(fs.readFileSync(filePath, 'utf-8')).toBe('abcdef');
        expect((mockHttpsGet.mock.calls[0][1] as { headers: Record<string, string> }).headers).toEqual({ 'User-Agent': 'ua' });
    });

    it('reports an unknown total size without a content-length', async () => {
        respondWith({}, (response) => response.end(Buffer.from('abc')));
        const onProgress = vi.fn();

        await downloadToFile(url, filePath, { headers: {}, onProgress });

        expect(onProgress.mock.calls).toEqual([[3, undefined]]);
    });

    it('cancels mid-download and removes the partial file', async () => {
        const controller = new AbortController();
        respondWith({ 'content-length': '6' }, (response) => response.write(Buffer.from('abc')));

        const result = await downloadToFile(url, filePath, {
            headers: {},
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

        const result = await downloadToFile(url, filePath, { headers: {}, signal: controller.signal });

        expect(result).toBe('cancelled');
        expect(mockHttpsGet).not.toHaveBeenCalled();
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('rejects on a request error and removes the file', async () => {
        const request = createFakeRequest();
        mockHttpsGet.mockReturnValue(request);

        const download = downloadToFile(url, filePath, { headers: {}, signal: new AbortController().signal });
        request.emit('error', new Error('socket hang up'));

        await expect(download).rejects.toThrow('socket hang up');
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('rejects on a non-200 status and consumes the response', async () => {
        let response: FakeResponse | undefined;
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            response = createStreamResponse(404);
            cb(response);
            return createFakeRequest();
        });
        const resume = vi.spyOn(PassThrough.prototype, 'resume');

        await expect(downloadToFile(url, filePath, { headers: {} })).rejects.toThrow('Failed to download file. Status: 404');
        expect(fs.existsSync(filePath)).toBe(false);
        expect(resume.mock.contexts).toContain(response);
        resume.mockRestore();
    });

    it('still rejects a failure when the user cancels during its cleanup', async () => {
        const controller = new AbortController();
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            cb(createStreamResponse(404));
            return createFakeRequest();
        });

        // The 404 starts the cleanup synchronously; the file is removed asynchronously afterwards
        const download = downloadToFile(url, filePath, { headers: {}, signal: controller.signal });
        controller.abort();

        await expect(download).rejects.toThrow('Status: 404');
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('passes the signal to every request of a redirect', async () => {
        const controller = new AbortController();
        const target = 'https://api.nuget.org/v3-flatcontainer/p/1.0.0/redirected.nupkg';
        mockHttpsGet.mockImplementation((requestUrl: string, _opts: unknown, cb: HttpsGetCallback) => {
            if (requestUrl === url) {
                cb(createStreamResponse(302, { location: target }));
            } else {
                const response = createStreamResponse(200);
                cb(response);
                response.end(Buffer.from('abc'));
            }
            return createFakeRequest();
        });

        const result = await downloadToFile(url, filePath, { headers: {}, signal: controller.signal });

        expect(result).toBe('completed');
        expect(mockHttpsGet).toHaveBeenCalledTimes(2);
        expect(mockHttpsGet.mock.calls[1][0]).toBe(target);
        expect(signalOfCall(0)).toBe(controller.signal);
        expect(signalOfCall(1)).toBe(controller.signal);
        expect(fs.readFileSync(filePath, 'utf-8')).toBe('abc');
    });

    it('refuses a redirect to another host and removes the file', async () => {
        mockHttpsGet.mockImplementation((_url: unknown, _opts: unknown, cb: HttpsGetCallback) => {
            cb(createStreamResponse(302, { location: 'https://cdn.example.com/p.nupkg' }));
            return createFakeRequest();
        });

        await expect(downloadToFile(url, filePath, { headers: {} })).rejects.toThrow('Refusing request to host "cdn.example.com"');
        expect(mockHttpsGet).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('refuses a content-length over the limit before reading the body', async () => {
        const onProgress = vi.fn();
        respondWith({ 'content-length': '11' }, () => { /* no body */ });

        await expect(downloadToFile(url, filePath, { headers: {}, maxBytes: 10, onProgress })).rejects.toThrow('larger than the limit of 10 bytes');
        expect(onProgress).not.toHaveBeenCalled();
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('fails when the body exceeds the limit and removes the file', async () => {
        respondWith({}, (response) => {
            response.write(Buffer.from('abcdef'));
            response.write(Buffer.from('ghijkl'));
        });

        await expect(downloadToFile(url, filePath, { headers: {}, maxBytes: 10 })).rejects.toThrow('larger than the limit of 10 bytes');
        expect(fs.existsSync(filePath)).toBe(false);
    });

    it('fails with a timeout error when the server stops sending and removes the partial file', async () => {
        const requests = respondWith({ 'content-length': '6' }, (response) => response.write(Buffer.from('abc')));
        const onProgress = vi.fn();

        const download = downloadToFile(url, filePath, { headers: {}, signal: new AbortController().signal, onProgress });
        await vi.waitFor(() => expect(onProgress).toHaveBeenCalled());
        requests[0].fireTimeout();

        await expect(download).rejects.toThrow('Request to api.nuget.org timed out after 30 s without data');
        expect(fs.existsSync(filePath)).toBe(false);
    });
});
