import * as path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
    buildLaunchSpec,
    describeDevToolsSource,
    mapChannelToAnalyzersMode,
    resolveDevToolsSource,
    type LaunchSpecOptions,
} from '../src/mcp/mcp-server-definition.js';

const AL_BIN = path.join('ext', 'ms-dynamics-smb.al-18.0.1', 'bin');

function existing(...files: string[]): (filePath: string) => boolean {
    return filePath => files.some(file => path.join(AL_BIN, file) === filePath);
}

describe('resolveDevToolsSource', () => {
    const both = existing('Microsoft.Dynamics.Nav.CodeAnalysis.dll', 'almcp.dll');

    it('the setting wins over the AL extension', () => {
        expect(resolveDevToolsSource({ settingPath: '/devtools', alAnalyzersDir: AL_BIN, fileExists: both }))
            .toEqual({ kind: 'setting', path: '/devtools' });
    });

    it('uses the AL extension folder when it has the compiler and almcp', () => {
        expect(resolveDevToolsSource({ settingPath: undefined, alAnalyzersDir: AL_BIN, fileExists: both }))
            .toEqual({ kind: 'al-extension', path: AL_BIN });
    });

    it('leaves it to the server when almcp is missing (AL 17 and older)', () => {
        expect(resolveDevToolsSource({
            settingPath: undefined,
            alAnalyzersDir: AL_BIN,
            fileExists: existing('Microsoft.Dynamics.Nav.CodeAnalysis.dll'),
        })).toEqual({ kind: 'server-probe' });
    });

    it('leaves it to the server when the compiler is missing', () => {
        expect(resolveDevToolsSource({ settingPath: undefined, alAnalyzersDir: AL_BIN, fileExists: existing('almcp.dll') }))
            .toEqual({ kind: 'server-probe' });
    });

    it('leaves it to the server without the AL extension', () => {
        expect(resolveDevToolsSource({ settingPath: undefined, alAnalyzersDir: null, fileExists: both }))
            .toEqual({ kind: 'server-probe' });
    });
});

describe('describeDevToolsSource', () => {
    it('names every source', () => {
        expect(describeDevToolsSource({ kind: 'setting', path: '/d' })).toBe('alcops.mcp.devToolsPath (/d)');
        expect(describeDevToolsSource({ kind: 'al-extension', path: '/al/bin' })).toBe('AL Language extension (/al/bin)');
        expect(describeDevToolsSource({ kind: 'server-probe' })).toBe('detected by the MCP server');
    });
});

describe('mapChannelToAnalyzersMode', () => {
    it('maps stable to latest and beta/alpha to prerelease', () => {
        expect(mapChannelToAnalyzersMode('stable')).toBe('latest');
        expect(mapChannelToAnalyzersMode('beta')).toBe('prerelease');
        expect(mapChannelToAnalyzersMode('alpha')).toBe('prerelease');
    });
});

describe('buildLaunchSpec', () => {
    const base: LaunchSpecOptions = {
        executable: 'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\globalStorage\\arthurvdv.alcops\\mcp-tools\\alcops-mcp.exe',
        version: '0.2.0',
        workspaceFolders: ['C:\\src\\My App'],
        devTools: { kind: 'al-extension', path: 'C:\\ext\\al\\bin' },
        channel: 'stable',
        proxyAlmcp: true,
        additionalArgs: [],
    };

    it('al-extension: passes the folder and turns off the analyzer provisioning', () => {
        expect(buildLaunchSpec(base)).toEqual({
            label: 'ALCops',
            command: base.executable,
            args: ['--projects', 'C:\\src\\My App', '--devtools-path', 'C:\\ext\\al\\bin', '--alcops-analyzers', 'off'],
            cwd: 'C:\\src\\My App',
            version: '0.2.0',
        });
    });

    it('setting: only passes the folder', () => {
        expect(buildLaunchSpec({ ...base, devTools: { kind: 'setting', path: '/opt/devtools' } }).args)
            .toEqual(['--projects', 'C:\\src\\My App', '--devtools-path', '/opt/devtools']);
    });

    it('server-probe: provisions the analyzers of the channel', () => {
        expect(buildLaunchSpec({ ...base, devTools: { kind: 'server-probe' } }).args)
            .toEqual(['--projects', 'C:\\src\\My App', '--alcops-analyzers', 'latest']);
        expect(buildLaunchSpec({ ...base, devTools: { kind: 'server-probe' }, channel: 'alpha' }).args)
            .toEqual(['--projects', 'C:\\src\\My App', '--alcops-analyzers', 'prerelease']);
    });

    it('joins all workspace folders with ; and runs in the first one', () => {
        const spec = buildLaunchSpec({ ...base, workspaceFolders: ['/src/a', '/src/b', '/src/c'] });

        expect(spec.args.slice(0, 2)).toEqual(['--projects', '/src/a;/src/b;/src/c']);
        expect(spec.cwd).toBe('/src/a');
    });

    it('adds --no-proxy when the almcp proxy is off', () => {
        expect(buildLaunchSpec({ ...base, proxyAlmcp: false }).args)
            .toEqual(['--projects', 'C:\\src\\My App', '--devtools-path', 'C:\\ext\\al\\bin', '--alcops-analyzers', 'off', '--no-proxy']);
    });

    it('appends the additional arguments last', () => {
        const args = buildLaunchSpec({ ...base, proxyAlmcp: false, additionalArgs: ['--verbose', '--x=y z'] }).args;

        expect(args.slice(-3)).toEqual(['--no-proxy', '--verbose', '--x=y z']);
    });

    it('passes the version through, also when unknown', () => {
        expect(buildLaunchSpec({ ...base, version: '0.3.0-alpha.5' }).version).toBe('0.3.0-alpha.5');
        expect(buildLaunchSpec({ ...base, version: undefined }).version).toBeUndefined();
    });

    it('keeps paths with spaces verbatim, without quotes', () => {
        const spec = buildLaunchSpec({ ...base, devTools: { kind: 'setting', path: 'C:\\Program Files\\AL Tools' } });

        expect(spec.args).toContain('C:\\Program Files\\AL Tools');
        expect(spec.command).toBe(base.executable);
    });

    it('throws without a workspace folder', () => {
        expect(() => buildLaunchSpec({ ...base, workspaceFolders: [] })).toThrow();
    });
});
