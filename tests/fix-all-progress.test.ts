import { describe, it, expect } from 'vitest';

import {
    CodeActionTitleCache,
    RUN_CODE_ACTION_COMMAND,
    formatApplyingMessage,
    formatDuration,
    formatAppliedUncountedMessage,
    formatFailedMessage,
    formatFinishedUncountedMessage,
    formatFinishedWithoutChangesMessage,
    formatNotAppliedMessage,
    formatProgressTitle,
    formatSummaryMessage,
    isBulkScope,
    parseRunCodeActionArgs,
    resolveScope,
    summarizeWorkspaceEdit,
} from '../src/fix-all-progress.js';

const n = (value: number) => value.toLocaleString();

function runArgs(identifier: string) {
    return [{ fileName: 'c:/app/Foo.al', selection: {}, identifier, wantsTextChanges: false }];
}

describe('parseRunCodeActionArgs', () => {
    it('reads fileName and identifier from the first argument', () => {
        expect(parseRunCodeActionArgs(runArgs('LC0001Workspace'))).toEqual({
            fileName: 'c:/app/Foo.al',
            identifier: 'LC0001Workspace',
        });
    });

    it('returns null for undefined or empty arguments', () => {
        expect(parseRunCodeActionArgs(undefined)).toBeNull();
        expect(parseRunCodeActionArgs([])).toBeNull();
        expect(parseRunCodeActionArgs([undefined])).toBeNull();
        expect(parseRunCodeActionArgs(['LC0001Workspace'])).toBeNull();
    });

    it('returns null for a non-string or empty identifier', () => {
        expect(parseRunCodeActionArgs([{ identifier: 42 }])).toBeNull();
        expect(parseRunCodeActionArgs([{ identifier: null }])).toBeNull();
        expect(parseRunCodeActionArgs([{ identifier: '' }])).toBeNull();
    });

    it('accepts PascalCase property names', () => {
        expect(parseRunCodeActionArgs([{ FileName: 'Bar.al', Identifier: 'X Project' }])).toEqual({
            fileName: 'Bar.al',
            identifier: 'X Project',
        });
    });

    it('tolerates a missing fileName', () => {
        expect(parseRunCodeActionArgs([{ identifier: 'XDocument' }])).toEqual({ fileName: '', identifier: 'XDocument' });
    });
});

describe('resolveScope', () => {
    it('reads the scope from the cached title first', () => {
        expect(resolveScope('abc', "Fix the issue fix all 'LC0001' in workspace")).toBe('Workspace');
        expect(resolveScope('abc', "Fix the issue fix all 'LC0001' in project")).toBe('Project');
        expect(resolveScope('abc', "Fix the issue fix all 'LC0001' in document.")).toBe('Document');
    });

    it('tolerates trailing text in parentheses and a trailing period after the scope', () => {
        expect(resolveScope('abc', "Fix fix all 'LC0001' in workspace (preview)")).toBe('Workspace');
        expect(resolveScope('abc', "Fix fix all 'LC0001' in project (experimental).")).toBe('Project');
        expect(resolveScope('abc', "Fix fix all 'LC0001' in project.")).toBe('Project');
        expect(resolveScope('abc', "Fix fix all 'LC0001' in project and more")).toBeNull();
    });

    it('prefers the title over a misleading identifier suffix', () => {
        // Equivalence key that itself ends in "Project", run at workspace scope
        expect(resolveScope('MoveToProjectWorkspace', "Move fix all 'LC0099' in workspace")).toBe('Workspace');
        expect(resolveScope('SomethingProject', "Do it fix all 'LC0099' in workspace")).toBe('Workspace');
    });

    it('falls back to the identifier suffix', () => {
        expect(resolveScope('LC0001Workspace')).toBe('Workspace');
        expect(resolveScope('LC0001Project')).toBe('Project');
        expect(resolveScope('LC0001Document')).toBe('Document');
    });

    it('does not use the identifier suffix when a non-fix-all title is cached', () => {
        expect(resolveScope('ConvertToProject', 'Convert to project')).toBeNull();
        expect(resolveScope('ConvertToProject')).toBe('Project');
        expect(resolveScope('LC0001Project', 'Some unrelated title')).toBeNull();
    });

    it('returns null when no scope can be determined', () => {
        expect(resolveScope('LC0001')).toBeNull();
        expect(resolveScope('LC0001', 'Add missing parenthesis')).toBeNull();
    });
});

describe('isBulkScope', () => {
    it('is true only for Project and Workspace', () => {
        expect(isBulkScope('Project')).toBe(true);
        expect(isBulkScope('Workspace')).toBe(true);
        expect(isBulkScope('Document')).toBe(false);
        expect(isBulkScope(null)).toBe(false);
        expect(isBulkScope(undefined)).toBe(false);
    });
});

