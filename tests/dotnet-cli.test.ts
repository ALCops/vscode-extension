import { describe, it, expect } from 'vitest';
import {
    CommandError,
    detectDotnetSdk,
    dotnetEnv,
    isSdkSufficient,
    parseSdkVersion,
    runCommand,
    type CommandResult,
    type CommandRunner,
} from '../src/mcp/dotnet-cli.js';

function runnerReturning(result: Partial<CommandResult>): CommandRunner {
    return () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '', ...result });
}

function runnerRejecting(error: Error): CommandRunner {
    return () => Promise.reject(error);
}

describe('parseSdkVersion', () => {
    it('reads the output of dotnet --version', () => {
        expect(parseSdkVersion('10.0.100\n')).toBe('10.0.100');
    });

    it('returns the highest SDK of dotnet --list-sdks', () => {
        const stdout = [
            '8.0.428 [C:\\Program Files\\dotnet\\sdk]',
            '10.0.303 [C:\\Program Files\\dotnet\\sdk]',
            '10.0.115 [C:\\Program Files\\dotnet\\sdk]',
            '9.0.321 [C:\\Program Files\\dotnet\\sdk]',
        ].join('\r\n');

        expect(parseSdkVersion(stdout)).toBe('10.0.303');
    });

    it('accepts preview SDKs', () => {
        expect(parseSdkVersion('10.0.100-rc.2.25502.107 [/usr/share/dotnet/sdk]')).toBe('10.0.100-rc.2.25502.107');
    });

    it('returns null when there is no version', () => {
        expect(parseSdkVersion('')).toBeNull();
        expect(parseSdkVersion('No .NET SDKs were found.\n')).toBeNull();
    });
});

describe('isSdkSufficient', () => {
    it('requires major version 10 or later', () => {
        expect(isSdkSufficient('10.0.100')).toBe(true);
        expect(isSdkSufficient('11.0.100-preview.1')).toBe(true);
        expect(isSdkSufficient('9.0.321')).toBe(false);
        expect(isSdkSufficient('not a version')).toBe(false);
    });
});

describe('dotnetEnv', () => {
    it('adds the quiet, English settings over the given environment', () => {
        const env = dotnetEnv({ PATH: '/bin', DOTNET_CLI_UI_LANGUAGE: 'nl' });

        expect(env).toEqual({
            PATH: '/bin',
            DOTNET_NOLOGO: '1',
            DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
            DOTNET_CLI_UI_LANGUAGE: 'en',
        });
    });
});

describe('detectDotnetSdk', () => {
    it('ok: reports the highest SDK', async () => {
        const status = await detectDotnetSdk(runnerReturning({ stdout: '9.0.321 [x]\n10.0.100 [x]\n' }));

        expect(status).toEqual({ kind: 'ok', version: '10.0.100' });
    });

    it('runs dotnet --list-sdks with the dotnet environment', async () => {
        const calls: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
        await detectDotnetSdk((command, args, options) => {
            calls.push({ command, args, env: options.env });
            return Promise.resolve({ exitCode: 0, stdout: '10.0.100 [x]', stderr: '' });
        });

        expect(calls).toHaveLength(1);
        expect(calls[0].command).toBe('dotnet');
        expect(calls[0].args).toEqual(['--list-sdks']);
        expect(calls[0].env?.DOTNET_NOLOGO).toBe('1');
    });

    it('not-found: dotnet is not on the PATH', async () => {
        const status = await detectDotnetSdk(runnerRejecting(new CommandError('not found', 'ENOENT')));

        expect(status).toMatchObject({ kind: 'missing', reason: 'not-found' });
    });

    it('not-found: any other start failure', async () => {
        const status = await detectDotnetSdk(runnerRejecting(new Error('EACCES')));

        expect(status).toMatchObject({ kind: 'missing', reason: 'not-found' });
        expect(status.kind === 'missing' && status.detail).toContain('EACCES');
    });

    it('no-sdk: only a runtime is installed', async () => {
        expect(await detectDotnetSdk(runnerReturning({ stdout: '' }))).toMatchObject({ kind: 'missing', reason: 'no-sdk' });
        expect(await detectDotnetSdk(runnerReturning({ exitCode: 1, stderr: 'No .NET SDKs were found.' })))
            .toMatchObject({ kind: 'missing', reason: 'no-sdk' });
    });

    it('failed: a non-zero exit with another error', async () => {
        const status = await detectDotnetSdk(runnerReturning({ exitCode: 1, stderr: '\nError: corrupt install\nmore details' }));

        expect(status).toEqual({ kind: 'missing', reason: 'failed', detail: '`dotnet --list-sdks` failed: Error: corrupt install' });
    });

    it('too-old: the newest SDK is 9', async () => {
        const status = await detectDotnetSdk(runnerReturning({ stdout: '8.0.428 [x]\n9.0.100 [x]\n' }));

        expect(status).toEqual({ kind: 'missing', reason: 'too-old', detail: 'the newest installed .NET SDK is 9.0.100', version: '9.0.100' });
    });

    it('timeout', async () => {
        const status = await detectDotnetSdk(runnerRejecting(new CommandError('slow', 'ETIMEDOUT')));

        expect(status).toMatchObject({ kind: 'missing', reason: 'timeout' });
    });
});

describe('runCommand', () => {
    it('captures stdout and the exit code', async () => {
        const result = await runCommand(process.execPath, ['-e', 'process.stdout.write("hello")'], { timeoutMs: 10_000 });

        expect(result).toEqual({ exitCode: 0, stdout: 'hello', stderr: '' });
    });

    it('resolves with a non-zero exit code and stderr', async () => {
        const result = await runCommand(process.execPath, ['-e', 'process.stderr.write("bad"); process.exit(3)'], { timeoutMs: 10_000 });

        expect(result).toEqual({ exitCode: 3, stdout: '', stderr: 'bad' });
    });

    it('passes arguments verbatim, without a shell', async () => {
        const arg = 'a b;c&d "e"';
        const result = await runCommand(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', arg], { timeoutMs: 10_000 });

        expect(result.stdout).toBe(arg);
    });

    it('passes cwd and env', async () => {
        const result = await runCommand(process.execPath, ['-e', 'process.stdout.write(process.env.ALCOPS_TEST ?? "")'], {
            timeoutMs: 10_000,
            env: { ...process.env, ALCOPS_TEST: 'yes' },
        });

        expect(result.stdout).toBe('yes');
    });

    it('rejects with ETIMEDOUT when the process runs too long', async () => {
        const promise = runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 });

        await expect(promise).rejects.toMatchObject({ name: 'CommandError', code: 'ETIMEDOUT' });
    });

    it('reports too much output separately from a timeout', async () => {
        const promise = runCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(5000))'], { timeoutMs: 10_000, maxBufferBytes: 1000 });

        await expect(promise).rejects.toMatchObject({ name: 'CommandError', code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
        await expect(promise).rejects.toThrow('more output than allowed');
    });

    it('rejects with ENOENT for an unknown command', async () => {
        const promise = runCommand('alcops-command-that-does-not-exist', [], { timeoutMs: 10_000 });

        await expect(promise).rejects.toMatchObject({ name: 'CommandError', code: 'ENOENT' });
    });
});
