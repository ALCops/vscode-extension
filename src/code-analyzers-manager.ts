import { readManifest } from './manifest-manager.js';

export interface CodeAnalyzerInfo {
    label: string;
    setting: string;
    description: string;
    fileName: string;
    source: 'default' | 'alcops' | 'thirdparty';
}

/** The `al.codeAnalyzers` entry of the ALCops Common library (not an analyzer itself). */
export const COMMON_LIBRARY_SETTING = '${analyzerFolder}ALCops.Common.dll';

/** The code analyzers that ship with the AL Language extension. */
export const DEFAULT_CODE_ANALYZERS: readonly CodeAnalyzerInfo[] = [
    {
        label: 'CodeCop',
        setting: '${CodeCop}',
        description: 'AL coding guidelines and best practices',
        fileName: 'ApplicationCop.dll',
        source: 'default',
    },
    {
        label: 'UICop',
        setting: '${UICop}',
        description: 'Web client customization rules',
        fileName: 'UICop.dll',
        source: 'default',
    },
    {
        label: 'PerTenantExtensionCop',
        setting: '${PerTenantExtensionCop}',
        description: 'Per-tenant extension installation rules',
        fileName: 'PerTenantExtensionCop.dll',
        source: 'default',
    },
    {
        label: 'AppSourceCop',
        setting: '${AppSourceCop}',
        description: 'AppSource marketplace publishing requirements',
        fileName: 'AppSourceCop.dll',
        source: 'default',
    },
];

/**
 * Parses a raw `al.codeAnalyzers` value: a string array is returned without its non-string
 * entries, a (legacy) comma-separated string is split and trimmed without empty entries,
 * anything else gives an empty list.
 */
export function parseAnalyzersSetting(raw: unknown): string[] {
    if (Array.isArray(raw)) {
        return raw.filter((entry): entry is string => typeof entry === 'string');
    }
    if (typeof raw === 'string') {
        return raw.split(',').map(entry => entry.trim()).filter(entry => entry.length > 0);
    }
    return [];
}

export interface ConfigTargetInput {
    /** `inspect('codeAnalyzers').workspaceFolderValue !== undefined` */
    hasWorkspaceFolderValue: boolean;
    /** `inspect('codeAnalyzers').workspaceValue !== undefined` */
    hasWorkspaceValue: boolean;
    /** `inspect('codeAnalyzers').globalValue !== undefined` */
    hasGlobalValue: boolean;
    /** `workspace.workspaceFolders?.length ?? 0` */
    workspaceFolderCount: number;
    /** The active file belongs to one of the workspace folders. */
    activeFileInWorkspaceFolder: boolean;
}

export type ConfigTargetName = 'workspaceFolder' | 'workspace' | 'global';

/**
 * Decides where the analyzer picker writes `al.codeAnalyzers`. The rules, in order:
 *
 * 1. A value set in the WorkspaceFolder scope → `workspaceFolder`.
 * 2. A value set in the Workspace scope → `workspace`.
 * 3. A value set in the Global scope → `global` (the user's list is not copied into the
 *    workspace).
 * 4. Not set anywhere: more than one workspace folder and the active file is inside one
 *    of them → `workspaceFolder` (the folder of the active file).
 * 5. At least one workspace folder → `workspace` (for a folder opened directly this is its
 *    `.vscode/settings.json`; for a `.code-workspace` file, that file).
 * 6. No workspace → `global` (user settings).
 *
 * "Set" means the scope's value is not `undefined`: an empty string (legacy format) and an
 * empty array both count as set.
 */
export function resolveConfigTarget(input: ConfigTargetInput): ConfigTargetName {
    if (input.hasWorkspaceFolderValue) {
        return 'workspaceFolder';
    }
    if (input.hasWorkspaceValue) {
        return 'workspace';
    }
    if (input.hasGlobalValue) {
        return 'global';
    }
    if (input.workspaceFolderCount > 1 && input.activeFileInWorkspaceFolder) {
        return 'workspaceFolder';
    }
    if (input.workspaceFolderCount >= 1) {
        return 'workspace';
    }
    return 'global';
}

/**
 * Manages Code Analyzers discovery and configuration from the manifest
 */
export class CodeAnalyzersManager {
    private analyzersList: CodeAnalyzerInfo[] = [];

    /**
     * @param analyzersDir The AL extension's analyzers folder, or `null` when it cannot be
     *   resolved (only the default analyzers are available then).
     */
    constructor(private readonly analyzersDir: string | null) {
        this.loadCodeAnalyzers();
    }

