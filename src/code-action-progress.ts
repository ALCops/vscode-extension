import * as vscode from 'vscode';
import { getALExtension } from './al-extension-handler.js';
import { log } from './logger.js';
import { formatError, showStatusMessage } from './utils.js';
import {
    CodeActionTitleCache,
    EditCounts,
    FixAllScope,
    LspWorkspaceEdit,
    RUN_CODE_ACTION_COMMAND,
    formatApplyingMessage,
    formatDuration,
    formatFailedMessage,
    formatAppliedUncountedMessage,
    formatFinishedUncountedMessage,
    formatFinishedWithoutChangesMessage,
    formatNotAppliedMessage,
    formatProgressTitle,
    formatSummaryMessage,
    isBulkScope,
    parseRunCodeActionArgs,
    resolveScope,
    summarizeWorkspaceEdit,
} from './fix-all-progress.js';

/**
 * Progress feedback for long-running "fix all in project/workspace" code actions.
 *
 * The AL Language extension reports no progress for `al/runCodeAction`, so this
 * hooks into its (undocumented) `vscode-languageclient` instance:
 *
 * - `middleware.executeCommand` detects the start of a bulk fix-all,
 * - `middleware.provideCodeActions` caches action titles to resolve the scope,
 * - `handleApplyWorkspaceEdit` reports the file/edit counts and the outcome.
 *
 * Every access is defensive. When the AL internals do not have the expected
 * shape, nothing is hooked and the AL extension behaves as before.
 */

const SETTING_SECTION = 'alcops';
const SETTING_KEY = 'showCodeActionProgress';
const SAVE_ALL = 'Save All';
const COMPUTING_MESSAGE = 'Computing changes… this can take several minutes on large projects and cannot be cancelled.';
/** How long to wait for a workspace edit after the command already settled. */
const SETTLED_GRACE_MS = 750;
/** `State.Running` from `vscode-languageclient`. */
const CLIENT_STATE_RUNNING = 2;

type NextExecuteCommand = (command: string, args: unknown[]) => unknown;
type ExecuteCommandMiddleware = (command: string, args: unknown[], next: NextExecuteCommand) => unknown;
type NextProvideCodeActions = (document: unknown, range: unknown, context: unknown, token: unknown) => unknown;
type ProvideCodeActionsMiddleware = (
    document: unknown, range: unknown, context: unknown, token: unknown, next: NextProvideCodeActions
) => unknown;
type ApplyWorkspaceEditHandler = (params: unknown) => unknown;

/** The parts of the raw `vscode-languageclient` `LanguageClient` this module relies on. */
interface RawLanguageClient {
    clientOptions: { middleware: Record<string, unknown> };
    middleware: Record<string, unknown>;
    handleApplyWorkspaceEdit: ApplyWorkspaceEditHandler;
    onDidChangeState?: (listener: (event: { oldState?: unknown; newState?: unknown }) => void) => { dispose(): unknown };
}

/** `counts` is undefined when the workspace edit could not be summarised. */
type ApplyOutcome =
    | { kind: 'applied'; counts?: EditCounts }
    | { kind: 'rejected'; reason?: string }
    | { kind: 'disposed' };

type RunEnd = ApplyOutcome | { kind: 'settled' } | { kind: 'failed'; reason: string } | { kind: 'client-stopped' };

interface Run {
    identifier: string;
    scope: FixAllScope;
    title: string;
    startedAt: number;
    /** True once the workspace edit for this run arrived. */
    editArrived: boolean;
    /** Resolves when the workspace edit for this run arrives. */
    editArrivedPromise: Promise<void>;
    resolveEditArrived: () => void;
    /** Counts of the workspace edit; undefined until it arrives or when it could not be summarised. */
    counts?: EditCounts;
    /** An applyEdit without this run's label passed through while the run was in flight. */
    unattributedEditSeen: boolean;
    /** Called when the workspace edit arrives, to update the toast. */
    onApplying?: (counts: EditCounts) => void;
    applied: Promise<ApplyOutcome>;
    resolveApplied: (outcome: ApplyOutcome) => void;
}

