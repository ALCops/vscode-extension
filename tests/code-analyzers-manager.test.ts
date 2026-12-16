import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// manifest-manager.ts imports utils.ts, which imports vscode
vi.mock('vscode', () => ({}));

vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
    CodeAnalyzersManager, CodeAnalyzerInfo, COMMON_LIBRARY_SETTING, DEFAULT_CODE_ANALYZERS, ConfigTargetInput,
    parseAnalyzersSetting, resolveConfigTarget,
} from '../src/code-analyzers-manager.js';
import { MANIFEST_FILE_NAME } from '../src/manifest-manager.js';

const DEFAULT_SETTINGS = ['${CodeCop}', '${UICop}', '${PerTenantExtensionCop}', '${AppSourceCop}'];
const FOO_COP = '${analyzerFolder}ALCops.FooCop.dll';
const BAR_COP = '${analyzerFolder}ALCops.BarCop.dll';

function writeManifestFile(dir: string, files: string[]): void {
    fs.writeFileSync(path.join(dir, MANIFEST_FILE_NAME), JSON.stringify({
        alcopsVersion: '1.0.0',
        alExtensionVersion: '18.0.0',
        downloadedAt: '2026-01-01T00:00:00.000Z',
        targetFramework: 'net8.0',
        files,
    }));
}

function bySetting(manager: CodeAnalyzersManager, setting: string): CodeAnalyzerInfo {
    const analyzer = manager.getAvailableCodeAnalyzers().find(a => a.setting === setting);
    if (!analyzer) {
        throw new Error(`No analyzer with setting ${setting}`);
    }
    return analyzer;
}

let tmpDir: string;

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-analyzers-'));
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('CodeAnalyzersManager analyzer list', () => {
    it('has only the Microsoft defaults when the analyzers folder is null', () => {
        const manager = new CodeAnalyzersManager(null);
        expect(manager.getAvailableCodeAnalyzers().map(a => a.setting)).toEqual(DEFAULT_SETTINGS);
        expect(manager.getAvailableCodeAnalyzers().every(a => a.source === 'default')).toBe(true);
    });

    it('has only the Microsoft defaults when the manifest is missing', () => {
        const manager = new CodeAnalyzersManager(tmpDir);
        expect(manager.getAvailableCodeAnalyzers()).toEqual([...DEFAULT_CODE_ANALYZERS]);
    });

    it('adds the ALCops analyzers from the manifest and excludes the Common library', () => {
        writeManifestFile(tmpDir, ['ALCops.Common.dll', 'ALCops.FooCop.dll']);
        const manager = new CodeAnalyzersManager(tmpDir);

        expect(manager.getAvailableCodeAnalyzers().map(a => a.setting)).toEqual([...DEFAULT_SETTINGS, FOO_COP]);
        expect(bySetting(manager, FOO_COP)).toEqual({
            label: 'FooCop',
            setting: FOO_COP,
            fileName: 'ALCops.FooCop.dll',
            description: 'FooCop analyzer from ALCops',
            source: 'alcops',
        });
    });

    it('picks up a rewritten manifest on refresh()', () => {
        writeManifestFile(tmpDir, ['ALCops.Common.dll', 'ALCops.FooCop.dll']);
        const manager = new CodeAnalyzersManager(tmpDir);

        writeManifestFile(tmpDir, ['ALCops.Common.dll', 'ALCops.FooCop.dll', 'ALCops.BarCop.dll']);
        manager.refresh();

        expect(manager.getAvailableCodeAnalyzers().map(a => a.setting)).toEqual([...DEFAULT_SETTINGS, FOO_COP, BAR_COP]);
    });
});

describe('parseAnalyzersSetting', () => {
    it('returns a string array as is', () => {
        expect(parseAnalyzersSetting(['${CodeCop}', FOO_COP])).toEqual(['${CodeCop}', FOO_COP]);
    });

    it('drops non-string entries of an array', () => {
        expect(parseAnalyzersSetting(['${CodeCop}', 42, null, FOO_COP])).toEqual(['${CodeCop}', FOO_COP]);
    });

    it('splits a legacy comma-separated string, trims it and drops empty entries', () => {
        expect(parseAnalyzersSetting(' ${CodeCop} ,, ${UICop},  ')).toEqual(['${CodeCop}', '${UICop}']);
    });

    it.each([undefined, null, 42, {}, true])('returns an empty list for %j', (raw) => {
        expect(parseAnalyzersSetting(raw)).toEqual([]);
    });
});

