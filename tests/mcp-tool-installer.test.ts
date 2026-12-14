import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
    buildInstallArgs,
    getExecutablePath,
    getToolPath,
    installMcpTool,
    readInstalledTool,
    INSTALL_TIMEOUT_MS,
} from '../src/mcp/mcp-tool-installer.js';
import type { CommandRunner, RunOptions } from '../src/mcp/dotnet-cli.js';

describe('paths', () => {
    it('puts the tool path below the global storage', () => {
        expect(getToolPath(path.join('storage', 'arthurvdv.alcops'))).toBe(path.join('storage', 'arthurvdv.alcops', 'mcp-tools'));
    });

    it('adds .exe to the shim on Windows only', () => {
        expect(getExecutablePath('tools', 'win32')).toBe(path.join('tools', 'alcops-mcp.exe'));
        expect(getExecutablePath('tools', 'linux')).toBe(path.join('tools', 'alcops-mcp'));
        expect(getExecutablePath('tools', 'darwin')).toBe(path.join('tools', 'alcops-mcp'));
    });
});

describe('buildInstallArgs', () => {
    it('installs, updates or downgrades with one command', () => {
        expect(buildInstallArgs('0.3.0-alpha.5', '/storage/mcp-tools')).toEqual([
            'tool', 'install', 'ALCops.Mcp', '--tool-path', '/storage/mcp-tools', '--version', '0.3.0-alpha.5', '--allow-downgrade',
            '--add-source', 'https://api.nuget.org/v3/index.json',
        ]);
    });
});

describe('tool path on disk', () => {
    let toolPath: string;

    function addVersion(name: string): void {
        fs.mkdirSync(path.join(toolPath, '.store', 'alcops.mcp', name), { recursive: true });
    }

    function addShim(platform: NodeJS.Platform = 'linux'): void {
        fs.mkdirSync(toolPath, { recursive: true });
        fs.writeFileSync(getExecutablePath(toolPath, platform), '');
    }

    beforeEach(() => {
        toolPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-mcp-')), 'mcp-tools');
    });

    afterEach(() => {
        fs.rmSync(path.dirname(toolPath), { recursive: true, force: true });
    });

    describe('readInstalledTool', () => {
        it('returns null when the tool path does not exist', () => {
            expect(readInstalledTool(toolPath, 'linux')).toBeNull();
        });

        it('returns the installed version and the shim', () => {
            addShim('win32');
            addVersion('0.2.0');

            expect(readInstalledTool(toolPath, 'win32')).toEqual({
                version: '0.2.0',
                executable: path.join(toolPath, 'alcops-mcp.exe'),
            });
        });

        it('takes the highest of two versions', () => {
            addShim();
            addVersion('0.3.0-alpha.5');
            addVersion('0.2.0');
            addVersion('0.3.0-alpha.10');

            expect(readInstalledTool(toolPath, 'linux')?.version).toBe('0.3.0-alpha.10');
        });

        it('ignores folders that are no version and files', () => {
            addShim();
            addVersion('0.2.0');
            addVersion('junk');
            fs.writeFileSync(path.join(toolPath, '.store', 'alcops.mcp', '9.9.9'), '');

            expect(readInstalledTool(toolPath, 'linux')?.version).toBe('0.2.0');
        });

        it('returns null when the shim is missing', () => {
            addVersion('0.2.0');

            expect(readInstalledTool(toolPath, 'linux')).toBeNull();
            expect(readInstalledTool(toolPath, 'win32')).toBeNull();
        });

        it('returns null when the store has no version', () => {
            addShim();

            expect(readInstalledTool(toolPath, 'linux')).toBeNull();
        });
    });

    describe('installMcpTool', () => {
        interface Call { command: string; args: readonly string[]; options: RunOptions }

        function fakeDotnet(effect: () => void, result = { exitCode: 0, stdout: '', stderr: '' }): { run: CommandRunner; calls: Call[] } {
            const calls: Call[] = [];
            const run: CommandRunner = (command, args, options) => {
                calls.push({ command, args, options });
                effect();
                return Promise.resolve(result);
            };
            return { run, calls };
        }

        it('runs dotnet tool install in the tool path and returns the installed tool', async () => {
            const { run, calls } = fakeDotnet(() => {
                addShim();
                addVersion('0.2.0');
            });

            const installed = await installMcpTool({ version: '0.2.0', toolPath, run, platform: 'linux' });

            expect(installed).toEqual({ version: '0.2.0', executable: path.join(toolPath, 'alcops-mcp') });
            expect(calls).toHaveLength(1);
            expect(calls[0].command).toBe('dotnet');
            expect(calls[0].args).toEqual(buildInstallArgs('0.2.0', toolPath));
            expect(calls[0].options.cwd).toBe(toolPath);
            expect(calls[0].options.timeoutMs).toBe(INSTALL_TIMEOUT_MS);
            expect(calls[0].options.env?.DOTNET_CLI_UI_LANGUAGE).toBe('en');
        });

        it('treats "already installed" as success, whatever the exit code', async () => {
            addShim();
            addVersion('0.2.0');
            const { run } = fakeDotnet(() => { /* nothing changes */ }, { exitCode: 1, stdout: "Tool 'alcops.mcp' is already installed.", stderr: '' });

            expect(await installMcpTool({ version: '0.2.0', toolPath, run, platform: 'linux' })).toMatchObject({ version: '0.2.0' });
        });

        it('throws with the output tail when the version is not installed afterwards', async () => {
            const { run } = fakeDotnet(() => { /* nothing installed */ }, {
                exitCode: 1,
                stdout: 'some output',
                stderr: 'error NU1101: Unable to find package ALCops.Mcp.',
            });

            await expect(installMcpTool({ version: '0.2.0', toolPath, run, platform: 'linux' }))
                .rejects.toThrow(/did not install ALCops\.Mcp v0\.2\.0, exit code 1:\nerror NU1101/);
        });

        it('throws when another version is installed afterwards', async () => {
            addShim();
            addVersion('0.2.0');
            const { run } = fakeDotnet(() => { /* the locked shim kept the old version */ }, { exitCode: 1, stdout: '', stderr: 'Access denied' });

            await expect(installMcpTool({ version: '0.3.0', toolPath, run, platform: 'linux' }))
                .rejects.toThrow('(found v0.2.0)');
        });

        it('propagates a dotnet start failure', async () => {
            const run: CommandRunner = () => Promise.reject(new Error('spawn dotnet ENOENT'));

            await expect(installMcpTool({ version: '0.2.0', toolPath, run, platform: 'linux' })).rejects.toThrow('ENOENT');
        });
    });
});
