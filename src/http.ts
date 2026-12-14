import type * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as zlib from 'zlib';
import { formatError } from './utils.js';

/**
 * Hardened HTTPS transport for every outbound request of the extension: https only, a host
 * allowlist checked on every hop, bounded redirects, an idle timeout and response size caps.
 * Generic on purpose: the NuGet specifics (URLs, User-Agent) live in `nuget.ts`.
 */

/** The only hosts a request (or a redirect) may go to. */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set(['api.nuget.org']);

/** The most redirects a single request follows. */
export const MAX_REDIRECTS = 5;

/** A request fails when the server sends no data for this long. An idle timeout, not a total deadline. */
export const IDLE_TIMEOUT_MS = 30_000;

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
 * once for one request (the timeout, then the destroyed request), so callers settle only once.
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

    const request = https.get(target.href, { headers: opts.headers, signal: opts.signal }, (response) => {
        const status = response.statusCode ?? 0;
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
    request.on('error', onError);
    request.setTimeout(IDLE_TIMEOUT_MS, () => {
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
