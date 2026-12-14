import * as os from 'os';
import * as vscode from 'vscode';
import { readManifest } from './manifest-manager.js';
import { getALExtension, getAnalyzersPath, type ExtensionPackageJson } from './al-extension-handler.js';
import { getUpdateSettings } from './settings.js';
import type { McpVersionState } from './mcp/mcp-server-manager.js';

const EXTENSION_ID = 'arthurvdv.alcops';
const NOT_INSTALLED = 'not installed';

/**
 * Everything needed to answer "which versions am I running?" - shared by the
 * status bar tooltip, the copy-to-clipboard command and the log banners.
 */
export interface VersionInfo {
    /** Version of this VS Code extension. */
    extensionVersion: string;
    /** Installed ALCops.Analyzers version, or null when not installed. */
    analyzersVersion: string | null;
    /** Configured `alcops.updates.channel` (falls back to the deprecated `alcops.versionChannel`). */
    channel: string;
    /** Version of the AL Language extension, or null when not installed. */
    alExtensionVersion: string | null;
    /** Folder the analyzer DLLs live in, or null when it cannot be resolved. */
    analyzersPath: string | null;
    /** When the analyzers were downloaded, or null when not installed. */
    downloadedAt: string | null;
    /** Target framework the analyzers were installed for, or null when not installed. */
    targetFramework: string | null;
    /** Installed version of the managed ALCops MCP server, or null. */
    mcpServerVersion: string | null;
    /** Which MCP server runs; null when unknown (no MCP state passed), which leaves the MCP lines out. */
    mcpServerSource: McpVersionState['serverSource'] | null;
    /** Where the MCP server gets the AL development tools from, or null. */
    mcpDevToolsSource: string | null;
    /** The .NET SDK found for the MCP server, or null. */
    dotnetSdkVersion: string | null;
}

/**
 * Host details included in the clipboard block. Passing these in explicitly
 * keeps {@link formatClipboardText} pure and unit-testable.
 */
export interface EnvironmentInfo {
    vscodeVersion: string;
    platform: string;
    arch: string;
    osType: string;
    osRelease: string;
}

/**
 * Collect the current version information (one manifest read).
 * @param mcp State of the MCP server (`McpServerManager.getVersionState()`); null leaves the MCP lines out.
 */
export function gatherVersionInfo(mcp: McpVersionState | null = null): VersionInfo {
    const extensionVersion = (vscode.extensions.getExtension(EXTENSION_ID)?.packageJSON as ExtensionPackageJson | undefined)?.version ?? 'unknown';
    const channel = getUpdateSettings().channel;
    const alExtensionVersion = (getALExtension()?.packageJSON as ExtensionPackageJson | undefined)?.version ?? null;
    const analyzersPath = getAnalyzersPath();
    const manifest = analyzersPath ? readManifest(analyzersPath) : null;

    // A legacy manifest created for a pending update carries the literal 'unknown'
    // placeholder; that is not an installed version.
    const analyzersVersion = manifest && manifest.alcopsVersion && manifest.alcopsVersion !== 'unknown'
        ? manifest.alcopsVersion
        : null;

    return {
        extensionVersion,
        analyzersVersion,
        channel,
        alExtensionVersion,
        analyzersPath,
        downloadedAt: analyzersVersion ? manifest?.downloadedAt ?? null : null,
        targetFramework: analyzersVersion ? manifest?.targetFramework ?? null : null,
        mcpServerVersion: mcp?.serverVersion ?? null,
        mcpServerSource: mcp?.serverSource ?? null,
        mcpDevToolsSource: mcp?.devToolsSource ?? null,
        dotnetSdkVersion: mcp?.sdkVersion ?? null,
    };
}

/**
 * Collect the host details for the clipboard block.
 */
export function gatherEnvironmentInfo(): EnvironmentInfo {
    return {
        vscodeVersion: vscode.version,
        platform: process.platform,
        arch: process.arch,
        osType: os.type(),
        osRelease: os.release(),
    };
}

/**
 * Short MCP server state: `v0.2.0 (managed)`, `custom (alcops.mcp.serverPath)`, `not installed`
 * or `disabled`; null when the MCP state is unknown.
 */
function formatMcpServer(info: VersionInfo): string | null {
    switch (info.mcpServerSource) {
        case null:
            return null;
        case 'disabled':
            return 'disabled';
        case 'unavailable':
            return 'unavailable (VS Code has no MCP server API)';
        case 'custom':
            return 'custom (alcops.mcp.serverPath)';
        case 'managed':
            return info.mcpServerVersion ? `v${info.mcpServerVersion} (managed)` : NOT_INSTALLED;
    }
}

/**
 * Markdown shown when hovering the status bar item.
 */
export function formatTooltipMarkdown(info: VersionInfo, activeCount: number): string {
    const analyzers = info.analyzersVersion
        ? `v${info.analyzersVersion} (${info.channel} channel)`
        : NOT_INSTALLED;
    const alLanguage = info.alExtensionVersion ? `v${info.alExtensionVersion}` : NOT_INSTALLED;

    const lines = [
        '**ALCops**',
        `Extension: v${info.extensionVersion}`,
        `Analyzers: ${analyzers}`,
        `AL Language: ${alLanguage}`,
    ];
    const mcpServer = formatMcpServer(info);
    if (mcpServer) {
        lines.push(`MCP server: ${mcpServer}`);
    }

    // Two trailing spaces force a markdown line break inside the tooltip.
    const header = lines.join('  \n');

    return `${header}\n\nClick to select Code Analyzers (${activeCount} active)`;
}

/**
 * Ready-to-paste diagnostics block for issue reports.
 */
export function formatClipboardText(info: VersionInfo, env: EnvironmentInfo = gatherEnvironmentInfo()): string {
    const lines = [
        `ALCops extension: ${info.extensionVersion}`,
        `ALCops.Analyzers: ${info.analyzersVersion ? `${info.analyzersVersion} (channel: ${info.channel})` : NOT_INSTALLED}`,
        `AL Language extension: ${info.alExtensionVersion ?? NOT_INSTALLED}`,
        `VS Code: ${env.vscodeVersion}`,
        `OS: ${env.platform} ${env.arch} (${env.osType} ${env.osRelease})`,
        `Analyzers path: ${info.analyzersPath ?? NOT_INSTALLED}`,
    ];

    if (info.downloadedAt) {
        lines.push(`Downloaded at: ${info.downloadedAt}`);
    }
    if (info.targetFramework) {
        lines.push(`Target framework: ${info.targetFramework}`);
    }

    const mcpServer = formatMcpServer(info);
    if (mcpServer) {
        const devTools = info.mcpDevToolsSource ? `; DevTools: ${info.mcpDevToolsSource}` : '';
        lines.push(`ALCops MCP server: ${mcpServer}${devTools}`);
        lines.push(`.NET SDK: ${info.dotnetSdkVersion ?? 'not detected'}`);
    }

    return lines.join('\n');
}

/**
 * Single-line summary written to the output channel on activation and after
 * every analyzer installation.
 */
export function formatVersionBanner(info: VersionInfo): string {
    const analyzers = info.analyzersVersion
        ? `v${info.analyzersVersion} (${info.channel} channel)`
        : NOT_INSTALLED;
    const alLanguage = info.alExtensionVersion ? `v${info.alExtensionVersion}` : NOT_INSTALLED;
    const mcpServer = formatMcpServer(info);
    const mcp = mcpServer ? ` | MCP server ${mcpServer}` : '';

    return `Extension v${info.extensionVersion} | ALCops.Analyzers ${analyzers} | AL Language ${alLanguage}${mcp}`;
}