interface Hook {
    raw: RawLanguageClient;
    middleware: Record<string, unknown>;
    executeCommand: ExecuteCommandMiddleware;
    provideCodeActions: ProvideCodeActionsMiddleware;
    applyEdit: ApplyWorkspaceEditHandler;
    previousExecuteCommand: PropertyDescriptor | undefined;
    previousProvideCodeActions: PropertyDescriptor | undefined;
    previousApplyEdit: PropertyDescriptor | undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/**
 * Resolve the raw language client from the AL extension exports and validate
 * its shape. Returns a reason string when it cannot be used.
 */
function resolveRawClient(exports: unknown): RawLanguageClient | string {
    if (!isObject(exports) || typeof exports.getLanguageClient !== 'function') {
        return 'AL extension exports have no getLanguageClient()';
    }
    const wrapper: unknown = (exports.getLanguageClient as () => unknown).call(exports);
    if (!isObject(wrapper)) {
        return 'AL getLanguageClient() returned no client (no workspace folder?)';
    }
    const raw: unknown = wrapper.languageClient;
    if (!isObject(raw)) {
        return 'AL language client wrapper has no languageClient';
    }
    const clientOptions = raw.clientOptions;
    if (!isObject(clientOptions) || !isObject(clientOptions.middleware)) {
        return 'AL language client has no clientOptions.middleware object';
    }
    if (clientOptions.middleware !== raw.middleware) {
        return 'AL language client middleware is not the shared live object';
    }
    if (typeof raw.handleApplyWorkspaceEdit !== 'function') {
        return 'AL language client has no handleApplyWorkspaceEdit()';
    }
    return raw as unknown as RawLanguageClient;
}

export class CodeActionProgressTracker implements vscode.Disposable {
    private readonly titleCache = new CodeActionTitleCache();
    /** In-flight bulk runs by identifier; oldest first. */
    private readonly runs = new Map<string, Run[]>();
    private readonly hooks: Hook[] = [];
    private readonly loggedReasons = new Set<string>();
    private retryDisposables: vscode.Disposable[] = [];
    /** `activate()` on the AL extension is requested at most once. */
    private activationRequested = false;
    private disposed = false;

    constructor(context: vscode.ExtensionContext) {
        this.tryHook();
        if (this.hooks.length === 0) {
            this.retryDisposables.push(
                vscode.extensions.onDidChange(() => this.tryHook()),
                vscode.workspace.onDidOpenTextDocument((document) => {
                    if (document.languageId === 'al') {
                        this.tryHook(true);
                    }
                }),
                vscode.window.onDidChangeActiveTextEditor((editor) => {
                    if (editor?.document.languageId === 'al') {
                        this.tryHook(true);
                    }
                })
            );
            context.subscriptions.push(...this.retryDisposables);
        }
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.disposeRetries();
        for (const hook of this.hooks) {
            this.unhook(hook);
        }
        this.hooks.length = 0;
        for (const list of this.runs.values()) {
            for (const run of list) {
                run.resolveApplied({ kind: 'disposed' });
            }
        }
        this.runs.clear();
        this.titleCache.clear();
    }

    // ---- Hooking -----------------------------------------------------------

    private logOnce(reason: string): void {
        if (!this.loggedReasons.has(reason)) {
            this.loggedReasons.add(reason);
            log.debug(`Fix-all progress not available: ${reason}.`);
        }
    }

    private disposeRetries(): void {
        for (const disposable of this.retryDisposables) {
            disposable.dispose();
        }
        this.retryDisposables = [];
    }

