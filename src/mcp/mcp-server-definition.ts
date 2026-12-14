import * as fs from 'fs';
import * as path from 'path';
import { CODE_ANALYSIS_DLL } from '../analyzers-layout.js';
import type { UpdateChannel } from '../settings.js';

/** Label of the server in VS Code (`MCP: List Servers`, tools picker). */
export const MCP_SERVER_LABEL = 'ALCops';

/** Microsoft's AL MCP server, shipped next to the compiler in the AL Language extension 18+. */
export const ALMCP_DLL = 'almcp.dll';

/**
 * Where the MCP server gets the AL development tools (compiler, cops, `almcp`) from:
 * - `setting`: `alcops.mcp.devToolsPath`
 * - `al-extension`: the AL Language extension's analyzers folder (`bin` on AL 18+);
 *   `analyzersInstalled` tells whether the ALCops analyzers this extension installs are there yet
 * - `server-probe`: nothing passed; the server probes the global .NET tools and downloads
 *   the ALCops analyzers itself
 */
export type DevToolsSource =
    | { kind: 'setting'; path: string }
    | { kind: 'al-extension'; path: string; analyzersInstalled: boolean }
    | { kind: 'server-probe' };

/** Inputs of {@link resolveDevToolsSource}. */
export interface ResolveDevToolsOptions {
    settingPath: string | undefined;
    alAnalyzersDir: string | null | undefined;
    fileExists?: (filePath: string) => boolean;
    /** File names in a folder; [] when it cannot be read. */
    listDir?: (dir: string) => string[];
}

/** File names in a folder, or [] when it cannot be read. */
export function listDirSafe(dir: string): string[] {
    try {
        return fs.readdirSync(dir);
    } catch {
        return [];
    }
}

/** True when the folder holds at least one ALCops analyzer DLL (`ALCops.*.dll`). */
export function hasAlcopsAnalyzers(dir: string, listDir: (dir: string) => string[] = listDirSafe): boolean {
    return listDir(dir).some(name => /^ALCops\..+\.dll$/i.test(name));
}

/**
 * Pick the DevTools source: the setting wins; then the AL extension's analyzers folder when it
 * holds both the compiler (`Microsoft.Dynamics.Nav.CodeAnalysis.dll`) and `almcp.dll`; else
 * leave it to the server.
 */
export function resolveDevToolsSource(options: ResolveDevToolsOptions): DevToolsSource {
    const { settingPath, alAnalyzersDir, fileExists = fs.existsSync, listDir = listDirSafe } = options;
    if (settingPath) {
        return { kind: 'setting', path: settingPath };
    }
    if (alAnalyzersDir
        && fileExists(path.join(alAnalyzersDir, CODE_ANALYSIS_DLL))
        && fileExists(path.join(alAnalyzersDir, ALMCP_DLL))) {
        return { kind: 'al-extension', path: alAnalyzersDir, analyzersInstalled: hasAlcopsAnalyzers(alAnalyzersDir, listDir) };
    }
    return { kind: 'server-probe' };
}

/** Human-readable DevTools source for the log and the version information. */
export function describeDevToolsSource(source: DevToolsSource): string {
    switch (source.kind) {
        case 'setting':
            return `alcops.mcp.devToolsPath (${source.path})`;
        case 'al-extension':
            return source.analyzersInstalled
                ? `AL Language extension (${source.path})`
                : `AL Language extension (${source.path}), ALCops analyzers provisioned by the server`;
        case 'server-probe':
            return 'detected by the MCP server';
    }
}

/** Value of `--alcops-analyzers` when the server provisions the analyzers itself. */
export type AnalyzersMode = 'latest' | 'prerelease';

/** The stable channel follows the latest stable analyzers, beta and alpha follow pre-releases. */
export function mapChannelToAnalyzersMode(channel: UpdateChannel): AnalyzersMode {
    return channel === 'stable' ? 'latest' : 'prerelease';
}

/** Inputs of {@link buildLaunchSpec}. */
export interface LaunchSpecOptions {
    executable: string;
    /** Version of the managed tool; undefined for a custom server. */
    version: string | undefined;
    /** Installed ALCops.Analyzers version (from the manifest), folded into the definition version. */
    analyzersVersion?: string | null;
    /** File system paths of the workspace folders, in order; at least one. */
    workspaceFolders: readonly string[];
    devTools: DevToolsSource;
    channel: UpdateChannel;
    proxyAlmcp: boolean;
    additionalArgs: readonly string[];
}

/** How VS Code starts the server (stdio, no shell). */
export interface LaunchSpec {
    label: string;
    command: string;
    args: string[];
    cwd: string;
    version: string | undefined;
}

/**
 * The definition version VS Code compares to offer a tool refresh: the tool version, plus the
 * installed analyzers version as build metadata (`0.2.0+analyzers.1.4.0`), so an analyzers
 * install also changes it. `custom+analyzers.<v>` for a custom server; undefined when neither is known.
 */
export function buildDefinitionVersion(toolVersion: string | undefined, analyzersVersion: string | null | undefined): string | undefined {
    if (!analyzersVersion) {
        return toolVersion;
    }
    return `${toolVersion ?? 'custom'}+analyzers.${analyzersVersion}`;
}

/**
 * Build the command line of the server. Argument order: `--projects` with every workspace
 * folder, the DevTools arguments, `--no-proxy` when the almcp proxy is off, then the user's
 * additional arguments. Paths are passed verbatim: VS Code spawns the server without a shell.
 */
export function buildLaunchSpec(options: LaunchSpecOptions): LaunchSpec {
    const { executable, version, analyzersVersion, workspaceFolders, devTools, channel, proxyAlmcp, additionalArgs } = options;
    if (workspaceFolders.length === 0) {
        throw new Error('buildLaunchSpec needs at least one workspace folder.');
    }

    const args = ['--projects', workspaceFolders.join(';')];
    switch (devTools.kind) {
        case 'setting':
            args.push('--devtools-path', devTools.path);
            break;
        case 'al-extension':
            // Once the ALCops analyzers are installed into this folder, the server must not provision them again
            args.push('--devtools-path', devTools.path, '--alcops-analyzers',
                devTools.analyzersInstalled ? 'off' : mapChannelToAnalyzersMode(channel));
            break;
        case 'server-probe':
            args.push('--alcops-analyzers', mapChannelToAnalyzersMode(channel));
            break;
    }
    if (!proxyAlmcp) {
        args.push('--no-proxy');
    }
    args.push(...additionalArgs);

    return {
        label: MCP_SERVER_LABEL,
        command: executable,
        args,
        cwd: workspaceFolders[0],
        version: buildDefinitionVersion(version, analyzersVersion),
    };
}
