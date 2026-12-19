import type * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as zlib from 'zlib';
import type { Socket } from 'net';
import { formatError } from './utils.js';
import { log } from './logger.js';

/** Numbers the requests in the debug trace. */
let requestCounter = 0;

/** The class name of the agent that handles a request (VS Code replaces it for proxy support). */
function agentName(request: http.ClientRequest): string {
    const agent = (request as { agent?: unknown }).agent;
    if (agent === undefined || agent === null || agent === false) {
        return 'none';
    }
    return agent.constructor?.name ?? typeof agent;
}

/**
 * Hardened HTTPS transport for every outbound request of the extension: https only, a host
 * allowlist checked on every hop, bounded redirects, a response deadline, an idle timeout and
 * response size caps. Every request is traced at debug level in the ALCops output channel.
 * Generic on purpose: the NuGet specifics (URLs, User-Agent) live in `nuget.ts`.
 */

/** The only hosts a request (or a redirect) may go to. */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set(['api.nuget.org']);

/** The most redirects a single request follows. */
export const MAX_REDIRECTS = 5;

/** A request fails when the server sends no data for this long. An idle timeout, not a total deadline. */
export const IDLE_TIMEOUT_MS = 30_000;

/**
 * A request fails when its response headers have not arrived this long after it was created.
 * Covers proxy resolution, DNS, connect, TLS and a server that never answers (the idle timeout
 * only starts once a socket is assigned). Applies per hop; after the headers only the idle
 * timeout applies, so a slow but progressing download is never cut off.
 */
export const RESPONSE_TIMEOUT_MS = 30_000;

/** The largest JSON response accepted, after gzip decompression. */
export const MAX_JSON_BYTES = 10 * 1024 * 1024;

/** The largest package download accepted. */
export const MAX_PACKAGE_BYTES = 100 * 1024 * 1024;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * Parse a URL and check that a request to it is allowed: `https:` only, a host on
 * {@link ALLOWED_HOSTS}, the default port and no credentials. Throws otherwise.
 */
export function validateRequestUrl(url: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(`Refusing invalid URL "${url}"`);
    }
    if (parsed.protocol !== 'https:') {
        throw new Error(`Refusing non-https URL ${url}`);
    }
    if (!ALLOWED_HOSTS.has(parsed.hostname)) {
        throw new Error(`Refusing request to host "${parsed.hostname}": not on the allowlist`);
    }
    if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') {
        throw new Error(`Refusing URL with a port or credentials: ${parsed.origin}`);
    }
    return parsed;
}

interface RequestOptions {
    headers: Record<string, string>;
    signal?: AbortSignal;
}

/**
 * GET a URL and follow redirects. Every hop is validated with {@link validateRequestUrl}.
 * `onResponse` receives the final (non-redirect) response; `onError` can be called more than
 * once for one request (a timeout, then the destroyed request), so callers settle only once.
 * Each hop has its own {@link RESPONSE_TIMEOUT_MS} deadline until its headers arrive, then the
 * {@link IDLE_TIMEOUT_MS} idle timeout.
 */
function httpsGetWithRedirects(
    url: string,
    opts: RequestOptions,
    onResponse: (response: http.IncomingMessage) => void,
    onError: (err: Error) => void,
    redirectsLeft = MAX_REDIRECTS
): void {
    let target: URL;
    try {
        target = validateRequestUrl(url);
    } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)));
        return;
    }

    const id = ++requestCounter;
    const started = Date.now();
    const trace = (step: string): void => log.debug(`[http #${id} +${Date.now() - started} ms] ${step}`);
    trace(`GET ${target.href}`);

    // The response deadline, armed as soon as the request is created: unlike the idle timeout
    // it also covers a request that never gets a socket (for example one stuck in a proxy
    // agent). Cleared on the response, an error, close or abort.
    let responseTimer: NodeJS.Timeout | undefined;
    let responseDeadlineOver = false;
    const clearResponseTimer = (): void => {
        responseDeadlineOver = true;
        if (responseTimer !== undefined) {
            clearTimeout(responseTimer);
            responseTimer = undefined;
        }
        opts.signal?.removeEventListener('abort', clearResponseTimer);
    };

    const request = https.get(target.href, { headers: opts.headers, signal: opts.signal }, (response) => {
        clearResponseTimer();
        const status = response.statusCode ?? 0;
        trace(`response HTTP ${status}`);
        if (!REDIRECT_STATUS_CODES.has(status)) {
            onResponse(response);
            return;
        }

        // The body of a redirect is not used; consume it so the socket is released
        response.resume();
        const location = response.headers.location;
        if (!location) {
            onError(new Error(`Redirect (HTTP ${status}) without a location from ${target.href}`));
            return;
        }
        if (redirectsLeft <= 0) {
            onError(new Error(`Too many redirects (max ${MAX_REDIRECTS})`));
            return;
        }
        let next: string;
        try {
            next = new URL(location, target).href;
        } catch {
            onError(new Error(`Refusing invalid redirect location "${location}" from ${target.href}`));
            return;
        }
        httpsGetWithRedirects(next, opts, onResponse, onError, redirectsLeft - 1);
    });
    // Not armed when the response (or an error) already arrived synchronously
    if (!responseDeadlineOver) {
        // Added only after https.get returned: a synchronous throw must not leak the listener
        opts.signal?.addEventListener('abort', clearResponseTimer, { once: true });
        responseTimer = setTimeout(() => {
            clearResponseTimer();
            trace('no response within the deadline');
            const err = new Error(`Request to ${target.host} got no response within ${RESPONSE_TIMEOUT_MS / 1000} s`);
            onError(err);
            request.destroy(err);
        }, RESPONSE_TIMEOUT_MS);
    }
    trace(`request created (agent: ${agentName(request)})`);
    request.once('socket', (socket: Socket) => {
        // An already connected socket (reused keep-alive, or handed over by a proxy agent) never emits these events again
        if (!socket.connecting) {
            trace('socket assigned (already connected)');
            return;
        }
        trace('socket assigned');
        socket.once('lookup', (err: Error | null, address: string) => trace(err ? `DNS lookup failed: ${err.message}` : `DNS lookup: ${address}`));
        socket.once('connect', () => trace('TCP connected'));
        socket.once('secureConnect', () => trace('TLS connected'));
    });
    request.on('error', (err: Error) => {
        clearResponseTimer();
        trace(`error: ${err.message}`);
        onError(err);
    });
    request.once('close', () => {
        clearResponseTimer();
        trace('request closed');
    });
    request.setTimeout(IDLE_TIMEOUT_MS, () => {
        trace('idle timeout');
        const err = new Error(`Request to ${target.host} timed out after ${IDLE_TIMEOUT_MS / 1000} s without data`);
        onError(err);
        request.destroy(err);
    });
}