    /**
     * Hook the AL language client once. Retry listeners stay alive until this
     * succeeds (e.g. while AL is inactive or has no client without a workspace folder).
     *
     * @param alDocumentTrigger true when called because an AL document was opened or focused.
     */
    private tryHook(alDocumentTrigger = false): void {
        // Hooking once is enough: AL creates its LanguageClient exactly once per activation and never
        // calls restart(); crash restarts reuse the same instance and the same live middleware object.
        if (this.disposed || this.hooks.length > 0) {
            return;
        }
        try {
            const alExtension = getALExtension();
            if (!alExtension) {
                this.logOnce('AL Language extension is not installed');
                return;
            }
            if (!alExtension.isActive) {
                this.logOnce('AL Language extension is not active yet');
                this.awaitALActivation(alExtension, alDocumentTrigger);
                return;
            }
            const raw = resolveRawClient(alExtension.exports);
            if (typeof raw === 'string') {
                this.logOnce(raw);
                return;
            }
            this.hook(raw);
            this.disposeRetries();
            log.info('Fix-all progress feedback is enabled for AL code actions.');
        } catch (error) {
            this.logOnce(`hooking the AL language client failed (${formatError(error)})`);
        }
    }

    /**
     * When an AL document is open, AL is already activating itself (`onLanguage:al`); calling
     * `activate()` only awaits that activation. Never called when no AL document is open.
     */
    private awaitALActivation(alExtension: vscode.Extension<unknown>, alDocumentTrigger: boolean): void {
        if (this.activationRequested) {
            return;
        }
        const alDocumentOpen = alDocumentTrigger ||
            vscode.workspace.textDocuments.some((document) => document.languageId === 'al');
        if (!alDocumentOpen) {
            return;
        }
        this.activationRequested = true;
        try {
            Promise.resolve(alExtension.activate()).then(
                () => this.tryHook(),
                (error: unknown) => this.logOnce(`AL Language extension activation failed (${formatError(error)})`)
            );
        } catch (error) {
            this.logOnce(`AL Language extension activation failed (${formatError(error)})`);
        }
    }

    private hook(raw: RawLanguageClient): void {
        const middleware = raw.clientOptions.middleware;
        const previousExecuteCommand = Object.getOwnPropertyDescriptor(middleware, 'executeCommand');
        const previousProvideCodeActions = Object.getOwnPropertyDescriptor(middleware, 'provideCodeActions');
        const previousApplyEdit = Object.getOwnPropertyDescriptor(raw, 'handleApplyWorkspaceEdit');

        const chainedExecuteCommand = middleware.executeCommand;
        const chainedProvideCodeActions = middleware.provideCodeActions;
        const originalApplyEdit = raw.handleApplyWorkspaceEdit;

        const executeCommand: ExecuteCommandMiddleware = (command, args, next) => {
            const proceed: NextExecuteCommand = typeof chainedExecuteCommand === 'function'
                ? (c, a) => (chainedExecuteCommand as ExecuteCommandMiddleware)(c, a, next)
                : next;
            const run = command === RUN_CODE_ACTION_COMMAND ? this.startRun(args) : undefined;
            if (!run) {
                return proceed(command, args);
            }
            return this.runWithProgress(raw, run, () => proceed(command, args));
        };

        const provideCodeActions: ProvideCodeActionsMiddleware = async (document, range, context, token, next) => {
            const result = typeof chainedProvideCodeActions === 'function'
                ? await (chainedProvideCodeActions as ProvideCodeActionsMiddleware)(document, range, context, token, next)
                : await next(document, range, context, token);
            try {
                if (!this.disposed) {
                    this.titleCache.remember(result ?? []);
                }
            } catch (error) {
                log.debug(`Fix-all progress: could not cache code action titles (${formatError(error)}).`);
            }
            return result;
        };

        const applyEdit: ApplyWorkspaceEditHandler = (params) => {
            const run = this.findRunForApplyEdit(params);
            if (!run) {
                this.noteUnattributedEdit(params);
                return originalApplyEdit.call(raw, params);
            }
            return this.applyEditForRun(run, params, () => originalApplyEdit.call(raw, params));
        };

        const hook: Hook = {
            raw, middleware, executeCommand, provideCodeActions, applyEdit,
            previousExecuteCommand, previousProvideCodeActions, previousApplyEdit,
        };

        // Patch all three or none: on failure restore whatever was already patched, so a
        // later retry starts from the original values and cannot wrap our own hooks.
        try {
            middleware.executeCommand = executeCommand;
            middleware.provideCodeActions = provideCodeActions;
            Object.defineProperty(raw, 'handleApplyWorkspaceEdit', {
                value: applyEdit,
                writable: true,
                configurable: true,
                enumerable: false,
            });
        } catch (error) {
            this.unhook(hook);
            throw error;
        }

        this.hooks.push(hook);
    }

