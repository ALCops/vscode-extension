import { execFile } from 'child_process';
import { compare, major, valid } from 'semver';

/** Lowest .NET SDK major version the ALCops MCP server (a .NET 10 tool) needs. */
export const MIN_SDK_MAJOR = 10;

/** Timeout of the SDK detection. */
export const DETECT_TIMEOUT_MS = 30_000;

const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

/** Output of a finished process (any exit code). */
export interface CommandResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

/** Options of {@link runCommand}. */
export interface RunOptions {
    timeoutMs: number;
    /** Largest stdout or stderr output; more kills the process. Default 10 MB. */
    maxBufferBytes?: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}

/** Runs a process without a shell. Resolves with any exit code; rejects when it cannot start or times out. */
export type CommandRunner = (command: string, args: readonly string[], options: RunOptions) => Promise<CommandResult>;

/**
 * Error of {@link runCommand}: `code` is `ENOENT` when the command was not found, `ETIMEDOUT` on a
 * timeout, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` when the output was too large.
 */
export class CommandError extends Error {
    constructor(message: string, readonly code: string | undefined) {
        super(message);
        this.name = 'CommandError';
    }
}

interface ExecFileError extends Error {
    code?: string | number | null;
    killed?: boolean;
    signal?: NodeJS.Signals | null;
}

/**
 * Run a process with `child_process.execFile`: no shell (arguments are passed verbatim),
 * no console window on Windows, 10 MB output buffer.
 * Resolves with the exit code and output, also for a non-zero exit code.
 * Rejects with a {@link CommandError} when the command does not exist (`ENOENT`), when it
 * runs longer than `timeoutMs` (`ETIMEDOUT`, the process is killed), or cannot be started.
 */
export const runCommand: CommandRunner = (command, args, options) => new Promise((resolve, reject) => {
    execFile(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: options.maxBufferBytes ?? MAX_BUFFER_BYTES,
        encoding: 'utf8',
    }, (error: ExecFileError | null, stdout: string, stderr: string) => {
        if (!error) {
            resolve({ exitCode: 0, stdout, stderr });
            return;
        }
        if (typeof error.code === 'number') {
            resolve({ exitCode: error.code, stdout, stderr });
            return;
        }
        // Also kills the process (killed is set), so check it before the timeout
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(new CommandError(`'${command}' wrote more output than allowed and was stopped.`, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'));
            return;
        }
        if (error.code === 'ETIMEDOUT' || (error.killed && error.signal)) {
            reject(new CommandError(`'${command}' did not finish within ${options.timeoutMs / 1000} s.`, 'ETIMEDOUT'));
            return;
        }
        if (error.code === 'ENOENT') {
            reject(new CommandError(`'${command}' was not found.`, 'ENOENT'));
            return;
        }
        reject(new CommandError(error.message, error.code ?? undefined));
    });
});

/**
 * The environment for every `dotnet` call: the current environment without the first-run
 * banner and telemetry notice, and with English output (so log lines are readable everywhere).
 */
export function dotnetEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return {
        ...base,
        DOTNET_NOLOGO: '1',
        DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
        DOTNET_CLI_UI_LANGUAGE: 'en',
    };
}

/**
 * The highest SDK version in the output of `dotnet --list-sdks` (`10.0.100 [C:\...\sdk]` per line)
 * or `dotnet --version` (one version), or null when there is none.
 */
export function parseSdkVersion(stdout: string): string | null {
    const versions = stdout
        .split(/\r?\n/)
        .map(line => line.trim().split(/\s+/)[0])
        .filter((token): token is string => !!token && valid(token) !== null);
    if (versions.length === 0) {
        return null;
    }
    return versions.sort(compare).at(-1) ?? null;
}

/** True when the SDK version is at least {@link MIN_SDK_MAJOR}. */
export function isSdkSufficient(version: string): boolean {
    return valid(version) !== null && major(version) >= MIN_SDK_MAJOR;
}

/** Why the .NET SDK cannot be used. */
export type SdkMissingReason = 'not-found' | 'no-sdk' | 'too-old' | 'timeout' | 'failed';

/** Result of {@link detectDotnetSdk}. */
export type SdkStatus =
    | { kind: 'ok'; version: string }
    | { kind: 'missing'; reason: SdkMissingReason; detail: string; version?: string };

/**
 * Detect the .NET SDK with `dotnet --list-sdks` (not `dotnet --version`, which follows a
 * `global.json` in the working directory). The highest installed SDK counts.
 * Never throws: every failure is reported as `missing` with a human-readable detail.
 */
export async function detectDotnetSdk(run: CommandRunner = runCommand): Promise<SdkStatus> {
    let result: CommandResult;
    try {
        result = await run('dotnet', ['--list-sdks'], { timeoutMs: DETECT_TIMEOUT_MS, env: dotnetEnv() });
    } catch (error) {
        if (error instanceof CommandError && error.code === 'ETIMEDOUT') {
            return { kind: 'missing', reason: 'timeout', detail: '`dotnet --list-sdks` timed out' };
        }
        if (error instanceof CommandError && error.code === 'ENOENT') {
            return { kind: 'missing', reason: 'not-found', detail: '`dotnet` was not found on the PATH' };
        }
        return { kind: 'missing', reason: 'not-found', detail: `\`dotnet\` could not be started: ${error instanceof Error ? error.message : String(error)}` };
    }

    const version = result.exitCode === 0 ? parseSdkVersion(result.stdout) : null;
    const stderrLine = result.stderr.split(/\r?\n/).map(line => line.trim()).find(line => line !== '');
    if (!version && result.exitCode !== 0 && stderrLine && !/No \.NET SDKs were found/i.test(result.stderr)) {
        return { kind: 'missing', reason: 'failed', detail: `\`dotnet --list-sdks\` failed: ${stderrLine}` };
    }
    if (!version) {
        return { kind: 'missing', reason: 'no-sdk', detail: 'no .NET SDK is installed, only a runtime' };
    }
    if (!isSdkSufficient(version)) {
        return { kind: 'missing', reason: 'too-old', detail: `the newest installed .NET SDK is ${version}`, version };
    }
    return { kind: 'ok', version };
}
