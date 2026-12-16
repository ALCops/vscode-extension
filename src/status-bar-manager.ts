import * as vscode from 'vscode';
import { CodeAnalyzerInfo, CodeAnalyzersManager, ConfigTargetName, parseAnalyzersSetting, resolveConfigTarget } from './code-analyzers-manager.js';
import { getAnalyzersPath } from './al-extension-handler.js';
import { showStatusMessage } from './utils.js';
import { log } from './logger.js';
import { gatherVersionInfo, formatTooltipMarkdown, VersionInfo } from './version-info.js';

const CONFIG_TARGETS: Record<ConfigTargetName, vscode.ConfigurationTarget> = {
    workspaceFolder: vscode.ConfigurationTarget.WorkspaceFolder,
    workspace: vscode.ConfigurationTarget.Workspace,
    global: vscode.ConfigurationTarget.Global,
};

/**
 * Shows the number of active code analyzers in the status bar and offers the analyzer picker.
 * Owns the status bar item and its listeners and disposes them in `dispose()`.
 * The `alcops.selectCodeAnalyzers` command is registered in `extension.ts`.
 */
export class StatusBarManager implements vscode.Disposable {
    private readonly statusBarItem: vscode.StatusBarItem;
    private disposables: vscode.Disposable[] = [];
    private readonly codeAnalyzersManager: CodeAnalyzersManager;
    /** Cached so the tooltip does not re-read the manifest on every editor switch. */
    private versionInfo: VersionInfo | null = null;

    constructor(onDidInstallAnalyzers: vscode.Event<string>) {
        // Create status bar item on the left side, before the language mode
        this.statusBarItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Left,
            100 // High priority to show it early
        );
        this.statusBarItem.name = 'ALCops';

        // Falls back to the default analyzers when the analyzers folder cannot be resolved
        this.codeAnalyzersManager = new CodeAnalyzersManager(getAnalyzersPath());

        // Listen for active editor changes to update status bar
        const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(
            () => this.updateStatusBar()
        );

        // Listen for configuration changes
        const configChangeDisposable = vscode.workspace.onDidChangeConfiguration(
            (event) => {
                if (event.affectsConfiguration('alcops.updates.channel') || event.affectsConfiguration('alcops.versionChannel')) {
                    this.versionInfo = null;
                    this.updateStatusBar();
                } else if (event.affectsConfiguration('al.codeAnalyzers')) {
                    this.updateStatusBar();
                }
            }
        );

        // Refresh the analyzer list whenever a new installation completes
        const installDisposable = onDidInstallAnalyzers(() => {
            this.codeAnalyzersManager.refresh();
            this.versionInfo = null;
            this.updateStatusBar();
        });

        this.disposables.push(this.statusBarItem, editorChangeDisposable, configChangeDisposable, installDisposable);

