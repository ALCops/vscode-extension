import { describe, it, expect, vi } from 'vitest';

vi.mock('vscode', () => ({
    version: '1.125.0',
    extensions: {
        getExtension: () => ({ packageJSON: { version: '0.0.0-test' } }),
    },
    workspace: {
        getConfiguration: () => ({
            get: (_key: string, fallback: string) => fallback,
            inspect: () => undefined,
        }),
    },
}));

vi.mock('../src/al-extension-handler.js', () => ({
    getALExtension: () => null,
    getAnalyzersPath: () => null,
}));

import { formatTooltipMarkdown, formatClipboardText, formatVersionBanner, gatherVersionInfo } from '../src/version-info.js';
import type { VersionInfo, EnvironmentInfo } from '../src/version-info.js';

const env: EnvironmentInfo = {
    vscodeVersion: '1.125.0',
    platform: 'win32',
    arch: 'x64',
    osType: 'Windows_NT',
    osRelease: '10.0.26200',
};

/** No MCP state passed: the MCP lines are left out. */
const noMcp = {
    mcpServerVersion: null,
    mcpServerSource: null,
    mcpDevToolsSource: null,
    dotnetSdkVersion: null,
} as const;

const installed: VersionInfo = {
    ...noMcp,
    extensionVersion: '1.3.3',
    analyzersVersion: '0.9.2',
    channel: 'stable',
    alExtensionVersion: '18.0.123456',
    analyzersPath: 'C:\\ext\\al\\bin',
    downloadedAt: '2026-09-01T10:00:00.000Z',
    targetFramework: 'net8.0',
};

const notInstalled: VersionInfo = {
    ...noMcp,
    extensionVersion: '1.3.3',
    analyzersVersion: null,
    channel: 'beta',
    alExtensionVersion: '18.0.123456',
    analyzersPath: 'C:\\ext\\al\\bin',
    downloadedAt: null,
    targetFramework: null,
};

const alMissing: VersionInfo = {
    ...noMcp,
    extensionVersion: '1.3.3',
    analyzersVersion: null,
    channel: 'stable',
    alExtensionVersion: null,
    analyzersPath: null,
    downloadedAt: null,
    targetFramework: null,
};

describe('formatTooltipMarkdown', () => {
    it('lists all versions when everything is installed', () => {
        const tooltip = formatTooltipMarkdown(installed, 3);

        expect(tooltip).toContain('**ALCops**');
        expect(tooltip).toContain('Extension: v1.3.3');
        expect(tooltip).toContain('Analyzers: v0.9.2 (stable channel)');
        expect(tooltip).toContain('AL Language: v18.0.123456');
        expect(tooltip).toContain('Click to select Code Analyzers (3 active)');
    });

    it('uses markdown line breaks between the version lines', () => {
        expect(formatTooltipMarkdown(installed, 1)).toContain('**ALCops**  \nExtension: v1.3.3');
    });

    it('reports the configured channel', () => {
        expect(formatTooltipMarkdown({ ...installed, channel: 'alpha' }, 0)).toContain('(alpha channel)');
    });

    it('shows "not installed" when the analyzers are missing', () => {
        const tooltip = formatTooltipMarkdown(notInstalled, 0);

        expect(tooltip).toContain('Analyzers: not installed');
        expect(tooltip).toContain('AL Language: v18.0.123456');
        expect(tooltip).toContain('Click to select Code Analyzers (0 active)');
    });

    it('shows "not installed" when the AL extension is missing', () => {
        const tooltip = formatTooltipMarkdown(alMissing, 0);

        expect(tooltip).toContain('Analyzers: not installed');
        expect(tooltip).toContain('AL Language: not installed');
    });
});

describe('formatClipboardText', () => {
    it('includes every detail when the analyzers are installed', () => {
        expect(formatClipboardText(installed, env)).toBe([
            'ALCops extension: 1.3.3',
            'ALCops.Analyzers: 0.9.2 (channel: stable)',
            'AL Language extension: 18.0.123456',
            'VS Code: 1.125.0',
            'OS: win32 x64 (Windows_NT 10.0.26200)',
            'Analyzers path: C:\\ext\\al\\bin',
            'Downloaded at: 2026-09-01T10:00:00.000Z',
            'Target framework: net8.0',
        ].join('\n'));
    });

    it('omits the download and framework lines when not installed', () => {
        const text = formatClipboardText(notInstalled, env);

        expect(text).toContain('ALCops.Analyzers: not installed');
        expect(text).not.toContain('Downloaded at:');
        expect(text).not.toContain('Target framework:');
    });

    it('reports the missing AL extension and analyzers path', () => {
        const text = formatClipboardText(alMissing, env);

        expect(text).toContain('AL Language extension: not installed');
        expect(text).toContain('Analyzers path: not installed');
    });

    it('falls back to the live environment when none is passed', () => {
        expect(formatClipboardText(installed)).toContain('VS Code: 1.125.0');
    });
});

