import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

/** A `pwsh` child process that has a DLL loaded (memory-mapped) until it is stopped. */
export interface DllLocker {
    readonly pid: number | undefined;
    /** True until the child process has exited. */
    isAlive(): boolean;
    /** Closes the child's stdin, waits for it to exit and kills it as a last resort. Idempotent. */
    stop(): Promise<void>;
}

const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 5_000;

/**
 * Loads the DLL with `[Reflection.Assembly]::LoadFrom` and then blocks on stdin, so the child
 * keeps the file mapped until its stdin closes (also when the test process dies).
 */
const LOCK_SCRIPT = [
    // Without this a failing LoadFrom only writes to stderr and the script still reports LOADED
    "$ErrorActionPreference = 'Stop'",
    '[Reflection.Assembly]::LoadFrom($env:ALCOPS_LOCK_DLL) | Out-Null',
    "[Console]::Out.WriteLine('LOADED')",
    '[Console]::Out.Flush()',
    '[Console]::In.ReadToEnd() | Out-Null',
].join('; ');

/**
 * Starts a `pwsh` process that loads `dllPath`, the way the AL Language server keeps analyzer DLLs
 * mapped on Windows. Resolves once the DLL is loaded; rejects when `pwsh` cannot be started, exits
 * early or does not report within 20 s. `pwsh` is a hard requirement: there is no fallback.
 */
export function startDllLocker(dllPath: string): Promise<DllLocker> {
    return new Promise((resolve, reject) => {
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-Command', LOCK_SCRIPT], {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
                env: { ...process.env, ALCOPS_LOCK_DLL: dllPath },
            });
        } catch (error) {
            reject(new Error(`Could not start pwsh to lock ${dllPath} (pwsh 7 is required for this test): ${String(error)}`));
            return;
        }

        let stdout = '';
        let stderr = '';
        let settled = false;
        const exited = new Promise<void>(resolveExit => {
            if (child.exitCode !== null || child.signalCode !== null) {
                resolveExit();
                return;
            }
            child.once('exit', () => resolveExit());
            // A spawn failure (e.g. ENOENT) emits 'error' and no 'exit'
            child.once('error', () => resolveExit());
        });
        let stopping: Promise<void> | undefined;

        const locker: DllLocker = {
            pid: child.pid,
            isAlive: () => child.pid !== undefined && child.exitCode === null && child.signalCode === null,
            stop: () => {
                stopping ??= (async () => {
                    if (!locker.isAlive()) {
                        return;
                    }
                    child.stdin.end();
                    const timedOut = await Promise.race([
                        exited.then(() => false),
                        delay(STOP_TIMEOUT_MS).then(() => true),
                    ]);
                    if (timedOut && locker.isAlive()) {
                        child.kill();
                        await Promise.race([exited, delay(STOP_TIMEOUT_MS)]);
                    }
                })();
                return stopping;
            },
        };

        const fail = (message: string): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            const details = stderr.trim() ? `\nstderr: ${stderr.trim()}` : '';
            void locker.stop().finally(() => reject(new Error(`${message}${details}`)));
        };

        const timer = setTimeout(
            () => fail(`pwsh did not load ${dllPath} within ${START_TIMEOUT_MS} ms`),
            START_TIMEOUT_MS
        );

        // Writing to the stdin of a process that has exited must not crash the test run
        child.stdin.on('error', () => undefined);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
            stdout += chunk;
            if (!settled && stdout.includes('LOADED')) {
                settled = true;
                clearTimeout(timer);
                resolve(locker);
            }
        });
        child.stderr.on('data', (chunk: string) => {
            stderr += chunk;
        });
        child.once('error', (error: NodeJS.ErrnoException) => {
            fail(error.code === 'ENOENT'
                ? 'pwsh was not found on PATH: PowerShell 7 (pwsh) is required to lock the test DLL'
                : `Could not start pwsh to lock ${dllPath}: ${String(error)}`);
        });
        // 'close', not 'exit': stdout and stderr are drained by then, so the message has the pwsh error
        child.once('close', (code, signal) => {
            fail(`pwsh exited (code ${String(code)}, signal ${String(signal)}) before it loaded ${dllPath}`);
        });
    });
}

/**
 * Removes a folder, retrying for a while: after a locker exits, Windows releases the mapping of
 * the DLL asynchronously. Throws when the folder is still there after `timeoutMs`.
 */
export async function removeDirWithRetry(dir: string, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
            return;
        } catch (error) {
            if (Date.now() >= deadline) {
                throw new Error(`Could not remove ${dir} within ${timeoutMs} ms: ${String(error)}`);
            }
        }
        await delay(100);
    }
}