describe('processSelectedAnalyzers', () => {
    let manager: CodeAnalyzersManager;

    beforeEach(() => {
        writeManifestFile(tmpDir, ['ALCops.Common.dll', 'ALCops.FooCop.dll', 'ALCops.BarCop.dll']);
        manager = new CodeAnalyzersManager(tmpDir);
    });

    it('adds the Common library once when ALCops analyzers are selected', () => {
        const result = manager.processSelectedAnalyzers(
            [bySetting(manager, '${CodeCop}'), bySetting(manager, FOO_COP), bySetting(manager, BAR_COP)],
            ['${CodeCop}', FOO_COP, COMMON_LIBRARY_SETTING],
        );
        expect(result).toEqual(['${CodeCop}', FOO_COP, BAR_COP, COMMON_LIBRARY_SETTING]);
    });

    it('removes the Common library when all ALCops analyzers are deselected', () => {
        const result = manager.processSelectedAnalyzers(
            [bySetting(manager, '${CodeCop}')],
            ['${CodeCop}', FOO_COP, COMMON_LIBRARY_SETTING],
        );
        expect(result).toEqual(['${CodeCop}']);
    });

    it('does not add the Common library for a Microsoft-only selection', () => {
        const result = manager.processSelectedAnalyzers(
            [bySetting(manager, '${CodeCop}'), bySetting(manager, '${UICop}')],
            [],
        );
        expect(result).toEqual(['${CodeCop}', '${UICop}']);
    });

    it('keeps a selected third-party analyzer and removes a deselected one', () => {
        const current = ['${CodeCop}', '${analyzerFolder}Other.dll', 'C:\\tools\\Third.dll'];
        const thirdParty = manager.discoverThirdPartyAnalyzers(current);
        const kept = thirdParty.find(a => a.setting === 'C:\\tools\\Third.dll');
        expect(kept).toBeDefined();

        const result = manager.processSelectedAnalyzers(
            [bySetting(manager, '${CodeCop}'), kept as CodeAnalyzerInfo],
            current,
            thirdParty,
        );
        expect(result).toEqual(['${CodeCop}', 'C:\\tools\\Third.dll']);
    });

    it('does not add the Common library for a third-party-only selection', () => {
        const current = ['${analyzerFolder}Other.dll'];
        const thirdParty = manager.discoverThirdPartyAnalyzers(current);
        expect(manager.processSelectedAnalyzers(thirdParty, current, thirdParty)).toEqual(['${analyzerFolder}Other.dll']);
    });

    it('keeps unknown entries in their original order before the selected ones', () => {
        const result = manager.processSelectedAnalyzers(
            [bySetting(manager, FOO_COP), bySetting(manager, '${UICop}')],
            ['unknown-b', '${CodeCop}', 'unknown-a', COMMON_LIBRARY_SETTING],
        );
        expect(result).toEqual(['unknown-b', 'unknown-a', FOO_COP, '${UICop}', COMMON_LIBRARY_SETTING]);
    });

    it('keeps only the unknown entries for an empty selection', () => {
        const result = manager.processSelectedAnalyzers(
            [],
            ['${CodeCop}', 'unknown', FOO_COP, COMMON_LIBRARY_SETTING],
        );
        expect(result).toEqual(['unknown']);
    });
});

