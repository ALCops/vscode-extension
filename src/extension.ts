// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { VersionManager } from './version-manager.js';
import { AutoUpdater } from './auto-updater.js';
import { StatusBarManager } from './status-bar-manager.js';
import { CodeActionProgressTracker } from './code-action-progress.js';
import { McpServerManager } from './mcp/mcp-server-manager.js';
import { initLogger, log } from './logger.js';
import { gatherVersionInfo, formatClipboardText, formatVersionBanner } from './version-info.js';
import { showTimedMessage } from './utils.js';
import { migrateLegacySettings } from './settings.js';

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {

    // Create the "ALCops" output channel before anything logs
    initLogger(context);

    // Initialize version manager first; the MCP server manager registers the MCP server
    // definition provider synchronously, before any await, because the contribution point can
    // activate the extension on demand. StatusBarManager subscribes to the AutoUpdater's event.
    const versionManager = new VersionManager(context);
    const mcpServerManager = new McpServerManager(context, versionManager);
    const autoUpdater = new AutoUpdater(versionManager, [mcpServerManager]);
    log.info(`ALCops is now active. ${formatVersionBanner(gatherVersionInfo(mcpServerManager.getVersionState()))}`);

    // Log the resulting versions after every successful installation. The MCP server uses the
    // analyzers in the AL extension's folder, so its definition is refreshed too.
    const installLogDisposable = autoUpdater.onDidInstallAnalyzers((version) => {
        log.info(`Installed ALCops.Analyzers v${version}. ${formatVersionBanner(gatherVersionInfo(mcpServerManager.getVersionState()))}`);
        mcpServerManager.refresh();
    });

    // Initialize status bar manager and wire up the installation event
    const statusBarManager = new StatusBarManager(context, autoUpdater.onDidInstallAnalyzers, mcpServerManager);

    // Show progress for long-running "fix all in project/workspace" code actions
    const codeActionProgressTracker = new CodeActionProgressTracker(context);

    // Register the check updates command
    const checkUpdatesDisposable = vscode.commands.registerCommand('alcops.checkUpdates', async () => {
        try {
            await autoUpdater.checkUpdatesManually();
        } catch (error) {
            log.error('Check updates command failed:', error);
        }
    });

    // Register the install command
    const installDisposable = vscode.commands.registerCommand('alcops.install', async () => {
        try {
            await autoUpdater.installLatestVersion();
        } catch (error) {
            log.error('Install update command failed:', error);
        }
    });

    // Register the copy version information command
    const copyVersionInfoDisposable = vscode.commands.registerCommand('alcops.copyVersionInfo', async () => {
        try {
            await vscode.env.clipboard.writeText(formatClipboardText(gatherVersionInfo(mcpServerManager.getVersionState())));
            showTimedMessage('ALCops version information copied to clipboard.');
        } catch (error) {
            log.error('Copy version information command failed:', error);
        }
    });

    context.subscriptions.push(
        statusBarManager,
        codeActionProgressTracker,
        autoUpdater,
        mcpServerManager,
        installLogDisposable,
        checkUpdatesDisposable,
        installDisposable,
        copyVersionInfoDisposable
    );

    // In the background, after the commands are registered so they are available immediately,
    // four independent steps:
    // - Migrate the legacy update settings (user scope only). Never rejects. Nothing waits for it:
    //   getUpdateSettings() falls back to the legacy values, so a slow settings write does not
    //   delay the legacy pending install or reinstall.
    // - Start the periodic update check. It does not wait for the startup checks, which can wait
    //   on an open prompt for a long time; its first tick is at least an hour away and is skipped
    //   while a prompt is open or an install is running (also one of the MCP server).
    // - Run the startup checks (cleanup of replaced files, legacy pending install, reinstallation, auto-updates).
    // - Run the MCP server startup checks (.NET SDK detection, first install). Never rejects.
    // While an install is running, AutoUpdater refuses a second one (e.g. from a command);
    // the installation mutex in the downloader remains a lower-level safeguard.
    void migrateLegacySettings();
    autoUpdater.startPeriodicChecks();
    void autoUpdater.performStartupChecks()
        .catch((error: unknown) => log.error('Error during the startup checks:', error));
    void mcpServerManager.performStartupChecks();
}

// This method is called when your extension is deactivated
export function deactivate() { }