    private unhook(hook: Hook): void {
        const restores: [Record<string, unknown>, string, unknown, PropertyDescriptor | undefined][] = [
            [hook.middleware, 'executeCommand', hook.executeCommand, hook.previousExecuteCommand],
            [hook.middleware, 'provideCodeActions', hook.provideCodeActions, hook.previousProvideCodeActions],
            [hook.raw as unknown as Record<string, unknown>, 'handleApplyWorkspaceEdit', hook.applyEdit, hook.previousApplyEdit],
        ];
        for (const [target, key, ours, previous] of restores) {
            try {
                restoreProperty(target, key, ours, previous);
            } catch (error) {
                log.debug(`Fix-all progress: could not restore ${key} on the AL language client (${formatError(error)}).`);
            }
        }
    }

    // ---- Runs --------------------------------------------------------------

    private isEnabled(): boolean {
        return vscode.workspace.getConfiguration(SETTING_SECTION).get<boolean>(SETTING_KEY, true);
    }

    /** Register an in-flight run for a bulk fix-all, or return undefined to pass through. */
    private startRun(args: unknown[]): Run | undefined {
        try {
            if (this.disposed || !this.isEnabled()) {
                return undefined;
            }
            const parsed = parseRunCodeActionArgs(args);
            if (!parsed) {
                return undefined;
            }
            const cachedTitle = this.titleCache.get(parsed.identifier);
            const scope = resolveScope(parsed.identifier, cachedTitle);
            if (!scope || !isBulkScope(scope)) {
                if (cachedTitle !== undefined && isBulkScope(resolveScope(parsed.identifier))) {
                    log.debug(`Fix-all progress: skipped '${parsed.identifier}', title '${cachedTitle}' is not a fix-all title.`);
                }
                return undefined;
            }
            let resolveEditArrived: () => void = () => undefined;
            const editArrivedPromise = new Promise<void>((resolve) => {
                resolveEditArrived = resolve;
            });
            let resolveApplied: (outcome: ApplyOutcome) => void = () => undefined;
            const applied = new Promise<ApplyOutcome>((resolve) => {
                resolveApplied = resolve;
            });
            const run: Run = {
                identifier: parsed.identifier,
                scope,
                title: formatProgressTitle(scope, cachedTitle),
                startedAt: Date.now(),
                editArrived: false,
                editArrivedPromise,
                resolveEditArrived,
                unattributedEditSeen: false,
                applied,
                resolveApplied,
            };
            const list = this.runs.get(run.identifier) ?? [];
            list.push(run);
            this.runs.set(run.identifier, list);
            log.info(`Fix-all started: ${run.identifier} (${scope}).`);
            return run;
        } catch (error) {
            log.debug(`Fix-all progress: could not start tracking (${formatError(error)}).`);
            return undefined;
        }
    }

    private removeRun(run: Run): void {
        const list = this.runs.get(run.identifier);
        if (!list) {
            return;
        }
        const index = list.indexOf(run);
        if (index >= 0) {
            list.splice(index, 1);
        }
        if (list.length === 0) {
            this.runs.delete(run.identifier);
        }
    }

    /**
     * The AL server sends `workspace/applyEdit` only from `al/runCodeAction` and
     * always sets `params.label` to the code action identifier. An edit is
     * attributed only when its label equals an in-flight run identifier (the
     * oldest such run still waiting for its edit); everything else passes
     * through untouched.
     */
    private findRunForApplyEdit(params: unknown): Run | undefined {
        try {
            if (this.runs.size === 0 || !isObject(params) || typeof params.label !== 'string') {
                return undefined;
            }
            return (this.runs.get(params.label) ?? []).find((run) => !run.editArrived);
        } catch {
            return undefined;
        }
    }

