import * as vscode from 'vscode';
import { CodeAnalyzersManager } from './code-analyzers-manager.js';
import { getAnalyzersPath } from './al-extension-handler.js';
import { showTimedMessage } from './utils.js';
import { log } from './logger.js';
import { gatherVersionInfo, formatTooltipMarkdown, VersionInfo } from './version-info.js';
import type { McpServerManager } from './mcp/mcp-server-manager.js';

export class StatusBarManager {
    private statusBarItem: vscode.StatusBarItem;
    private disposables: vscode.Disposable[] = [];
    private codeAnalyzersManager: CodeAnalyzersManager | null = null;
    /** Cached so the tooltip does not re-read the manifest on every editor switch. */
    private versionInfo: VersionInfo | null = null;

    constructor(
        context: vscode.ExtensionContext,
        onDidInstallAnalyzers: vscode.Event<string>,
        private readonly mcpServerManager?: McpServerManager,
    ) {
        // Create status bar item on the left side, before the language mode
        this.statusBarItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Left,
            100 // High priority to show it early
        );
        this.statusBarItem.name = 'ALCops';

        // Initialize Code Analyzers Manager with the AL extension's analyzers path
        try {
            const analyzerPath = getAnalyzersPath();
            // Fall back to default analyzers when the path cannot be resolved
            this.codeAnalyzersManager = new CodeAnalyzersManager(analyzerPath ?? '');
        } catch {
            // Initialize with default analyzers even if error occurs
            this.codeAnalyzersManager = new CodeAnalyzersManager('');
        }

        // Register the select command
        const selectDisposable = vscode.commands.registerCommand(
            'alcops.selectCodeAnalyzers',
            () => this.selectCodeAnalyzers()
        );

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
            this.codeAnalyzersManager?.refresh();
            this.versionInfo = null;
            this.updateStatusBar();
        });

        this.disposables.push(selectDisposable, editorChangeDisposable, configChangeDisposable, installDisposable);

        // The MCP server state changed (install, settings, folders): rebuild the tooltip
        if (mcpServerManager) {
            this.disposables.push(mcpServerManager.onDidChange(() => {
                this.versionInfo = null;
                this.updateStatusBar();
            }));
        }
        context.subscriptions.push(...this.disposables);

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
     * installation completes, the version channel changes or the MCP server state changes.
     */
    private getVersionInfo(): VersionInfo {
        this.versionInfo ??= gatherVersionInfo(this.mcpServerManager?.getVersionState() ?? null);
        return this.versionInfo;
    }

    /**
     * Get the current URI for configuration (prioritizes active editor)
     */
    private getCurrentFileUri(): vscode.Uri | undefined {
        if (vscode.window.activeTextEditor) {
            return vscode.window.activeTextEditor.document.uri;
        }
        return undefined;
    }

    /**
     * Get the configuration target that's currently being used
     */
    private getCurrentConfigTarget(): vscode.ConfigurationTarget {
        const uri = this.getCurrentFileUri();
        const currentAnalyzerSettings = vscode.workspace.getConfiguration('al', uri).inspect('codeAnalyzers');

        // Priority: WorkspaceFolder > Workspace > Global
        if (currentAnalyzerSettings?.workspaceFolderValue) {
            return vscode.ConfigurationTarget.WorkspaceFolder;
        }
        if (currentAnalyzerSettings?.workspaceValue) {
            return vscode.ConfigurationTarget.Workspace;
        }
        return vscode.ConfigurationTarget.Global;
    }

    private getActiveAnalyzers(uri: vscode.Uri | undefined): string[] {
        const raw = vscode.workspace.getConfiguration('al', uri).get<string | string[]>('codeAnalyzers', '');
        return Array.isArray(raw) ? raw : raw.split(',').map(a => a.trim()).filter(a => a);
    }

    /**
     * Count the number of active Code Analyzers
     */
    private getActiveCodeAnalyzersCount(): number {
        if (!this.codeAnalyzersManager) { return 0; }
        return this.codeAnalyzersManager.countActiveCodeAnalyzers(this.getActiveAnalyzers(this.getCurrentFileUri()));
    }

    private isCodeAnalyzerEnabled(analyzer: { setting: string }): boolean {
        return this.getActiveAnalyzers(this.getCurrentFileUri()).includes(analyzer.setting);
    }

    /**
     * Show quick-pick menu to select which Code Analyzers to enable/disable
     */
    private async selectCodeAnalyzers(): Promise<void> {
        if (!this.codeAnalyzersManager) {
            void vscode.window.showErrorMessage('Code Analyzers manager not initialized');
            return;
        }

        // Ensure the list reflects the latest manifest state before showing the picker
        this.codeAnalyzersManager.refresh();

        const availableCops = this.codeAnalyzersManager.getAvailableCodeAnalyzers();

        const uri = this.getCurrentFileUri();
        const alConfig = vscode.workspace.getConfiguration('al', uri);
        const configTarget = this.getCurrentConfigTarget();
        const currentAnalyzers = this.getActiveAnalyzers(uri);

        // Discover third-party analyzers from current settings
        const thirdPartyAnalyzers = this.codeAnalyzersManager.discoverThirdPartyAnalyzers(currentAnalyzers);

        // Group analyzers by source
        const defaultAnalyzers = availableCops.filter(cop => cop.source === 'default');
        const alCopsAnalyzers = availableCops.filter(cop => cop.source === 'alcops');

        const quickPickItems: (vscode.QuickPickItem & { setting?: string })[] = [];

        const addGroup = (label: string, analyzers: { label: string; description: string; setting: string; picked: boolean }[]) => {
            if (analyzers.length === 0) { return; }
            quickPickItems.push({ label, kind: vscode.QuickPickItemKind.Separator });
            quickPickItems.push(...analyzers);
        };

        addGroup('Microsoft Code Analyzers', defaultAnalyzers.map(cop => ({
            label: cop.label,
            description: cop.description,
            setting: cop.setting,
            picked: this.isCodeAnalyzerEnabled(cop),
        })));

        addGroup('ALCops Code Analyzers', alCopsAnalyzers.map(cop => ({
            label: cop.label,
            description: cop.description,
            setting: cop.setting,
            picked: this.isCodeAnalyzerEnabled(cop),
        })));

        addGroup('Third-Party Analyzers', thirdPartyAnalyzers.map(tp => ({
            label: tp.label,
            description: tp.description,
            setting: tp.setting,
            picked: true,
        })));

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

        // Map selected items back to CodeAnalyzerInfo objects
        const allKnownAnalyzers = [...availableCops, ...thirdPartyAnalyzers];
        const selectedCopObjects = selectedCops
            .filter(selected => selected.setting) // exclude separator items
            .map(selected => allKnownAnalyzers.find(cop => cop.setting === selected.setting)!)
            .filter(Boolean);

        const newAnalyzers = this.codeAnalyzersManager.processSelectedAnalyzers(selectedCopObjects, currentAnalyzers, thirdPartyAnalyzers);

        try {
            await alConfig.update('codeAnalyzers', newAnalyzers, configTarget);
            const count = selectedCopObjects.length;
            const message = count === 0
                ? 'All Code Analyzers have been disabled.'
                : `Selected ${count} Code Analyzer${count === 1 ? '' : 's'}.`;
            showTimedMessage(message);
        } catch (error) {
            void vscode.window.showErrorMessage(`Failed to update Code Analyzers: ${String(error)}`);
            log.error('Error updating Code Analyzers:', error);
        }

        this.updateStatusBar();
    }

    /**
     * Dispose of all resources
     */
    dispose(): void {
        this.statusBarItem.dispose();
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
    }
}