        // Initial status bar update
        this.updateStatusBar();
    }

    /**
     * Updates the status bar display with the count of active Code Analyzers
     */
    private updateStatusBar(): void {
        const activeCodeAnalyzersCount = this.getActiveCodeAnalyzersCount();

        this.statusBarItem.text = `$(search-fuzzy) ${activeCodeAnalyzersCount}`;
        this.statusBarItem.accessibilityInformation = {
            label: `ALCops: ${activeCodeAnalyzersCount} code analyzer${activeCodeAnalyzersCount === 1 ? '' : 's'} enabled`
        };
        this.statusBarItem.command = 'alcops.selectCodeAnalyzers';
        this.statusBarItem.tooltip = new vscode.MarkdownString(
            formatTooltipMarkdown(this.getVersionInfo(), activeCodeAnalyzersCount)
        );
        this.statusBarItem.show();
    }

    /**
     * Version information for the tooltip, read once and cached until an
     * installation completes or the version channel changes.
     */
    private getVersionInfo(): VersionInfo {
        this.versionInfo ??= gatherVersionInfo();
        return this.versionInfo;
    }

    /**
     * Get the current URI for configuration (prioritizes active editor)
     */
    private getCurrentFileUri(): vscode.Uri | undefined {
        return vscode.window.activeTextEditor?.document.uri;
    }

    /**
     * Get the configuration target the picker writes to (see `resolveConfigTarget`)
     */
    private getCurrentConfigTarget(uri: vscode.Uri | undefined): vscode.ConfigurationTarget {
        const inspected = vscode.workspace.getConfiguration('al', uri).inspect('codeAnalyzers');
        const target = resolveConfigTarget({
            hasWorkspaceFolderValue: inspected?.workspaceFolderValue !== undefined,
            hasWorkspaceValue: inspected?.workspaceValue !== undefined,
            hasGlobalValue: inspected?.globalValue !== undefined,
            workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
            activeFileInWorkspaceFolder: uri !== undefined && vscode.workspace.getWorkspaceFolder(uri) !== undefined,
        });
        return CONFIG_TARGETS[target];
    }

    private getActiveAnalyzers(uri: vscode.Uri | undefined): string[] {
        return parseAnalyzersSetting(vscode.workspace.getConfiguration('al', uri).get('codeAnalyzers'));
    }

    /**
     * Count the number of active Code Analyzers
     */
    private getActiveCodeAnalyzersCount(): number {
        return this.codeAnalyzersManager.countActiveCodeAnalyzers(this.getActiveAnalyzers(this.getCurrentFileUri()));
    }

    /**
     * Show quick-pick menu to select which Code Analyzers to enable/disable
     */
    async selectCodeAnalyzers(): Promise<void> {
        // Ensure the list reflects the latest manifest state before showing the picker
        this.codeAnalyzersManager.refresh();

        const availableCops = this.codeAnalyzersManager.getAvailableCodeAnalyzers();

        const uri = this.getCurrentFileUri();
        const alConfig = vscode.workspace.getConfiguration('al', uri);
        const configTarget = this.getCurrentConfigTarget(uri);
        const currentAnalyzers = this.getActiveAnalyzers(uri);
        const activeSettings = new Set(currentAnalyzers);

        // Discover third-party analyzers from current settings
        const thirdPartyAnalyzers = this.codeAnalyzersManager.discoverThirdPartyAnalyzers(currentAnalyzers);

        // Group analyzers by source
        const defaultAnalyzers = availableCops.filter(cop => cop.source === 'default');
        const alCopsAnalyzers = availableCops.filter(cop => cop.source === 'alcops');

        const quickPickItems: (vscode.QuickPickItem & { setting?: string })[] = [];

        const addGroup = (label: string, analyzers: CodeAnalyzerInfo[], isPicked: (analyzer: CodeAnalyzerInfo) => boolean) => {
            if (analyzers.length === 0) { return; }
            quickPickItems.push({ label, kind: vscode.QuickPickItemKind.Separator });
            quickPickItems.push(...analyzers.map(analyzer => ({
                label: analyzer.label,
                description: analyzer.description,
                setting: analyzer.setting,
                picked: isPicked(analyzer),
            })));
        };

        const isEnabled = (analyzer: CodeAnalyzerInfo) => activeSettings.has(analyzer.setting);
        addGroup('Microsoft Code Analyzers', defaultAnalyzers, isEnabled);
        addGroup('ALCops Code Analyzers', alCopsAnalyzers, isEnabled);
        addGroup('Third-Party Analyzers', thirdPartyAnalyzers, () => true);

        // Show quick-pick menu
        const selectedCops = await vscode.window.showQuickPick(quickPickItems, {
            canPickMany: true,
            placeHolder: 'Select which Code Analyzers to enable',
            title: 'AL Code Analyzers Configuration'
        });

        if (selectedCops === undefined) {
            // User cancelled
            return;
        }

        // Map selected items back to CodeAnalyzerInfo objects (separators have no setting)
        const bySetting = new Map([...availableCops, ...thirdPartyAnalyzers].map(cop => [cop.setting, cop] as const));
        const selectedCopObjects = selectedCops.flatMap(item => {
            const cop = item.setting === undefined ? undefined : bySetting.get(item.setting);
            return cop ? [cop] : [];
        });

        const newAnalyzers = this.codeAnalyzersManager.processSelectedAnalyzers(selectedCopObjects, currentAnalyzers, thirdPartyAnalyzers);

        try {
            await alConfig.update('codeAnalyzers', newAnalyzers, configTarget);
            const count = selectedCopObjects.length;
            const message = count === 0
                ? 'All Code Analyzers have been disabled.'
                : `Selected ${count} Code Analyzer${count === 1 ? '' : 's'}.`;
            showStatusMessage(message);
        } catch (error) {
            void vscode.window.showErrorMessage(`Failed to update Code Analyzers: ${String(error)}`);
            log.error('Error updating Code Analyzers:', error);
        }

        this.updateStatusBar();
    }

    /**
     * Dispose of the status bar item and the listeners
     */
    dispose(): void {
        const disposables = this.disposables;
        this.disposables = [];
        for (const disposable of disposables) {
            disposable.dispose();
        }
    }
}
