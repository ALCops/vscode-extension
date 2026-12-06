/**
 * Pure helpers for the "fix all in project/workspace" progress feedback.
 *
 * This module must not import `vscode`: it is unit-tested with vitest, where no
 * VS Code host exists. The VS Code wiring lives in `code-action-progress.ts`.
 *
 * Background: the AL Language server returns every code action as the command
 * `al/runCodeAction` with one argument `{ fileName, selection, identifier,
 * wantsTextChanges }`. A fix-all identifier is `equivalenceKey + FixAllScope`,
 * so it ends in `Document`, `Project` or `Workspace`. The action title ends in
 * `fix all '<ruleId>' in <scope>`.
 */

/** The command the AL Language extension uses for every code action. */
export const RUN_CODE_ACTION_COMMAND = 'al/runCodeAction';

export type FixAllScope = 'Document' | 'Project' | 'Workspace';

export interface RunCodeActionArgs {
    fileName: string;
    identifier: string;
}

export interface EditCounts {
    files: number;
    edits: number;
}

/** Minimal LSP `TextEdit`. Whole-file edits for added files may lack `range`. */
export interface LspTextEdit {
    range?: unknown;
    newText?: string;
}

/** Minimal LSP `TextDocumentEdit`. */
export interface LspTextDocumentEdit {
    textDocument: { uri: string; version?: number | null };
    edits: LspTextEdit[];
}

/** Minimal LSP `CreateFile` / `RenameFile` / `DeleteFile`. */
export interface LspResourceOperation {
    kind: 'create' | 'rename' | 'delete';
    uri?: string;
    oldUri?: string;
    newUri?: string;
}

/** Minimal LSP `WorkspaceEdit`. */
export interface LspWorkspaceEdit {
    changes?: { [uri: string]: LspTextEdit[] };
    documentChanges?: (LspTextDocumentEdit | LspResourceOperation)[];
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/**
 * Read the single `al/runCodeAction` argument defensively.
 * Returns null when no usable identifier is present.
 */
export function parseRunCodeActionArgs(args: unknown[] | undefined): RunCodeActionArgs | null {
    if (!Array.isArray(args) || args.length === 0) {
        return null;
    }
    const first = args[0];
    if (!isObject(first)) {
        return null;
    }
    const identifier = first.identifier ?? first.Identifier;
    if (typeof identifier !== 'string' || identifier.length === 0) {
        return null;
    }
    const fileName = first.fileName ?? first.FileName;
    return {
        fileName: typeof fileName === 'string' ? fileName : '',
        identifier,
    };
}

/** Scope word at the end of the title, optionally followed by text in parentheses and a period. */
const TITLE_SCOPE_PATTERN = /\bfix all\b.*\bin (document|project|workspace)\b(?:\s*\([^)]*\))?\.?\s*$/i;
const TITLE_FIX_ALL_PATTERN = /\bfix all\b.*\bin (?:document|project|workspace)\b/i;

function toScope(word: string): FixAllScope {
    const lower = word.toLowerCase();
    if (lower === 'workspace') {
        return 'Workspace';
    }
    if (lower === 'project') {
        return 'Project';
    }
    return 'Document';
}

/**
 * Determine the fix-all scope of a code action.
 *
 * A cached title is authoritative: when it is not a fix-all title the action
 * is not a fix-all, even if the identifier happens to end in a scope word. The
 * identifier suffix is a heuristic used only when no title is cached, because
 * an equivalence key could itself end in one of the scope words.
 */
export function resolveScope(identifier: string, cachedTitle?: string): FixAllScope | null {
    if (typeof cachedTitle === 'string') {
        const match = TITLE_SCOPE_PATTERN.exec(cachedTitle);
        return match ? toScope(match[1]) : null;
    }
    if (typeof identifier !== 'string') {
        return null;
    }
    if (identifier.endsWith('Workspace')) {
        return 'Workspace';
    }
    if (identifier.endsWith('Project')) {
        return 'Project';
    }
    if (identifier.endsWith('Document')) {
        return 'Document';
    }
    return null;
}

/** True for the scopes that can run for minutes: Project and Workspace. */
export function isBulkScope(scope: FixAllScope | null | undefined): boolean {
    return scope === 'Project' || scope === 'Workspace';
}

/**
 * Count the files and text edits in an LSP workspace edit.
 *
 * Mirrors `vscode-languageclient`: when `documentChanges` is present it is
 * authoritative and `changes` is ignored. URIs are de-duplicated. Resource
 * operations (create/rename/delete) count as one file with zero edits.
 */
export function summarizeWorkspaceEdit(edit: LspWorkspaceEdit | undefined | null): EditCounts {
    const uris = new Set<string>();
    let edits = 0;
    if (!isObject(edit)) {
        return { files: 0, edits: 0 };
    }

    if (Array.isArray(edit.documentChanges)) {
        for (const change of edit.documentChanges as unknown[]) {
            if (!isObject(change)) {
                continue;
            }
            if (typeof change.kind === 'string') {
                const op = change as unknown as LspResourceOperation;
                const uri = op.kind === 'rename' ? (op.newUri ?? op.oldUri) : op.uri;
                if (typeof uri === 'string') {
                    uris.add(uri);
                }
                continue;
            }
            const textDocument = change.textDocument;
            if (isObject(textDocument) && typeof textDocument.uri === 'string') {
                uris.add(textDocument.uri);
            }
            if (Array.isArray(change.edits)) {
                edits += change.edits.length;
            }
        }
    } else if (isObject(edit.changes)) {
        for (const [uri, textEdits] of Object.entries(edit.changes)) {
            uris.add(uri);
            if (Array.isArray(textEdits)) {
                edits += textEdits.length;
            }
        }
    }

    return { files: uris.size, edits };
}