    /** Flag in-flight runs when an edit we could not attribute passes through. */
    private noteUnattributedEdit(params: unknown): void {
        try {
            if (this.runs.size === 0) {
                return;
            }
            const inFlight = [...this.runs.values()].flat();
            if (inFlight.some((run) => !run.unattributedEditSeen)) {
                const label = isObject(params) ? params.label : undefined;
                log.debug(`Fix-all progress: applyEdit with label ${JSON.stringify(label) ?? 'undefined'} does not match in-flight runs [${[...this.runs.keys()].join(', ')}].`);
            }
            for (const run of inFlight) {
                run.unattributedEditSeen = true;
            }
        } catch {
            // Never throw from the applyEdit hook.
        }
    }

    private applyEditForRun(run: Run, params: unknown, apply: () => unknown): unknown {
        run.editArrived = true;
        run.resolveEditArrived();
        let counts: EditCounts | undefined;
        try {
            counts = summarizeEdit(params);
            run.counts = counts;
            run.onApplying?.(counts);
        } catch (error) {
            // Leave counts undefined: unknown is reported differently from zero.
            log.debug(`Fix-all progress: could not summarise the workspace edit (${formatError(error)}).`);
        }

        let result: unknown;
        try {
            result = apply();
        } catch (error) {
            run.resolveApplied({ kind: 'rejected', reason: formatError(error) });
            throw error;
        }
        Promise.resolve(result).then(
            (value) => {
                if (isObject(value) && value.applied === false) {
                    const reason = typeof value.failureReason === 'string' ? value.failureReason : undefined;
                    run.resolveApplied({ kind: 'rejected', reason });
                } else {
                    run.resolveApplied({ kind: 'applied', counts });
                }
            },
            (error: unknown) => run.resolveApplied({ kind: 'rejected', reason: formatError(error) })
        );
        return result;
    }

    /**
     * Invoke the command and hand its result back to VS Code unchanged; the
     * progress toast runs as a separate fire-and-forget promise.
     */
    private runWithProgress(raw: RawLanguageClient, run: Run, invoke: () => unknown): unknown {
        let result: unknown;
        try {
            result = invoke();
        } catch (error) {
            this.removeRun(run);
            try {
                this.reportEnd(run, { kind: 'failed', reason: formatError(error) });
            } catch {
                // Never let reporting replace the original error.
            }
            throw error;
        }
        const nextSettled = Promise.resolve(result).then(
            (): RunEnd => ({ kind: 'settled' }),
            (error: unknown): RunEnd => ({ kind: 'failed', reason: formatError(error) })
        );
        this.showProgress(raw, run, nextSettled).catch((error: unknown) => {
            log.warn(`Fix-all progress failed for ${run.identifier}: ${formatError(error)}`);
        });
        return result;
    }

    private async showProgress(raw: RawLanguageClient, run: Run, nextSettled: Promise<RunEnd>): Promise<void> {
        let stateListener: { dispose(): unknown } | undefined;
        const clientLeftRunning = new Promise<RunEnd>((resolve) => {
            try {
                if (typeof raw.onDidChangeState === 'function') {
                    stateListener = raw.onDidChangeState((event) => {
                        if (isObject(event) && event.newState !== CLIENT_STATE_RUNNING) {
                            resolve({ kind: 'client-stopped' });
                        }
                    });
                }
            } catch (error) {
                log.debug(`Fix-all progress: could not observe the AL client state (${formatError(error)}).`);
            }
        });

        let end: RunEnd;
        try {
            end = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: run.title, cancellable: false },
                async (progress) => {
                    progress.report({ message: COMPUTING_MESSAGE });
                    run.onApplying = (counts) => progress.report({ message: formatApplyingMessage(counts) });
                    if (run.counts) {
                        run.onApplying(run.counts);
                    }
                    const first = await Promise.race<RunEnd>([
                        run.applied,
                        nextSettled,
                        clientLeftRunning,
                    ]);
                    // An early command response may race a just-sent edit: give the edit a short grace period.
                    if (first.kind === 'settled' && !run.editArrived) {
                        await waitForEdit(run, SETTLED_GRACE_MS);
                    }
                    // The command may settle while an edit that already arrived is still being applied.
                    if ((first.kind === 'settled' || first.kind === 'failed' || first.kind === 'client-stopped') && run.editArrived) {
                        return run.applied;
                    }
                    return first;
                }
            );
        } finally {
            run.onApplying = undefined;
            stateListener?.dispose();
            this.removeRun(run);
        }

