import * as fs from 'fs';
import * as path from 'path';
import { compare, valid } from 'semver';
import { dotnetEnv, runCommand, type CommandRunner } from './dotnet-cli.js';

/** NuGet package id of the ALCops MCP server (a .NET tool). */
export const MCP_PACKAGE_ID = 'ALCops.Mcp';
/** Command name of the tool, i.e. the name of its shim in the tool path. */
export const MCP_COMMAND_NAME = 'alcops-mcp';
/** Folder below the extension's global storage that serves as the `--tool-path`. */
export const MCP_TOOL_DIR = 'mcp-tools';
/** nuget.org, added as a source so the install works next to internal-only NuGet configurations. */
export const NUGET_ORG_SOURCE = 'https://api.nuget.org/v3/index.json';
/** Timeout of `dotnet tool install` (it downloads the package and its dependencies). */
export const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

/** Number of output lines quoted in the error of a failed install. */
const ERROR_TAIL_LINES = 15;

/** An installed ALCops MCP server tool. */
export interface InstalledMcpTool {
    version: string;
    /** The shim that starts the server: `<toolPath>/alcops-mcp[.exe]`. */
    executable: string;
}

/** The `--tool-path` of the managed install: `<globalStorage>/mcp-tools`. */
export function getToolPath(globalStorageDir: string): string {
    return path.join(globalStorageDir, MCP_TOOL_DIR);
}

/** The shim in the tool path; `.exe` on Windows, no extension elsewhere. */
export function getExecutablePath(toolPath: string, platform: NodeJS.Platform = process.platform): string {
    return path.join(toolPath, platform === 'win32' ? `${MCP_COMMAND_NAME}.exe` : MCP_COMMAND_NAME);
}

/** The folder whose subfolders are the installed versions: `<toolPath>/.store/alcops.mcp`. */
function getStorePackageDir(toolPath: string): string {
    return path.join(toolPath, '.store', MCP_PACKAGE_ID.toLowerCase());
}

/**
 * Read the installed tool from the tool path without running `dotnet`: the version is the
 * name of a folder in `.store/alcops.mcp/` (semver-valid names only, the highest wins).
 * Returns null when nothing is installed, the store is unreadable, or the shim is missing.
 */
export function readInstalledTool(toolPath: string, platform: NodeJS.Platform = process.platform): InstalledMcpTool | null {
    const executable = getExecutablePath(toolPath, platform);
    if (!fs.existsSync(executable)) {
        return null;
    }

    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(getStorePackageDir(toolPath), { withFileTypes: true });
    } catch {
        return null;
    }

    const versions = entries
        .filter(entry => entry.isDirectory() && valid(entry.name) !== null)
        .map(entry => entry.name)
        .sort(compare);
    const version = versions.at(-1);
    return version ? { version, executable } : null;
}

/** Arguments of the one command that installs, updates or downgrades the tool. */
export function buildInstallArgs(version: string, toolPath: string): string[] {
    return ['tool', 'install', MCP_PACKAGE_ID, '--tool-path', toolPath, '--version', version, '--allow-downgrade', '--add-source', NUGET_ORG_SOURCE];
}

/** Options of {@link installMcpTool}. */
export interface InstallMcpToolOptions {
    version: string;
    toolPath: string;
    run?: CommandRunner;
    platform?: NodeJS.Platform;
}

/** The last lines of the process output, for an error message. */
function outputTail(stdout: string, stderr: string): string {
    const text = (stderr.trim() || stdout.trim());
    return text.split(/\r?\n/).slice(-ERROR_TAIL_LINES).join('\n');
}

/**
 * Install, update or downgrade the tool to `version` with
 * `dotnet tool install ALCops.Mcp --tool-path <toolPath> --version <v> --allow-downgrade`.
 * Runs in the tool path, so no `global.json` of a workspace selects the SDK.
 * Success is decided by what is on disk afterwards, not by the exit code, so
 * "already installed" counts as success. Throws when `version` is not installed afterwards,
 * with the tail of the output, or when `dotnet` cannot run.
 */
export async function installMcpTool(options: InstallMcpToolOptions): Promise<InstalledMcpTool> {
    const { version, toolPath, run = runCommand, platform = process.platform } = options;
    fs.mkdirSync(toolPath, { recursive: true });

    const result = await run('dotnet', buildInstallArgs(version, toolPath), {
        timeoutMs: INSTALL_TIMEOUT_MS,
        cwd: toolPath,
        env: dotnetEnv(),
    });

    const installed = readInstalledTool(toolPath, platform);
    if (installed && installed.version.toLowerCase() === version.toLowerCase()) {
        return installed;
    }

    const found = installed ? ` (found v${installed.version})` : '';
    const tail = outputTail(result.stdout, result.stderr);
    throw new Error(`dotnet tool install did not install ${MCP_PACKAGE_ID} v${version}${found}, exit code ${result.exitCode}${tail ? `:\n${tail}` : '.'}`);
}