/**
 * Bounded FIFO map from `al/runCodeAction` identifier to the action title, fed
 * from code action listings so the scope can be read from the title later.
 */
export class CodeActionTitleCache {
    private readonly entries = new Map<string, string>();

    constructor(private readonly capacity = 256) { }

    get size(): number {
        return this.entries.size;
    }

    get(identifier: string): string | undefined {
        return this.entries.get(identifier);
    }

    clear(): void {
        this.entries.clear();
    }

    /**
     * Record the titles of `al/runCodeAction` entries. Accepts both
     * `CodeAction` (`{ title, command: { command, arguments } }`) and
     * `Command` (`{ title, command, arguments }`) shapes; anything else is
     * ignored.
     */
    remember(items: unknown): void {
        if (!Array.isArray(items)) {
            return;
        }
        for (const item of items) {
            if (!isObject(item) || typeof item.title !== 'string') {
                continue;
            }
            let command: unknown;
            let args: unknown;
            if (isObject(item.command)) {
                command = item.command.command;
                args = item.command.arguments;
            } else {
                command = item.command;
                args = item.arguments;
            }
            if (command !== RUN_CODE_ACTION_COMMAND || !Array.isArray(args)) {
                continue;
            }
            const parsed = parseRunCodeActionArgs(args);
            if (parsed) {
                this.set(parsed.identifier, item.title);
            }
        }
    }

    private set(identifier: string, title: string): void {
        this.entries.delete(identifier);
        this.entries.set(identifier, title);
        while (this.entries.size > this.capacity) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.entries.delete(oldest);
        }
    }
}

/**
 * Title of the progress notification, e.g. `ALCops: fix all 'LC0001' in workspace`.
 * Falls back to `ALCops: Fix all in workspace` when no title is known.
 */
export function formatProgressTitle(scope: FixAllScope, title: string | undefined): string {
    if (typeof title === 'string' && title.trim().length > 0) {
        const match = TITLE_FIX_ALL_PATTERN.exec(title);
        const text = (match ? match[0] : title).trim().replace(/\.+$/, '');
        if (text.length > 0) {
            return `ALCops: ${text}`;
        }
    }
    return `ALCops: Fix all in ${scope.toLowerCase()}`;
}

function plural(count: number, singular: string, pluralForm: string): string {
    return `${count.toLocaleString()} ${count === 1 ? singular : pluralForm}`;
}

/** e.g. `Applying 1,234 edits to 567 files…` */
export function formatApplyingMessage(counts: EditCounts): string {
    return `Applying ${plural(counts.edits, 'edit', 'edits')} to ${plural(counts.files, 'file', 'files')}…`;
}

/** e.g. `850ms` → `<1s`, `13000` → `13s`, `133000` → `2m 13s`, `3723000` → `1h 2m`. */
export function formatDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 1000) {
        return '<1s';
    }
    const totalSeconds = Math.round(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
        return `${hours}h ${minutes}m`;
    }
    if (minutes > 0) {
        return `${minutes}m ${seconds}s`;
    }
    return `${seconds}s`;
}

/**
 * Completion summary. `title` is the progress title from {@link formatProgressTitle}.
 * e.g. `ALCops: fix all 'LC0001' in workspace applied 1,234 edits to 567 files (2m 13s). ...`
 */
export function formatSummaryMessage(title: string, counts: EditCounts, elapsedMs: number): string {
    const duration = formatDuration(elapsedMs);
    if (counts.files === 0 && counts.edits === 0) {
        return `${title} made no changes (${duration}).`;
    }
    if (counts.edits === 0) {
        // Resource operations only (create/rename/delete file)
        return `${title} changed ${plural(counts.files, 'file', 'files')} (${duration}). ` +
            'Files are open and unsaved. Save All saves every unsaved file in this window.';
    }
    return `${title} applied ${plural(counts.edits, 'edit', 'edits')} to ${plural(counts.files, 'file', 'files')} (${duration}). ` +
        'Files are open and unsaved. Save All saves every unsaved file in this window.';
}

/** The edit reached VS Code but was rejected (e.g. a document changed meanwhile). */
export function formatNotAppliedMessage(title: string, elapsedMs: number, reason?: string): string {
    const detail = typeof reason === 'string' && reason.length > 0 ? ` ${reason.replace(/\.+$/, '')}.` : '';
    return `${title}: VS Code did not apply the edit (${formatDuration(elapsedMs)}).${detail} Check for unsaved changes.`;
}

/** The command ended (or the AL Language server stopped) without sending an edit. */
export function formatFinishedWithoutChangesMessage(title: string, elapsedMs: number): string {
    return `${title} finished without applying changes (${formatDuration(elapsedMs)}).`;
}

/** The command failed, e.g. `ALCops: fix all 'LC0001' in workspace failed after 4m 2s: <reason>` */
export function formatFailedMessage(title: string, elapsedMs: number, reason: string): string {
    const detail = typeof reason === 'string' && reason.length > 0 ? `: ${reason.replace(/\.+$/, '')}` : '';
    return `${title} failed after ${formatDuration(elapsedMs)}${detail}.`;
}

/** The edit was applied but could not be summarised. */
export function formatAppliedUncountedMessage(title: string, elapsedMs: number): string {
    return `${title} applied changes (${formatDuration(elapsedMs)}). ` +
        'Files are open and unsaved. Save All saves every unsaved file in this window.';
}

/** The run ended while an edit that could not be attributed to it passed through. */
export function formatFinishedUncountedMessage(title: string, elapsedMs: number): string {
    return `${title} finished (${formatDuration(elapsedMs)}); ALCops could not count the changes. ` +
        'Files may be open and unsaved.';
}
