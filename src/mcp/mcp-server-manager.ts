import * as fs from 'fs';
import * as vscode from 'vscode';
import type { UpdateCompanion } from '../auto-updater.js';
import { getAnalyzersPath } from '../al-extension-handler.js';
import { queryLatestVersion as queryNuGetLatestVersion } from '../downloader.js';
import { log, showLog } from '../logger.js';
import { getMcpSettings, getUpdateSettings, MCP_SETTINGS_SECTION, type McpSettings, type UpdateChannel } from '../settings.js';
import { formatUpdateMessage, showUpdatePrompt, type UpdatePromptChoice } from '../update-prompt.js';
import { formatError, showTimedMessage } from '../utils.js';
import type { VersionManager } from '../version-manager.js';
import { detectDotnetSdk, MIN_SDK_MAJOR, type SdkStatus } from './dotnet-cli.js';
import { APP_JSON_EXCLUDE, APP_JSON_GLOB, isAlAppJson, MAX_APP_JSON_CANDIDATES } from './al-project.js';
import { buildLaunchSpec, describeDevToolsSource, listDirSafe, resolveDevToolsSource, type DevToolsSource, type LaunchSpec } from './mcp-server-definition.js';
import {
    getToolPath,
    installMcpTool,
    readInstalledTool as readInstalledToolFromDisk,
    MCP_PACKAGE_ID,
    type InstalledMcpTool,
} from './mcp-tool-installer.js';

/** Id of the provider, as declared in `contributes.mcpServerDefinitionProviders`. */
export const MCP_PROVIDER_ID = 'alcops.mcp';

export const DOTNET_DOWNLOAD_URL = 'https://dotnet.microsoft.com/download/dotnet/10.0';
const OPEN_DOWNLOAD_PAGE = 'Open download page';
const RETRY = 'Retry';
const SHOW_LOG = 'Show Log';
const PRODUCT = 'ALCops MCP server';

/** Injectable dependencies, so tests do not run `dotnet` or query NuGet. */
export interface McpServerManagerDeps {
    detectSdk: () => Promise<SdkStatus>;
    installTool: (options: { version: string; toolPath: string }) => Promise<InstalledMcpTool>;
    readInstalledTool: (toolPath: string) => InstalledMcpTool | null;
    queryLatestVersion: (channel: UpdateChannel, packageId: string) => Promise<string | null>;
    fileExists: (filePath: string) => boolean;
    listDir: (dir: string) => string[];
    /** Wait, e.g. the random delay before the first install. */
    sleep: (ms: number) => Promise<void>;
}

/** Delay that coalesces bursts of `app.json` watcher events. */
export const APP_JSON_DEBOUNCE_MS = 500;

/** Upper bound of the random delay before the first install, so windows restored together rarely install at once. */
export const FIRST_INSTALL_MAX_DELAY_MS = 3000;