        this.reportEnd(run, end);
    }

    private reportEnd(run: Run, end: RunEnd): void {
        const elapsedMs = Date.now() - run.startedAt;
        const elapsed = formatDuration(elapsedMs);
        switch (end.kind) {
            case 'applied': {
                const counts = end.counts;
                if (!counts) {
                    log.info(`Fix-all finished: ${run.identifier} (${run.scope}), changes not counted, ${elapsed}.`);
                    showSaveAllMessage(formatAppliedUncountedMessage(run.title, elapsedMs));
                    break;
                }
                log.info(`Fix-all finished: ${run.identifier} (${run.scope}), ${counts.edits} edits in ${counts.files} files, ${elapsed}.`);
                const summary = formatSummaryMessage(run.title, counts, elapsedMs);
                if (counts.files > 0 || counts.edits > 0) {
                    showSaveAllMessage(summary);
                } else {
                    showStatusMessage(summary);
                }
                break;
            }
            case 'rejected':
                log.info(`Fix-all not applied: ${run.identifier} (${run.scope}), ${elapsed}${end.reason ? `: ${end.reason}` : ''}.`);
                showStatusMessage(formatNotAppliedMessage(run.title, elapsedMs, end.reason));
                break;
            case 'settled':
            case 'client-stopped':
                if (run.unattributedEditSeen) {
                    log.info(`Fix-all finished: ${run.identifier} (${run.scope}), an edit arrived that could not be attributed, ${elapsed}.`);
                    showStatusMessage(formatFinishedUncountedMessage(run.title, elapsedMs));
                    break;
                }
                log.info(`Fix-all ended without an edit: ${run.identifier} (${run.scope}), ${elapsed}${end.kind === 'client-stopped' ? ', AL language server stopped' : ''}.`);
                showStatusMessage(formatFinishedWithoutChangesMessage(run.title, elapsedMs));
                break;
            case 'failed':
                log.warn(`Fix-all failed: ${run.identifier} (${run.scope}), ${elapsed}: ${end.reason}`);
                showStatusMessage(formatFailedMessage(run.title, elapsedMs, end.reason));
                break;
            case 'disposed':
                break;
        }
    }
}

/** Show a summary with a Save All button that saves every unsaved file. */
function showSaveAllMessage(message: string): void {
    void vscode.window.showInformationMessage(message, SAVE_ALL).then((choice) => {
        if (choice === SAVE_ALL) {
            void vscode.commands.executeCommand('workbench.action.files.saveAll');
        }
    });
}

/** Resolve when the run's edit arrives or after `ms`, whichever comes first. */
async function waitForEdit(run: Run, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            run.editArrivedPromise,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, ms);
            }),
        ]);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}

/** Count the files and edits in `ApplyWorkspaceEditParams.edit`. */
function summarizeEdit(params: unknown): EditCounts {
    const edit = isObject(params) ? params.edit : undefined;
    return summarizeWorkspaceEdit(edit as LspWorkspaceEdit | undefined);
}

/**
 * Put back the value a property had before we patched it, but only when our
 * patch is still in place (someone may have chained on top of us).
 */
function restoreProperty(
    target: Record<string, unknown>,
    key: string,
    ours: unknown,
    previous: PropertyDescriptor | undefined
): void {
    if (target[key] !== ours) {
        return;
    }
    if (previous) {
        Object.defineProperty(target, key, previous);
    } else {
        delete target[key];
    }
}