describe('summarizeWorkspaceEdit', () => {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };

    it('counts files and edits in changes', () => {
        expect(summarizeWorkspaceEdit({
            changes: {
                'file:///a.al': [{ range, newText: 'x' }, { range, newText: 'y' }],
                'file:///b.al': [{ range, newText: 'z' }],
                'file:///c.al': [],
            },
        })).toEqual({ files: 3, edits: 3 });
    });

    it('counts a whole-file edit without a range', () => {
        expect(summarizeWorkspaceEdit({ changes: { 'file:///new.al': [{ newText: 'codeunit 50100 X {}' }] } }))
            .toEqual({ files: 1, edits: 1 });
    });

    it('counts mixed TextDocumentEdit and resource operations in documentChanges', () => {
        expect(summarizeWorkspaceEdit({
            documentChanges: [
                { textDocument: { uri: 'file:///a.al', version: 1 }, edits: [{ range, newText: 'x' }, { range, newText: 'y' }] },
                { kind: 'create', uri: 'file:///new.al' },
                { textDocument: { uri: 'file:///new.al', version: null }, edits: [{ newText: 'content' }] },
                { kind: 'rename', oldUri: 'file:///old.al', newUri: 'file:///renamed.al' },
                { kind: 'delete', uri: 'file:///gone.al' },
            ],
        })).toEqual({ files: 4, edits: 3 });
    });

    it('de-duplicates a uri present in both shapes (documentChanges wins, like vscode-languageclient)', () => {
        expect(summarizeWorkspaceEdit({
            changes: { 'file:///a.al': [{ range, newText: 'x' }] },
            documentChanges: [
                { textDocument: { uri: 'file:///a.al', version: 1 }, edits: [{ range, newText: 'x' }] },
            ],
        })).toEqual({ files: 1, edits: 1 });
    });

    it('tolerates undefined, null and empty edits', () => {
        expect(summarizeWorkspaceEdit(undefined)).toEqual({ files: 0, edits: 0 });
        expect(summarizeWorkspaceEdit(null)).toEqual({ files: 0, edits: 0 });
        expect(summarizeWorkspaceEdit({})).toEqual({ files: 0, edits: 0 });
        expect(summarizeWorkspaceEdit({ changes: {} })).toEqual({ files: 0, edits: 0 });
        expect(summarizeWorkspaceEdit({ documentChanges: [] })).toEqual({ files: 0, edits: 0 });
    });
});

describe('CodeActionTitleCache', () => {
    it('remembers CodeAction-shaped items', () => {
        const cache = new CodeActionTitleCache();
        cache.remember([{ title: "Fix fix all 'LC0001' in workspace", command: { command: RUN_CODE_ACTION_COMMAND, arguments: runArgs('LC0001Workspace') } }]);
        expect(cache.get('LC0001Workspace')).toBe("Fix fix all 'LC0001' in workspace");
    });

    it('remembers Command-shaped items', () => {
        const cache = new CodeActionTitleCache();
        cache.remember([{ title: "Fix fix all 'LC0001' in project", command: RUN_CODE_ACTION_COMMAND, arguments: runArgs('LC0001Project') }]);
        expect(cache.get('LC0001Project')).toBe("Fix fix all 'LC0001' in project");
    });

    it('ignores other commands and malformed items', () => {
        const cache = new CodeActionTitleCache();
        cache.remember([
            { title: 'Other', command: { command: 'other/command', arguments: runArgs('A') } },
            { title: 'Other', command: 'other/command', arguments: runArgs('B') },
            { title: 'No args', command: { command: RUN_CODE_ACTION_COMMAND } },
            { command: { command: RUN_CODE_ACTION_COMMAND, arguments: runArgs('C') } },
            null,
            42,
        ]);
        expect(cache.size).toBe(0);
        cache.remember(undefined);
        cache.remember('not an array');
        expect(cache.size).toBe(0);
    });

    it('evicts the oldest entries beyond its capacity', () => {
        const cache = new CodeActionTitleCache(3);
        for (const id of ['a', 'b', 'c', 'd']) {
            cache.remember([{ title: `title ${id}`, command: RUN_CODE_ACTION_COMMAND, arguments: runArgs(id) }]);
        }
        expect(cache.size).toBe(3);
        expect(cache.get('a')).toBeUndefined();
        expect(cache.get('d')).toBe('title d');
    });

    it('caps at 256 entries by default', () => {
        const cache = new CodeActionTitleCache();
        for (let i = 0; i < 300; i++) {
            cache.remember([{ title: `t${i}`, command: RUN_CODE_ACTION_COMMAND, arguments: runArgs(`id${i}`) }]);
        }
        expect(cache.size).toBe(256);
        expect(cache.get('id0')).toBeUndefined();
        expect(cache.get('id299')).toBe('t299');
    });

    it('clears all entries', () => {
        const cache = new CodeActionTitleCache();
        cache.remember([{ title: 't', command: RUN_CODE_ACTION_COMMAND, arguments: runArgs('x') }]);
        cache.clear();
        expect(cache.size).toBe(0);
    });
});