describe('discoverThirdPartyAnalyzers', () => {
    it('parses ${analyzerFolder}, absolute and plain entries', () => {
        const manager = new CodeAnalyzersManager(null);
        const result = manager.discoverThirdPartyAnalyzers([
            '${analyzerFolder}Other.Analyzer.dll',
            'C:\\tools\\analyzers\\Third.dll',
            'Plain',
        ]);

        expect(result).toEqual([
            {
                label: 'Other.Analyzer',
                setting: '${analyzerFolder}Other.Analyzer.dll',
                fileName: 'Other.Analyzer.dll',
                description: 'Third-party analyzer (detected from settings)',
                source: 'thirdparty',
            },
            {
                label: 'Third',
                setting: 'C:\\tools\\analyzers\\Third.dll',
                fileName: 'Third.dll',
                description: 'Third-party analyzer (detected from settings)',
                source: 'thirdparty',
            },
            {
                label: 'Plain',
                setting: 'Plain',
                fileName: 'Plain',
                description: 'Third-party analyzer (detected from settings)',
                source: 'thirdparty',
            },
        ]);
    });

    it('does not treat known analyzers or the Common library as third-party', () => {
        writeManifestFile(tmpDir, ['ALCops.Common.dll', 'ALCops.FooCop.dll']);
        const manager = new CodeAnalyzersManager(tmpDir);
        const result = manager.discoverThirdPartyAnalyzers([...DEFAULT_SETTINGS, FOO_COP, COMMON_LIBRARY_SETTING, 'Plain.dll']);
        expect(result.map(a => a.setting)).toEqual(['Plain.dll']);
    });
});

describe('countActiveCodeAnalyzers', () => {
    it('excludes the Common library', () => {
        const manager = new CodeAnalyzersManager(null);
        expect(manager.countActiveCodeAnalyzers(['${CodeCop}', FOO_COP, COMMON_LIBRARY_SETTING])).toBe(2);
        expect(manager.countActiveCodeAnalyzers([COMMON_LIBRARY_SETTING])).toBe(0);
        expect(manager.countActiveCodeAnalyzers([])).toBe(0);
    });
});

describe('resolveConfigTarget', () => {
    const noValue: ConfigTargetInput = {
        hasWorkspaceFolderValue: false,
        hasWorkspaceValue: false,
        hasGlobalValue: false,
        workspaceFolderCount: 0,
        activeFileInWorkspaceFolder: false,
    };

    it('uses the user settings when only a global value exists, whatever the folder count', () => {
        expect(resolveConfigTarget({ ...noValue, hasGlobalValue: true, workspaceFolderCount: 1 })).toBe('global');
        expect(resolveConfigTarget({ ...noValue, hasGlobalValue: true, workspaceFolderCount: 2, activeFileInWorkspaceFolder: true }))
            .toBe('global');
    });

    it('lets a workspace value win over a global value', () => {
        expect(resolveConfigTarget({ ...noValue, hasWorkspaceValue: true, hasGlobalValue: true, workspaceFolderCount: 1 }))
            .toBe('workspace');
    });

    it('uses the workspace folder when a folder value exists', () => {
        expect(resolveConfigTarget({ ...noValue, hasWorkspaceFolderValue: true, hasWorkspaceValue: true, workspaceFolderCount: 1 }))
            .toBe('workspaceFolder');
    });

    it('uses the workspace when a workspace value exists, whatever the folder count', () => {
        expect(resolveConfigTarget({ ...noValue, hasWorkspaceValue: true, workspaceFolderCount: 3, activeFileInWorkspaceFolder: true }))
            .toBe('workspace');
    });

    it('counts an empty string and an empty array as set (the caller tests !== undefined)', () => {
        for (const value of ['', []] as const) {
            const inspected: { workspaceValue?: string | readonly string[]; workspaceFolderValue?: string[] } = { workspaceValue: value };
            expect(resolveConfigTarget({
                ...noValue,
                hasWorkspaceFolderValue: inspected.workspaceFolderValue !== undefined,
                hasWorkspaceValue: inspected.workspaceValue !== undefined,
                workspaceFolderCount: 2,
                activeFileInWorkspaceFolder: true,
            })).toBe('workspace');
        }
    });

    it('uses the folder of the active file in a multi-root workspace', () => {
        expect(resolveConfigTarget({ ...noValue, workspaceFolderCount: 2, activeFileInWorkspaceFolder: true })).toBe('workspaceFolder');
    });

    it('uses the workspace in a multi-root workspace when the active file is outside every folder', () => {
        expect(resolveConfigTarget({ ...noValue, workspaceFolderCount: 2, activeFileInWorkspaceFolder: false })).toBe('workspace');
    });

    it('uses the workspace in a single-folder workspace', () => {
        expect(resolveConfigTarget({ ...noValue, workspaceFolderCount: 1, activeFileInWorkspaceFolder: true })).toBe('workspace');
    });

    it('uses the user settings without a workspace', () => {
        expect(resolveConfigTarget(noValue)).toBe('global');
    });
});