const DEFAULT_DEPS: McpServerManagerDeps = {
    detectSdk: () => detectDotnetSdk(),
    installTool: options => installMcpTool(options),
    readInstalledTool: toolPath => readInstalledToolFromDisk(toolPath),
    queryLatestVersion: (channel, packageId) => queryNuGetLatestVersion(channel, packageId),
    fileExists: filePath => fs.existsSync(filePath),
    listDir: dir => listDirSafe(dir),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/** Result of {@link McpServerManager.install}: the installed tool, `busy` when refused, null on error. */
export type McpInstallResult = InstalledMcpTool | 'busy' | null;

/** Options of {@link McpServerManager.install}. */
export interface McpInstallOptions {
    reason: string;
    /** Show the "Installing" and "installed" toasts and report every failure (unless `automatic`). */
    interactive: boolean;
    /**
     * An automatic update (`auto` mode): the toasts are shown, but a failure is reported only
     * once per session (on Windows a running server makes every attempt fail).
     */
    automatic?: boolean;
}

/** A failed install, reported once the in-flight guard is released. */
interface InstallFailure {
    error: unknown;
    /** A version was installed before, so on Windows a running server may lock the shim. */
    wasInstalled: boolean;
}

/** MCP server details for the status bar tooltip, the clipboard block and the log banner. */
export interface McpVersionState {
    enabled: boolean;
    /** Installed version of the managed tool; null for a custom server, when disabled or not installed. */
    serverVersion: string | null;
    /** `unavailable`: this VS Code has no MCP server API (the provider could not be registered). */
    serverSource: 'managed' | 'custom' | 'disabled' | 'unavailable';
    /** The executable that is started; null when disabled or not installed. */
    serverPath: string | null;
    /** Where the DevTools come from (see {@link describeDevToolsSource}); null when disabled. */
    devToolsSource: string | null;
    /** The .NET SDK found; null when not detected (yet), missing, or not needed. */
    sdkVersion: string | null;
}

/** Version strings from NuGet and from the `.store` folder names may differ in case. */
function sameVersion(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}

/**
 * Makes the ALCops MCP server available to VS Code: registers the MCP server definition
 * provider, installs and updates the `ALCops.Mcp` .NET tool in the extension's global storage,
 * and reports problems once per session. The only MCP module that uses the VS Code API.
 */
export class McpServerManager implements vscode.Disposable, UpdateCompanion {
    private readonly _onDidChange = new vscode.EventEmitter<void>();
    /** Fires when the server definition may have changed (install, settings, folders, analyzers). */
    public readonly onDidChange: vscode.Event<void> = this._onDidChange.event;

    private readonly toolPath: string;
    private readonly deps: McpServerManagerDeps;
    private readonly disposables: vscode.Disposable[] = [];

    /** Result of the last SDK detection; undefined while it has not run (the provider is optimistic then). */
    private sdkStatus: SdkStatus | undefined;
    private sdkNotifiedThisSession = false;
    private installFailureNotifiedThisSession = false;
    private inFlightInstall: Promise<McpInstallResult> | undefined;
    private inFlightStartupChecks: Promise<void> | undefined;
    private openPrompts = 0;
    /** Last logged definition, so the log only gets a line when it changes. */
    private lastLoggedSpec: string | undefined;
    /** `alcops.mcp.serverPath` value that was already reported as missing. */
    private warnedMissingServerPath: string | undefined;
    /** False when the MCP server API is missing or the registration failed: everything is a no-op then. */
    private readonly available: boolean;
    /** The startup checks were skipped because the workspace had no AL project; a folder change runs them again. */
    private startupSkippedNoProject = false;
    /** Pending debounced `app.json` watcher event. */
    private appJsonDebounce: ReturnType<typeof setTimeout> | undefined;

    constructor(context: vscode.ExtensionContext, private readonly versionManager: VersionManager, deps: Partial<McpServerManagerDeps> = {}) {
        this.deps = { ...DEFAULT_DEPS, ...deps };
        this.toolPath = getToolPath(context.globalStorageUri.fsPath);

        // Registered synchronously: the contribution point can activate the extension on demand
        this.available = this.registerProvider(context);
        if (!this.available) {
            return;
        }

        this.disposables.push(
            vscode.workspace.onDidChangeConfiguration(event => {
                if (!event.affectsConfiguration(MCP_SETTINGS_SECTION) && !event.affectsConfiguration('alcops.updates.channel')) {
                    return;
                }
                this.refresh();
                if (event.affectsConfiguration(`${MCP_SETTINGS_SECTION}.enabled`)
                    || event.affectsConfiguration(`${MCP_SETTINGS_SECTION}.serverPath`)) {
                    const settings = getMcpSettings();
                    if (settings.enabled && !settings.serverPath) {
                        // Turned on, or back to the managed install: install it if needed
                        void this.performStartupChecks();
                    }
                }
            }),
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.onProjectsChanged()),
        );

        // An AL project can appear later (e.g. "AL: Go!" in an empty folder) or stop being one
        const watcher = vscode.workspace.createFileSystemWatcher(APP_JSON_GLOB);
        this.disposables.push(
            watcher,
            watcher.onDidCreate(uri => this.onAppJsonChanged(uri)),
            watcher.onDidChange(uri => this.onAppJsonChanged(uri)),
            watcher.onDidDelete(uri => this.onAppJsonChanged(uri)),
        );
    }

    /**
     * Register the MCP server definition provider. Never throws: a VS Code without the API
     * (or a failing registration) only gets a warning in the log, and activation continues.
     */
    private registerProvider(context: vscode.ExtensionContext): boolean {
        try {
            // The typings say the API is always there; older or forked hosts may lack it
            const lm = (vscode as { lm?: Partial<typeof vscode.lm> }).lm;
            if (typeof lm?.registerMcpServerDefinitionProvider !== 'function') {
                log.warn('This VS Code has no MCP server API (vscode.lm.registerMcpServerDefinitionProvider). The ALCops MCP server is not available.');
                return false;
            }
            context.subscriptions.push(lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID, {
                onDidChangeMcpServerDefinitions: this.onDidChange,
                provideMcpServerDefinitions: token => this.provideMcpServerDefinitions(token),
            }));
            return true;
        } catch (error) {
            log.warn(`Failed to register the ALCops MCP server provider: ${formatError(error)}. The ALCops MCP server is not available.`);
            return false;
        }
    }

    /** Watcher event: ignore `node_modules`, and debounce bursts (e.g. a git checkout). */
    private onAppJsonChanged(uri: vscode.Uri): void {
        if (/[\\/]node_modules[\\/]/.test(uri.fsPath)) {
            return;
        }
        clearTimeout(this.appJsonDebounce);
        this.appJsonDebounce = setTimeout(() => {
            this.appJsonDebounce = undefined;
            this.onProjectsChanged();
        }, APP_JSON_DEBOUNCE_MS);
    }

    /** Workspace folders or an `app.json` changed: refresh, and run startup checks skipped for lack of a project. */
    private onProjectsChanged(): void {
        this.refresh();
        if (this.startupSkippedNoProject) {
            void this.performStartupChecks();
        }
    }

    /**
     * True when the workspace contains an AL project: an `app.json` with the AL keys (Expo and
     * React Native use the same file name). Reads at most a few candidates; never throws.
     */
    private async hasAlProject(token?: vscode.CancellationToken): Promise<boolean> {
        if ((vscode.workspace.workspaceFolders ?? []).length === 0) {
            return false;
        }
        const candidates = await vscode.workspace.findFiles(APP_JSON_GLOB, APP_JSON_EXCLUDE, MAX_APP_JSON_CANDIDATES, token);
        for (const uri of candidates) {
            try {
                const bytes = await vscode.workspace.fs.readFile(uri);
                if (isAlAppJson(Buffer.from(bytes).toString('utf8'))) {
                    return true;
                }
            } catch (error) {
                log.debug(`Could not read ${uri.fsPath}: ${formatError(error)}`);
            }
        }
        return false;
    }

    /** True while an update prompt is open or an install is running. */
    isBusy(): boolean {
        return this.openPrompts > 0 || this.inFlightInstall !== undefined;
    }

    /** Tell VS Code to ask for the server definition again. */
    refresh(): void {
        this._onDidChange.fire();
    }

    /**
     * The provider callback. Non-interactive and never throws: returns no server when the
     * integration is off, the server is not installed or cannot run, or the workspace has
     * no AL project.
     */
    async provideMcpServerDefinitions(token: vscode.CancellationToken): Promise<vscode.McpServerDefinition[]> {
        try {
            const settings = getMcpSettings();
            if (!settings.enabled) {
                return [];
            }
            const server = this.resolveServer(settings);
            if (!server) {
                return [];
            }

            if (!await this.hasAlProject(token) || token.isCancellationRequested) {
                return [];
            }
            const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);

            const devTools = this.resolveDevTools(settings);
            const spec = buildLaunchSpec({
                executable: server.executable,
                version: server.version,
                analyzersVersion: this.versionManager.getInstalledALCopsVersionFromManifest(),
                workspaceFolders: folders,
                devTools,
                channel: getUpdateSettings().channel,
                proxyAlmcp: settings.proxyAlmcp,
                additionalArgs: settings.additionalArgs,
            });
            this.logSpec(spec, devTools);

            const definition = new vscode.McpStdioServerDefinition(spec.label, spec.command, spec.args, {}, spec.version);
            definition.cwd = vscode.Uri.file(spec.cwd);
            return [definition];
        } catch (error) {
            log.error('Failed to provide the ALCops MCP server definition:', error);
            return [];
        }
    }

    /** The executable to start and its version, or null when there is none to start. */
    private resolveServer(settings: McpSettings): { executable: string; version: string | undefined } | null {
        if (settings.serverPath) {
            if (!this.deps.fileExists(settings.serverPath)) {
                if (this.warnedMissingServerPath !== settings.serverPath) {
                    this.warnedMissingServerPath = settings.serverPath;
                    log.warn(`alcops.mcp.serverPath does not exist: ${settings.serverPath}. The ALCops MCP server is not available.`);
                }
                return null;
            }
            return { executable: settings.serverPath, version: undefined };
        }

        if (this.sdkStatus?.kind === 'missing') {
            return null;
        }
        const installed = this.deps.readInstalledTool(this.toolPath);
        return installed ? { executable: installed.executable, version: installed.version } : null;
    }

    private resolveDevTools(settings: McpSettings): DevToolsSource {
        return resolveDevToolsSource({
            settingPath: settings.devToolsPath,
            alAnalyzersDir: getAnalyzersPath(),
            fileExists: this.deps.fileExists,
            listDir: this.deps.listDir,
        });
    }

    private logSpec(spec: LaunchSpec, devTools: DevToolsSource): void {
        const remote = vscode.env.remoteName ? `, remote: ${vscode.env.remoteName}` : '';
        const line = `ALCops MCP server: ${spec.command} ${JSON.stringify(spec.args)} (version: ${spec.version ?? 'custom'}, cwd: ${spec.cwd}, DevTools: ${describeDevToolsSource(devTools)}${remote})`;
        if (line !== this.lastLoggedSpec) {
            this.lastLoggedSpec = line;
            log.info(line);
        }
    }

    /**
     * Background startup step: detect the .NET SDK and install the server when it is missing
     * (no prompt, whatever the update mode, like the analyzers' first install). Never rejects.
     * Concurrent calls share one run.
     */
    performStartupChecks(): Promise<void> {
        if (!this.available) {
            return Promise.resolve();
        }
        this.inFlightStartupChecks ??= this.runStartupChecks(false).finally(() => {
            this.inFlightStartupChecks = undefined;
        });
        return this.inFlightStartupChecks;
    }

    private async runStartupChecks(interactive: boolean): Promise<void> {
        try {
            const settings = getMcpSettings();
            if (!settings.enabled) {
                log.debug('The ALCops MCP server is disabled (alcops.mcp.enabled).');
                return;
            }
            if (settings.serverPath) {
                log.info(`Using the ALCops MCP server from alcops.mcp.serverPath: ${settings.serverPath}`);
                this.refresh();
                return;
            }

            // Only AL windows detect the SDK, install the server and show notifications
            if (!await this.hasAlProject()) {
                this.startupSkippedNoProject = true;
                log.debug('No app.json in the workspace. Skipping the ALCops MCP server startup checks.');
                return;
            }
            this.startupSkippedNoProject = false;

            if (!await this.ensureSdk(interactive)) {
                return;
            }

            const installed = this.deps.readInstalledTool(this.toolPath);
            if (installed) {
                log.debug(`ALCops MCP server v${installed.version} is installed in ${this.toolPath}.`);
                this.refresh();
                return;
            }

            // Windows restored together would all install at once: wait a moment, then look again.
            // Another window can still install at the same time; the second dotnet call then
            // fails or finds it installed, and the next start heals either way.
            await this.deps.sleep(Math.random() * FIRST_INSTALL_MAX_DELAY_MS);
            if (this.deps.readInstalledTool(this.toolPath)) {
                log.debug('The ALCops MCP server was installed by another window meanwhile.');
                this.refresh();
                return;
            }

            const latest = await this.deps.queryLatestVersion(getUpdateSettings().channel, MCP_PACKAGE_ID);
            if (!latest) {
                log.warn('Could not determine the latest ALCops MCP server version. It is installed at a later start.');
                return;
            }
            await this.install(latest, { reason: 'first installation', interactive });
        } catch (error) {
            log.error('Error during the ALCops MCP server startup checks:', error);
        }
    }

    /** Detect the SDK; on failure notify (once per session unless interactive) and refresh. */
    private async ensureSdk(interactive: boolean): Promise<boolean> {
        const status = await this.deps.detectSdk();
        this.sdkStatus = status;
        if (status.kind === 'missing') {
            log.warn(`The ALCops MCP server needs the .NET ${MIN_SDK_MAJOR} SDK: ${status.detail}.`);
            this.notifySdkMissing(status, interactive);
            this.refresh();
            return false;
        }
        log.debug(`.NET SDK ${status.version} found.`);
        return true;
    }

    /**
     * The single install path of the MCP server tool (install, update and downgrade).
     * Never throws: returns null on error, `busy` when another install is running.
     */
    async install(version: string, opts: McpInstallOptions): Promise<McpInstallResult> {
        if (this.inFlightInstall) {
            log.info(`Skipping the ALCops MCP server v${version} install (${opts.reason}): an installation is already in progress.`);
            if (opts.interactive) {
                showTimedMessage('ALCops: an MCP server installation is already in progress.');
            }
            return 'busy';
        }

        let failure: InstallFailure | undefined;
        this.inFlightInstall = this.runInstall(version, opts, f => { failure = f; });
        let result: McpInstallResult;
        try {
            result = await this.inFlightInstall;
        } finally {
            this.inFlightInstall = undefined;
        }
        // Only now, so "Retry" is not refused as busy
        if (failure) {
            this.notifyInstallFailed(version, failure, opts.interactive && !opts.automatic);
        }
        return result;
    }

    private async runInstall(version: string, opts: McpInstallOptions, onFailure: (failure: InstallFailure) => void): Promise<McpInstallResult> {
        log.info(`Installing the ALCops MCP server v${version} (${opts.reason}) in ${this.toolPath}...`);
        if (opts.interactive) {
            showTimedMessage(`ALCops: Installing MCP server v${version}...`);
        }
        const wasInstalled = this.deps.readInstalledTool(this.toolPath) !== null;

        try {
            const installed = await this.deps.installTool({ version, toolPath: this.toolPath });
            log.info(`Installed the ALCops MCP server v${installed.version}.`);
            if (opts.interactive) {
                showTimedMessage(`${PRODUCT} v${installed.version} installed.`);
            }
            await this.clearSkipIfInstalled(installed.version);
            this.refresh();
            return installed;
        } catch (error) {
            log.error(`Failed to install the ALCops MCP server v${version}:`, error);
            onFailure({ error, wasInstalled });
            return null;
        }
    }

    private async clearSkipIfInstalled(version: string): Promise<void> {
        try {
            const skipped = this.versionManager.getSkippedMcpVersion();
            if (skipped && sameVersion(skipped, version)) {
                await this.versionManager.clearSkippedMcpVersion();
            }
        } catch (error) {
            log.warn(`Failed to clear the skipped ALCops MCP server version: ${formatError(error)}`);
        }
    }

    /**
     * Update check, called by the AutoUpdater after the analyzers' check (on the same check slot).
     * Skipped when the integration is off, a custom server is used, nothing is installed yet
     * (the startup checks install it), the SDK is missing, or a prompt or install is running.
     */
    async checkForUpdates(opts: { periodic: boolean; manual: boolean }): Promise<void> {
        // A manual check reports why it did nothing; an automatic one stays silent
        const skip = (message: string): void => {
            if (opts.manual) {
                showTimedMessage(message);
            }
        };
        if (!this.available) {
            skip(`${PRODUCT}: this VS Code has no MCP server API.`);
            return;
        }
        const settings = getMcpSettings();
        if (!settings.enabled) {
            skip(`${PRODUCT} is disabled (alcops.mcp.enabled).`);
            return;
        }
        if (settings.serverPath) {
            skip(`${PRODUCT}: alcops.mcp.serverPath is set, so its updates are not managed by ALCops.`);
            return;
        }
        if (this.isBusy()) {
            skip(`${PRODUCT}: an installation or update prompt is already in progress.`);
            return;
        }
        // Automatic checks only in AL windows; the command may run anywhere
        if (!opts.manual && !await this.hasAlProject()) {
            return;
        }
        if (this.sdkStatus?.kind !== 'ok') {
            if (opts.manual) {
                // Detect again (the SDK may have been installed since); ensureSdk reports a missing one
                if (!await this.ensureSdk(true)) {
                    return;
                }
                // The provider returned nothing while the SDK was missing: let VS Code ask again
                this.refresh();
            } else if (this.sdkStatus !== undefined || !await this.ensureSdk(false)) {
                // Known to be missing, or the startup detection has not finished and finds none
                return;
            }
        }
        const installed = this.deps.readInstalledTool(this.toolPath);
        if (!installed) {
            if (opts.manual) {
                await this.installLatestVersion('manual update check');
            }
            return;
        }

        const latest = await this.deps.queryLatestVersion(getUpdateSettings().channel, MCP_PACKAGE_ID);
        if (!latest) {
            log.info('Could not determine the latest ALCops MCP server version.');
            return;
        }
        if (sameVersion(latest, installed.version)) {
            if (opts.manual) {
                showTimedMessage(`${PRODUCT} is up to date (v${installed.version})`);
            }
            return;
        }

        if (!opts.manual) {
            const skipped = this.versionManager.getSkippedMcpVersion();
            if (skipped && sameVersion(skipped, latest)) {
                log.debug(`ALCops MCP server v${latest} was skipped by the user. Not offering it.`);
                return;
            }
            const mode = getUpdateSettings().mode;
            if (mode === 'manual') {
                return;
            }
            if (mode === 'auto') {
                await this.install(latest, {
                    reason: opts.periodic ? 'periodic automatic update' : 'automatic update',
                    interactive: true,
                    automatic: true,
                });
                return;
            }
        }

        await this.promptForUpdate(installed.version, latest, opts.manual);
    }

    private async promptForUpdate(currentVersion: string, version: string, manual: boolean): Promise<void> {
        let choice: UpdatePromptChoice;
        this.openPrompts++;
        try {
            choice = await showUpdatePrompt(formatUpdateMessage(PRODUCT, currentVersion, version));
        } finally {
            this.openPrompts--;
        }

        const now = this.deps.readInstalledTool(this.toolPath);
        if (choice && now && sameVersion(now.version, version)) {
            log.debug(`ALCops MCP server v${version} is already installed. Ignoring the update prompt choice.`);
            return;
        }
        if (choice === 'install') {
            await this.install(version, { reason: manual ? 'manual update check' : 'update notification', interactive: true });
        } else if (choice === 'skip') {
            await this.versionManager.setSkippedMcpVersion(version);
            showTimedMessage(`${PRODUCT} v${version} will be skipped. Use "Check for Updates" to install it later.`);
        }
    }

    /** Install the latest version of the channel (`alcops.install` command). */
    async installLatest(): Promise<void> {
        const settings = getMcpSettings();
        if (!this.available || !settings.enabled || settings.serverPath) {
            return;
        }
        if (!await this.ensureSdk(true)) {
            return;
        }
        await this.installLatestVersion('install command');
    }

    /** Query the latest version of the channel and install it interactively (SDK already checked). */
    private async installLatestVersion(reason: string): Promise<void> {
        const latest = await this.deps.queryLatestVersion(getUpdateSettings().channel, MCP_PACKAGE_ID);
        if (!latest) {
            void vscode.window.showErrorMessage('Could not determine the latest ALCops MCP server version');
            return;
        }
        await this.install(latest, { reason, interactive: true });
    }

    /** The MCP server details for the version information. */
    getVersionState(): McpVersionState {
        const settings = getMcpSettings();
        const sdkVersion = this.sdkStatus?.kind === 'ok' ? this.sdkStatus.version : null;
        if (!this.available) {
            return { enabled: settings.enabled, serverVersion: null, serverSource: 'unavailable', serverPath: null, devToolsSource: null, sdkVersion };
        }
        if (!settings.enabled) {
            return { enabled: false, serverVersion: null, serverSource: 'disabled', serverPath: null, devToolsSource: null, sdkVersion };
        }

        const devToolsSource = describeDevToolsSource(this.resolveDevTools(settings));
        if (settings.serverPath) {
            return { enabled: true, serverVersion: null, serverSource: 'custom', serverPath: settings.serverPath, devToolsSource, sdkVersion };
        }
        const installed = this.deps.readInstalledTool(this.toolPath);
        return {
            enabled: true,
            serverVersion: installed?.version ?? null,
            serverSource: 'managed',
            serverPath: installed?.executable ?? null,
            devToolsSource,
            sdkVersion,
        };
    }

    /** Warn that the .NET 10 SDK is missing. Background calls notify once per session. */
    private notifySdkMissing(status: Extract<SdkStatus, { kind: 'missing' }>, interactive: boolean): void {
        if (!interactive && this.sdkNotifiedThisSession) {
            return;
        }
        this.sdkNotifiedThisSession = true;
        void this.showSdkMissing(status);
    }

    private async showSdkMissing(status: Extract<SdkStatus, { kind: 'missing' }>): Promise<void> {
        try {
            const choice = await vscode.window.showWarningMessage(
                status.reason === 'failed'
                    ? `${PRODUCT} could not check for the .NET 10 SDK (${status.detail}). Check the .NET installation, or turn the server off with "alcops.mcp.enabled".`
                    : `${PRODUCT} needs the .NET 10 SDK (${status.detail}). Install it to make the ALCops tools available to AI agents, or turn the server off with "alcops.mcp.enabled".`,
                OPEN_DOWNLOAD_PAGE, RETRY);
            if (choice === OPEN_DOWNLOAD_PAGE) {
                await vscode.env.openExternal(vscode.Uri.parse(DOTNET_DOWNLOAD_URL));
            } else if (choice === RETRY) {
                await this.runStartupChecks(true);
            }
        } catch (error) {
            log.warn(`Failed to show the .NET SDK notification: ${formatError(error)}`);
        }
    }

    /** Report a failed install. Background calls notify once per session. */
    private notifyInstallFailed(version: string, failure: InstallFailure, interactive: boolean): void {
        if (!interactive && this.installFailureNotifiedThisSession) {
            return;
        }
        this.installFailureNotifiedThisSession = true;
        void this.showInstallFailed(version, failure);
    }

    private async showInstallFailed(version: string, { error, wasInstalled }: InstallFailure): Promise<void> {
        try {
            // Only the first line: the full dotnet output is in the log
            const reason = formatError(error).split(/\r?\n/)[0];
            const lockHint = wasInstalled && process.platform === 'win32'
                ? ' If the server is running, stop it ("MCP: List Servers") and retry.'
                : '';
            const choice = await vscode.window.showErrorMessage(
                `Failed to install the ${PRODUCT} v${version}: ${reason}${lockHint}`, RETRY, SHOW_LOG);
            if (choice === RETRY) {
                await this.install(version, { reason: 'retry', interactive: true });
            } else if (choice === SHOW_LOG) {
                showLog();
            }
        } catch (notifyError) {
            log.warn(`Failed to show the MCP server install failure: ${formatError(notifyError)}`);
        }
    }

    dispose(): void {
        clearTimeout(this.appJsonDebounce);
        this.appJsonDebounce = undefined;
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
        this.disposables.length = 0;
        this._onDidChange.dispose();
    }
}