    /**
     * Load Code Analyzers from the manifest file
     */
    private loadCodeAnalyzers(): void {
        const manifest = this.analyzersDir === null ? null : readManifest(this.analyzersDir);
        const customAnalyzers = (manifest?.files ?? [])
            .filter(file => !this.isCommonLibrary(file))
            .map(file => this.fileNameToCodeAnalyzerInfo(file));

        this.analyzersList = [...DEFAULT_CODE_ANALYZERS, ...customAnalyzers];
    }

    /**
     * Check if a file is the common library
     */
    private isCommonLibrary(fileName: string): boolean {
        return fileName.toLowerCase() === 'alcops.common.dll';
    }

    /**
     * Convert a file name to CodeAnalyzerInfo
     */
    private fileNameToCodeAnalyzerInfo(fileName: string): CodeAnalyzerInfo {
        // Remove 'ALCops.' prefix and '.dll' suffix
        const cleanName = fileName
            .replace(/^ALCops\./, '')
            .replace(/\.dll$/, '');

        return {
            label: cleanName,
            setting: `\${analyzerFolder}${fileName}`,
            fileName: fileName,
            description: `${cleanName} analyzer from ALCops`,
            source: 'alcops',
        };
    }

    /**
     * Reload Code Analyzers from the manifest file.
     * Call this after new analyzers have been downloaded.
     */
    refresh(): void {
        this.loadCodeAnalyzers();
    }

    /**
     * Get all available Code Analyzers
     */
    getAvailableCodeAnalyzers(): CodeAnalyzerInfo[] {
        return this.analyzersList;
    }

    /**
     * Discover third-party analyzers from the current al.codeAnalyzers setting.
     * Any entry that is not a known analyzer (defaults, ALCops manifest, Common library)
     * is treated as a third-party analyzer.
     */
    discoverThirdPartyAnalyzers(activeAnalyzers: string[]): CodeAnalyzerInfo[] {
        const knownSettings = new Set([
            ...this.analyzersList.map(a => a.setting),
            COMMON_LIBRARY_SETTING,
        ]);

        return activeAnalyzers
            .filter(entry => !knownSettings.has(entry))
            .map(entry => this.parseThirdPartyAnalyzer(entry));
    }

    /**
     * Parse a third-party analyzer setting string into CodeAnalyzerInfo
     */
    private parseThirdPartyAnalyzer(setting: string): CodeAnalyzerInfo {
        let fileName: string;
        let label: string;

        // Handle ${analyzerFolder}Name.dll format
        const analyzerFolderMatch = /^\$\{analyzerFolder\}(.+)$/.exec(setting);
        if (analyzerFolderMatch) {
            fileName = analyzerFolderMatch[1];
            label = fileName.replace(/\.dll$/i, '');
        } else {
            // Handle full/relative paths or plain names
            const segments = setting.replace(/\\/g, '/').split('/');
            fileName = segments[segments.length - 1];
            label = fileName.replace(/\.dll$/i, '') || setting;
        }

        return {
            label,
            setting,
            description: 'Third-party analyzer (detected from settings)',
            fileName,
            source: 'thirdparty',
        };
    }

    /**
     * Builds the new `al.codeAnalyzers` list from the picker selection. Every current entry that
     * is not a known analyzer (defaults, ALCops analyzers, Common library, third-party analyzers)
     * is kept in its original order, followed by the selected settings. The Common library is
     * appended once when an ALCops analyzer is selected.
     */
    processSelectedAnalyzers(selectedAnalyzers: CodeAnalyzerInfo[], currentAnalyzers: string[], thirdPartyAnalyzers: CodeAnalyzerInfo[] = []): string[] {
        const knownSettings = new Set([
            ...this.analyzersList.map(a => a.setting),
            COMMON_LIBRARY_SETTING,
            ...thirdPartyAnalyzers.map(a => a.setting),
        ]);

        const result = currentAnalyzers.filter(entry => !knownSettings.has(entry));
        result.push(...selectedAnalyzers.map(analyzer => analyzer.setting));
        if (selectedAnalyzers.some(analyzer => analyzer.source === 'alcops')) {
            result.push(COMMON_LIBRARY_SETTING);
        }
        return result;
    }

    /**
     * Count active Code Analyzers
     */
    countActiveCodeAnalyzers(activeAnalyzers: string[]): number {
        // Count all active analyzers except the Common library
        return activeAnalyzers.filter(analyzer => analyzer !== COMMON_LIBRARY_SETTING).length;
    }
}