describe('formatVersionBanner', () => {
    it('summarizes all three versions on one line', () => {
        expect(formatVersionBanner(installed)).toBe(
            'Extension v1.3.3 | ALCops.Analyzers v0.9.2 (stable channel) | AL Language v18.0.123456'
        );
    });

    it('reports missing components', () => {
        expect(formatVersionBanner(alMissing)).toBe(
            'Extension v1.3.3 | ALCops.Analyzers not installed | AL Language not installed'
        );
    });
});

describe('MCP server lines', () => {
    const managed: VersionInfo = {
        ...installed,
        mcpServerVersion: '0.2.0',
        mcpServerSource: 'managed',
        mcpDevToolsSource: 'AL Language extension (C:\\ext\\al\\bin)',
        dotnetSdkVersion: '10.0.100',
    };
    const notInstalledMcp: VersionInfo = { ...installed, mcpServerSource: 'managed', mcpDevToolsSource: 'detected by the MCP server' };
    const custom: VersionInfo = { ...installed, mcpServerSource: 'custom', mcpDevToolsSource: 'alcops.mcp.devToolsPath (/opt/devtools)', dotnetSdkVersion: null };
    const disabled: VersionInfo = { ...installed, mcpServerSource: 'disabled' };

    it('tooltip: installed, not installed, custom, disabled', () => {
        expect(formatTooltipMarkdown(managed, 1)).toContain('AL Language: v18.0.123456  \nMCP server: v0.2.0 (managed)\n\n');
        expect(formatTooltipMarkdown(notInstalledMcp, 1)).toContain('MCP server: not installed');
        expect(formatTooltipMarkdown(custom, 1)).toContain('MCP server: custom (alcops.mcp.serverPath)');
        expect(formatTooltipMarkdown(disabled, 1)).toContain('MCP server: disabled');
        expect(formatTooltipMarkdown({ ...installed, mcpServerSource: 'unavailable' }, 1))
            .toContain('MCP server: unavailable (VS Code has no MCP server API)');
    });

    it('tooltip: no MCP line without MCP state', () => {
        expect(formatTooltipMarkdown(installed, 1)).not.toContain('MCP server');
    });

    it('clipboard: adds the MCP server and .NET SDK lines last', () => {
        expect(formatClipboardText(managed, env).split('\n').slice(-2)).toEqual([
            'ALCops MCP server: v0.2.0 (managed); DevTools: AL Language extension (C:\\ext\\al\\bin)',
            '.NET SDK: 10.0.100',
        ]);
        expect(formatClipboardText(notInstalledMcp, env)).toContain('ALCops MCP server: not installed; DevTools: detected by the MCP server');
        expect(formatClipboardText(custom, env)).toContain('.NET SDK: not detected');
        expect(formatClipboardText(disabled, env).split('\n').slice(-2)).toEqual([
            'ALCops MCP server: disabled',
            '.NET SDK: not detected',
        ]);
    });

    it('clipboard: no MCP lines without MCP state', () => {
        expect(formatClipboardText(installed, env)).not.toContain('MCP server');
        expect(formatClipboardText(installed, env)).not.toContain('.NET SDK');
    });

    it('banner: appends the MCP server state', () => {
        expect(formatVersionBanner(managed)).toBe(
            'Extension v1.3.3 | ALCops.Analyzers v0.9.2 (stable channel) | AL Language v18.0.123456 | MCP server v0.2.0 (managed)'
        );
        expect(formatVersionBanner(notInstalledMcp)).toContain('| MCP server not installed');
        expect(formatVersionBanner(disabled)).toContain('| MCP server disabled');
    });

    it('gatherVersionInfo copies the MCP state', () => {
        const info = gatherVersionInfo({
            enabled: true,
            serverVersion: '0.2.0',
            serverSource: 'managed',
            serverPath: '/tools/alcops-mcp',
            devToolsSource: 'detected by the MCP server',
            sdkVersion: '10.0.100',
        });

        expect(info).toMatchObject({
            mcpServerVersion: '0.2.0',
            mcpServerSource: 'managed',
            mcpDevToolsSource: 'detected by the MCP server',
            dotnetSdkVersion: '10.0.100',
        });
        expect(gatherVersionInfo()).toMatchObject(noMcp);
    });
});