/** Options of {@link fetchJson}. */
export interface FetchJsonOptions {
    headers: Record<string, string>;
    /** Defaults to {@link MAX_JSON_BYTES}; applies to the received and to the decompressed size. */
    maxBytes?: number;
}

/**
 * GET a URL and parse the JSON body. A `Content-Encoding: gzip` body (the NuGet
 * `-gz-semver2` registration hive) is decompressed. Returns `unknown`: callers narrow it.
 */
export function fetchJson(url: string, opts: FetchJsonOptions): Promise<unknown> {
    const maxBytes = opts.maxBytes ?? MAX_JSON_BYTES;
    return new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err: Error): void => {
            if (!settled) {
                settled = true;
                reject(err);
            }
        };
        const tooLarge = (): Error => new Error(`Response from ${url} is larger than the limit of ${maxBytes} bytes`);

        httpsGetWithRedirects(url, { headers: opts.headers }, (response) => {
            if (settled) {
                response.destroy();
                return;
            }
            if (response.statusCode !== 200) {
                response.resume();
                fail(new Error(`HTTP ${response.statusCode} for ${url}`));
                return;
            }
            const declaredLength = Number(response.headers['content-length']);
            if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
                response.destroy();
                fail(tooLarge());
                return;
            }

            const chunks: Buffer[] = [];
            let received = 0;
            response.on('data', (chunk: Buffer) => {
                if (settled) {
                    return;
                }
                received += chunk.length;
                if (received > maxBytes) {
                    response.destroy();
                    fail(tooLarge());
                    return;
                }
                chunks.push(chunk);
            });
            response.on('error', fail);
            response.on('end', () => {
                if (settled) {
                    return;
                }
                try {
                    const buffer = Buffer.concat(chunks);
                    const isGzip = response.headers['content-encoding'] === 'gzip';
                    const body = isGzip ? zlib.gunzipSync(buffer, { maxOutputLength: maxBytes }) : buffer;
                    const json: unknown = JSON.parse(body.toString('utf-8'));
                    settled = true;
                    resolve(json);
                } catch (error) {
                    fail(new Error(`Failed to parse response from ${url}: ${formatError(error)}`));
                }
            });
        }, fail);
    });
}

/** Options of {@link downloadToFile}. */
export interface DownloadToFileOptions {
    headers: Record<string, string>;
    /** Aborting it cancels the download and removes the partial file. */
    signal?: AbortSignal;
    /** Called for every received chunk. `totalBytes` is undefined without a usable `content-length`. */
    onProgress?: (bytesReceived: number, totalBytes: number | undefined) => void;
    /** Defaults to {@link MAX_PACKAGE_BYTES}. A larger download fails. */
    maxBytes?: number;
}

/**
 * Download a URL to a file.
 *
 * Resolves `'cancelled'` when the signal is aborted (before or during the download), and
 * rejects on any other failure (including a timeout or a body over `maxBytes`). In both cases
 * the promise settles only after the partial file has been removed.
 */
export function downloadToFile(url: string, filePath: string, opts: DownloadToFileOptions): Promise<'completed' | 'cancelled'> {
    const { signal, onProgress } = opts;
    const maxBytes = opts.maxBytes ?? MAX_PACKAGE_BYTES;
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

        const tooLarge = (): Error => new Error(`The download from ${url} is larger than the limit of ${maxBytes} bytes`);

        // Settles the promise even when the request callback never fires
        const onAbort = (): void => fail(new Error('Download cancelled'));
        signal?.addEventListener('abort', onAbort, { once: true });

        file.on('error', fail);

        httpsGetWithRedirects(url, { headers: opts.headers, signal }, (response) => {
            if (settled) {
                response.destroy();
                return;
            }
            activeResponse = response;
            if (response.statusCode !== 200) {
                response.resume();
                fail(new Error(`Failed to download file. Status: ${response.statusCode}`));
                return;
            }

            const contentLength = Number(response.headers['content-length']);
            const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined;
            if (totalBytes !== undefined && totalBytes > maxBytes) {
                fail(tooLarge());
                return;
            }
            let bytesReceived = 0;
            response.on('data', (chunk: Buffer) => {
                if (settled) {
                    return;
                }
                bytesReceived += chunk.length;
                if (bytesReceived > maxBytes) {
                    fail(tooLarge());
                    return;
                }
                onProgress?.(bytesReceived, totalBytes);
            });
            response.on('error', fail);
            file.on('finish', () => file.close(() => {
                if (settle()) {
                    resolve('completed');
                }
            }));
            response.pipe(file);
        }, fail);
    });
}