describe('formatProgressTitle', () => {
    it('uses the fix-all part of the title and strips a trailing period', () => {
        expect(formatProgressTitle('Workspace', "Fix the issue fix all 'LC0001' in workspace."))
            .toBe("ALCops: fix all 'LC0001' in workspace");
    });

    it('uses the whole title when it has no fix-all part', () => {
        expect(formatProgressTitle('Project', 'Remove unused variables.')).toBe('ALCops: Remove unused variables');
    });

    it('falls back to a generic title', () => {
        expect(formatProgressTitle('Workspace', undefined)).toBe('ALCops: Fix all in workspace');
        expect(formatProgressTitle('Project', '  ')).toBe('ALCops: Fix all in project');
    });
});

describe('formatApplyingMessage', () => {
    it('uses plural forms', () => {
        expect(formatApplyingMessage({ files: 567, edits: 1234 })).toBe(`Applying ${n(1234)} edits to 567 files\u2026`);
    });

    it('uses singular forms', () => {
        expect(formatApplyingMessage({ files: 1, edits: 1 })).toBe('Applying 1 edit to 1 file\u2026');
    });
});

describe('formatDuration', () => {
    it('formats sub-second, seconds, minutes and hours', () => {
        expect(formatDuration(0)).toBe('<1s');
        expect(formatDuration(850)).toBe('<1s');
        expect(formatDuration(13_000)).toBe('13s');
        expect(formatDuration(60_000)).toBe('1m 0s');
        expect(formatDuration(133_000)).toBe('2m 13s');
        expect(formatDuration(3_723_000)).toBe('1h 2m');
    });

    it('treats invalid input as sub-second', () => {
        expect(formatDuration(Number.NaN)).toBe('<1s');
        expect(formatDuration(-5)).toBe('<1s');
    });
});

describe('summary messages', () => {
    const title = "ALCops: fix all 'LC0001' in workspace";

    it('reports applied edits with plural forms and a Save All hint', () => {
        const message = formatSummaryMessage(title, { files: 567, edits: 1234 }, 133_000);
        expect(message).toBe(
            `${title} applied ${n(1234)} edits to 567 files (2m 13s). ` +
            'Files are open and unsaved. Save All saves every unsaved file in this window.'
        );
    });

    it('reports applied edits with singular forms', () => {
        expect(formatSummaryMessage(title, { files: 1, edits: 1 }, 2_000)).toContain('applied 1 edit to 1 file (2s).');
    });

    it('reports zero changes', () => {
        expect(formatSummaryMessage(title, { files: 0, edits: 0 }, 5_000)).toBe(`${title} made no changes (5s).`);
    });

    it('reports resource-only edits as changed files', () => {
        expect(formatSummaryMessage(title, { files: 2, edits: 0 }, 5_000)).toBe(
            `${title} changed 2 files (5s). Files are open and unsaved. Save All saves every unsaved file in this window.`
        );
        expect(formatSummaryMessage(title, { files: 1, edits: 0 }, 5_000)).toContain('changed 1 file (5s).');
    });

    it('reports an applied edit whose changes could not be counted', () => {
        expect(formatAppliedUncountedMessage(title, 5_000)).toBe(
            `${title} applied changes (5s). Files are open and unsaved. Save All saves every unsaved file in this window.`
        );
    });

    it('reports a run that ended after an unattributed edit', () => {
        expect(formatFinishedUncountedMessage(title, 5_000)).toBe(
            `${title} finished (5s); ALCops could not count the changes. Files may be open and unsaved.`
        );
    });

    it('reports a failed command', () => {
        expect(formatFailedMessage(title, 242_000, 'Request failed.')).toBe(`${title} failed after 4m 2s: Request failed.`);
        expect(formatFailedMessage(title, 242_000, '')).toBe(`${title} failed after 4m 2s.`);
    });

    it('reports a rejected edit, with and without a reason', () => {
        expect(formatNotAppliedMessage(title, 5_000)).toBe(`${title}: VS Code did not apply the edit (5s). Check for unsaved changes.`);
        expect(formatNotAppliedMessage(title, 5_000, 'Document version mismatch.'))
            .toBe(`${title}: VS Code did not apply the edit (5s). Document version mismatch. Check for unsaved changes.`);
    });

    it('reports a run that ended without an edit', () => {
        expect(formatFinishedWithoutChangesMessage(title, 65_000)).toBe(`${title} finished without applying changes (1m 5s).`);
    });
});
