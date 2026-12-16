// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { VersionManager } from './version-manager.js';
import { AutoUpdater } from './auto-updater.js';
import { StatusBarManager } from './status-bar-manager.js';
import { CodeActionProgressTracker } from './code-action-progress.js';
import { initLogger, log } from './logger.js';
import { gatherVersionInfo, formatClipboardText, formatVersionBanner } from './version-info.js';
import { showStatusMessage } from './utils.js';
import { migrateLegacySettings } from './settings.js';

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {

    // Create the "ALCops" output channel before anything logs
    initLogger(context);
    log.info(`ALCops is now active. ${formatVersionBanner(gatherVersionInfo())}`);

    // Initialize version manager and auto updater first; StatusBarManager subscribes to its event
    const versionManager = new VersionManager(context);
    const autoUpdater = new AutoUpdater(versionManager);

    // Log the resulting versions after every successful installation
    const installLogDisposable = autoUpdater.onDidInstallAnalyzers((version) => {
        log.info(`Installed ALCops.Analyzers v${version}. ${formatVersionBanner(gatherVersionInfo())}`);
    });

    // Initialize status bar manager and wire up the installation event
    const statusBarManager = new StatusBarManager(autoUpdater.onDidInstallAnalyzers);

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

    // Register the select code analyzers command (status bar item and quick pick)
    const selectCodeAnalyzersDisposable = vscode.commands.registerCommand('alcops.selectCodeAnalyzers', async () => {
        try {
            await statusBarManager.selectCodeAnalyzers();
        } catch (error) {
            log.error('Select code analyzers command failed:', error);
        }
    });

    // Register the copy version information command
    const copyVersionInfoDisposable = vscode.commands.registerCommand('alcops.copyVersionInfo', async () => {
        try {
            await vscode.env.clipboard.writeText(formatClipboardText(gatherVersionInfo()));
            showStatusMessage('ALCops version information copied to clipboard.');
        } catch (error) {
            log.error('Copy version information command failed:', error);
        }
    });

    context.subscriptions.push(
        statusBarManager,
        codeActionProgressTracker,
        autoUpdater,
        installLogDisposable,
        checkUpdatesDisposable,
        installDisposable,
        selectCodeAnalyzersDisposable,
        copyVersionInfoDisposable
    );

    // In the background, after the commands are registered so they are available immediately,
    // four independent steps:
    // - Migrate the legacy update settings (user scope only). Never rejects. Nothing waits for it:
    //   getUpdateSettings() falls back to the legacy values, so a slow settings write does not
    //   delay the legacy pending install or reinstall.
    // - Start the periodic update check. It does not wait for the startup checks, which can wait
    //   on an open prompt for a long time; its first tick is at least an hour away and is skipped
    //   while a prompt is open or an install is running.
    // - Watch the manifest for installs from other windows: the status bar refreshes and this
    //   window offers a reload. A window whose startup install is refused because another window
    //   holds the install lock relies on this.
    // - Run the startup checks (cleanup of replaced files, legacy pending install, reinstallation, auto-updates).
    // While an install is running, AutoUpdater refuses a second one (e.g. from a command);
    // across windows, the install lock in the analyzers folder lets only one window install at a time.
    void migrateLegacySettings();
    autoUpdater.startPeriodicChecks();
    autoUpdater.startManifestWatcher();
    void autoUpdater.performStartupChecks()
        .catch((error: unknown) => log.error('Error during the startup checks:', error));
}

// This method is called when your extension is deactivated
export function deactivate() { }
