# ALCops VS Code Extension

VS Code extension that manages ALCops code analyzers for the AL programming language (Microsoft Dynamics 365 Business Central). It downloads analyzer DLLs from NuGet, deploys them into the AL Language extension's analyzers folder (the flat `bin/` folder on AL 18+, `bin/Analyzers` on older versions; see `analyzers-layout.ts`), and provides a quick-pick UI for enabling/disabling analyzers.

This file is the single source of truth for AI coding agents (Claude Code, GitHub Copilot, Codex, Cursor, ...). `CLAUDE.md` only imports it. Keep it up to date when architecture or conventions change.

## Build and Test

```bash
npm ci                  # Install dependencies (Node.js v22+)
npm run bundle          # Bundle with esbuild (dev, with sourcemaps)
npm run watch:bundle    # Bundle in watch mode
npm run typecheck       # Type check without emitting
npm run lint            # ESLint
npm run unit-test       # Unit tests (vitest)
npm run compile         # TypeScript compile (for tests)
npm run clean           # Remove out/ and dist/
npx vsce package        # Package VSIX
```

Run in VS Code: press F5 to launch the Extension Development Host.

## Architecture

### Activation and Startup Flow

`extension.ts` is the entry point. On `onStartupFinished` (or on demand through the `mcpServerDefinitionProviders` contribution), it creates five core objects, registers the commands, and only then starts four independent background steps, so commands are available immediately: `void migrateLegacySettings()` (never rejects; nothing waits for it because `getUpdateSettings()` falls back to the legacy values), `autoUpdater.startPeriodicChecks()`, `void autoUpdater.performStartupChecks()` and `void mcpServerManager.performStartupChecks()`. The periodic checks do not wait for the startup checks, which can wait on an open prompt for a long time. While an install is in flight, `AutoUpdater.install()` refuses a second one (for example from a command during startup); the `InstallationMutex` in `downloader.ts` remains a lower-level safeguard against concurrent downloads.

1. **VersionManager** — reads `.alcops-manifest.json` from the AL extension's analyzers folder, tracks installed version, determines if reinstallation is needed (e.g., AL extension updated). Also stores the last update check time and the version the user skipped (`alcops.skippedVersion`) in `globalState`; the last check time is shared by all windows, and `performUpdateCheck()` writes it right after `shouldCheckForUpdates()` passes (before the NuGet query) to claim the slot, which reduces duplicate checks across windows. `shouldCheckForUpdates()` uses `getUpdateSettings().checkIntervalHours`.
2. **AutoUpdater** — orchestrates the startup sequence: cleanup of replaced files (`cleanupAsideFolders`) → legacy pending install → reinstallation check (`VersionManager.needsReinstallation()`: AL extension changed, no manifest, or files listed in the manifest missing on disk, e.g. after a failed rollback; it reinstalls the same version) → auto-update check. Queries NuGet for latest version and respects the update settings from `getUpdateSettings()` (channel stable/beta/alpha, mode auto/notify/manual; see [Update Settings](#update-settings-settingsts)). `startPeriodicChecks()` starts an `UpdateScheduler` (`update-scheduler.ts`): a self-rescheduling `setTimeout` that fires when the shared last check time is one `checkInterval` old, plus `DUE_MARGIN_MS` (1 s, so it never fires just before the check is due) and a random jitter of up to `MAX_JITTER_MS` (5 min). The delay is at least `RETRY_FLOOR_MS` (1 h) after start and after every tick, so a failing or skipped check cannot busy-loop, and is capped at the `setTimeout` maximum of 2^31-1 ms. No timer runs in `manual` mode, a change to the update settings reschedules it, and `dispose()` stops it. A tick runs only `performUpdateCheck({ periodic: true })` (never the cleanup, legacy pending install or reinstall) and is skipped while `isBusy()` (an update prompt is open or an install is in flight). Every install (commands, update prompt, auto-install, legacy pending, reinstall; periodic or not) goes through the single `install(version, { reason, interactive })` method and behaves the same. `downloadALCopsAnalyzers(version)` returns `InstallOutcome = { kind: 'installed'; version; reloadRequired }` (errors are thrown, caught and reported by `install()`, which never rejects). A successful install fires the `onDidInstallAnalyzers` event and clears the skip if that version was skipped. With `reloadRequired` (the AL extension was active) it shows a non-modal "Reload Window" prompt that runs `workbench.action.reloadWindow`, fired with `void` so `install()` returns and `isBusy()` clears while it is open; otherwise the timed success toast. `install()` returns an `InstallResult`: the `InstallOutcome`, `{ kind: 'busy' }` when it refuses because another install is in flight (no download; toast only when interactive), or `null` on error. In the startup chain any result (installed or busy) stops the chain; only a failed install (`null`) falls through to the next step. The legacy pending install (`pendingUpdate`/`pendingVersion` written by older versions) is attempted once: the fields are removed afterwards whatever the result, and only removed (no install) when that version is already installed. An update prompt answered after its version got installed in the meantime is ignored. The update prompt offers `Install Now` / `Skip This Version`; the automatic check never offers or auto-installs the skipped version, the manual "Check for Updates" command ignores the skip.
3. **StatusBarManager** — shows active analyzer count in the status bar, registers the `alcops.selectCodeAnalyzers` command (quick-pick UI). Subscribes to `onDidInstallAnalyzers` to refresh after installs.
4. **CodeActionProgressTracker** (`code-action-progress.ts`) — hooks the AL extension's undocumented `vscode-languageclient` instance (`executeCommand`/`provideCodeActions` middleware, `handleApplyWorkspaceEdit`) to show a progress toast and summary for "fix all in project/workspace" code actions; degrades silently when the internals differ. Pure, unit-tested helpers live in `fix-all-progress.ts`.
5. **McpServerManager** (`mcp/mcp-server-manager.ts`) — makes the ALCops MCP server available to VS Code. Created right after `VersionManager` and before `AutoUpdater`, which receives it as an update companion. See [MCP Server](#mcp-server-mcp).

### MCP Server (`mcp/`)

Makes the [ALCops MCP server](https://github.com/ALCops/mcp-server) (NuGet `ALCops.Mcp`, a .NET 10 tool, command `alcops-mcp`) available to AI agents through `vscode.lm.registerMcpServerDefinitionProvider` (id `alcops.mcp`, declared in `contributes.mcpServerDefinitionProviders`). The server is reused, not duplicated; the extension manages install, configuration and updates.

- **Pure / VS Code split**: `dotnet-cli.ts` (`execFile` without a shell, SDK detection with `dotnet --list-sdks`, major >= 10), `mcp-tool-installer.ts` (tool path `<globalStorage>/mcp-tools`, installed version read from `.store/alcops.mcp/<version>/` without running `dotnet`, one `dotnet tool install ALCops.Mcp --tool-path <p> --version <v> --allow-downgrade` for install, update and downgrade; success is decided by what is on disk afterwards) and `mcp-server-definition.ts` (DevTools chain and command line) are VS Code-free and unit-tested. `mcp-server-manager.ts` is the only MCP module that imports `vscode`; its dependencies (`detectSdk`, `installTool`, `readInstalledTool`, `queryLatestVersion`, `fileExists`) are injectable for tests.
- **Provider**: registered synchronously in the constructor, before any `await`, guarded: when the host has no `vscode.lm.registerMcpServerDefinitionProvider` or the registration throws, a warning is logged and the manager is unavailable (startup checks and companion calls are no-ops, version info says `unavailable`) while activation continues. `provideMcpServerDefinitions` is non-interactive and never throws: no server when `alcops.mcp.enabled` is false, the executable is missing, the SDK is known to be missing, or there is no AL project: `hasAlProject()` reads up to 5 `findFiles('**/app.json', '**/node_modules/**', 5)` candidates and needs one that the pure `isAlAppJson()` (`al-project.ts`) accepts (`id`, `publisher`, `version` plus `platform`/`application`/`runtime`/`idRanges`; not Expo/React Native). One `McpStdioServerDefinition` labelled `ALCops`: `--projects` with all folders joined by `;`, `cwd` the first folder, `version` the installed tool version plus the installed analyzers version as build metadata (`0.2.0+analyzers.1.4.0`, `buildDefinitionVersion`), so VS Code offers a refresh after either install. The command line is logged when it changes. `onDidChangeMcpServerDefinitions` fires after an install, on an `alcops.mcp.*` or `alcops.updates.channel` change, a workspace folder change, an `app.json` create/change/delete (file system watcher) and an analyzers install.
- **DevTools chain** (`resolveDevToolsSource`): `alcops.mcp.devToolsPath` → `--devtools-path <it>`; else the AL extension's analyzers folder (`getAnalyzersPath()`) when it holds `Microsoft.Dynamics.Nav.CodeAnalysis.dll` and `almcp.dll` → `--devtools-path <dir>`, plus `--alcops-analyzers off` when an `ALCops.*.dll` is already there (reuses the installed DLLs), else the channel's provisioning mode until the analyzers are installed; else nothing, and the server probes itself with `--alcops-analyzers latest` (stable) or `prerelease` (beta/alpha). Then `--no-proxy` when `alcops.mcp.proxyAlmcp` is false, then `alcops.mcp.additionalArgs`.
- **Startup**: `performStartupChecks()` never rejects: disabled → nothing; `alcops.mcp.serverPath` set → used as is (no SDK check, install or updates); no AL project → nothing (debug log; a workspace folder change or a new `app.json` runs the checks again), so non-AL windows never detect the SDK, install or notify; else detect the SDK, and install the latest version of the channel without a prompt or toast when the tool is missing (whatever the update mode). Before that first install it waits a random 0-3 s and looks again, so windows restored together rarely install at once. The race is not closed: two windows can still run `dotnet tool install` concurrently; the loser fails (one error per session) or finds the tool installed, and the next start heals either way. Turning `enabled` on or clearing `serverPath` runs it again.
- **Updates (companion hook)**: `AutoUpdater` takes `UpdateCompanion[]` (`isBusy`, `checkForUpdates({ periodic, manual })`, `installLatest`). It calls the companions after the analyzers' check on the same claimed check slot (startup, periodic tick and "Check for Updates", also when the analyzers are up to date), after the analyzers install in "ALCops: Install", and counts their `isBusy()`. The companions do not need the AL extension: without it only the analyzers' part is skipped (startup, periodic tick and both commands still reach the companions; the commands say the analyzers need the AL extension). A startup pending install or reinstall also runs the companions' check once. `McpServerManager.checkForUpdates` skips automatic checks in windows without an AL project; the command still runs. The MCP skip is stored separately in `alcops.mcp.skippedVersion`; the prompt comes from the shared `update-prompt.ts` with product `ALCops MCP server`.
- **Notifications**: a missing SDK (`Open download page` / `Retry`) and a failed install (`Retry` / `Show Log`) are shown once per session for background calls; commands and Retry show them again. `alcops.mcp.enabled = false` silences everything.
- **Known limitation**: on Windows a running `alcops-mcp.exe` locks the shim, so an update while the server runs fails; the error notification suggests stopping the server (`MCP: List Servers`) and retrying.

### Download Pipeline (`downloader.ts`)

`downloadALCopsAnalyzers` wraps the install in an `InstallationMutex` as a lower-level safeguard against concurrent downloads (`AutoUpdater` already refuses a second install while one is in flight). The flow:

1. Download `.nupkg` from the NuGet v3 flat container (`api.nuget.org/v3-flatcontainer/...`) to a temp directory. Available versions are queried from the NuGet v3 registration API (`registration5-gz-semver2` hive).
2. Extract with `fflate` (pure JS, zero transitive deps)
3. Read `Microsoft.Dynamics.Nav.CodeAnalysis.dll` to determine the target .NET framework (e.g., net8.0, netstandard2.1) using `Buffer.indexOf()` to scan for the `TargetFrameworkAttribute` metadata string in the binary (no PE parsing, no .NET runtime required)
4. Match the correct `lib/` subfolder from the NuGet package, with fallback logic: net* targets fall back through lower minor versions then netstandard2.1; netstandard targets accept a higher minor version of the same major (e.g., netstandard2.1 satisfies netstandard2.0)
5. Stage the files with rename-aside (`file-staging.ts`, see [Locked File Handling](#locked-file-handling)): every existing target file, and every regular file of the previous manifest that the new package no longer ships, is renamed into `<analyzersDir>/.alcops-old/<timestamp>/`, then the new file is copied in. Any failure rolls back to the exact previous state (new files deleted, moved files renamed back) and throws; on `EPERM`/`EBUSY`/`EACCES` the message adds a hint to reload the window (`formatStagingError`).
6. As the `commit` step of staging, write `.alcops-manifest.json` (temp file + rename) with version, AL extension version, framework, and file list (regular files only, no pending fields). If that write fails, the files are rolled back too, so the files and the manifest never disagree.
7. `cleanupAsideFolders()` only sweeps aside folders older than the age threshold that are no longer locked, and legacy `.backup-*` folders; the folder this install just created normally stays until a later start. Return `{ kind: 'installed', version, reloadRequired: alExtension.isActive }`

### Update Settings (`settings.ts`)

The update settings are `alcops.updates.mode` (`auto` / `notify` / `manual`), `alcops.updates.channel` (`stable` / `beta` / `alpha`) and `alcops.updates.checkInterval` (hours, 1-720), all `"scope": "application"` because one install serves every window. Read them only through `getUpdateSettings()`; never call `getConfiguration('alcops').get(...)` for update settings elsewhere.

- Only the Global (user) scope is read: the new key if it is set and valid, else the mapped legacy Global value, else the default. Invalid enum values are ignored and the interval is clamped.
- The deprecated keys `alcops.automaticUpdates`, `alcops.updateNotification`, `alcops.versionChannel` and `alcops.checkUpdateInterval` keep their schema plus a `markdownDeprecationMessage` until a later release removes them.
- `migrateLegacySettings()` runs on every activation and only touches the Global scope: it writes a new key only when it is not set yet and removes a legacy key set in Global only when it was migrated in this run, maps to the same value as the new key, or maps to nothing (`automaticUpdates: true`, unknown values), and only when all writes succeeded. A legacy key that conflicts with an already-set new key (for example a per-profile legacy value next to the application-scoped new key) is kept and logged as ignored, so its deprecation warning stays visible. It logs one line per key in the output channel (no toast), and never throws. Workspace and WorkspaceFolder values are never migrated or removed, so checked-in `.vscode/settings.json` files stay untouched. `automaticUpdates: false` maps to `manual` and wins over `updateNotification`.
- The MCP server settings `alcops.mcp.*` (`enabled`, `serverPath`, `devToolsPath`, `proxyAlmcp`, `additionalArgs`) are read only through `getMcpSettings()` (pure `resolveMcpSettings()`: type checks, trimmed paths, empty means not set). `enabled` is application-scoped; `serverPath`, `devToolsPath` and `additionalArgs` are `machine`-scoped and read from the Global scope only (`inspect().globalValue`), so a cloned repository's `.vscode/settings.json` cannot choose the executable, the DLLs or the arguments.
- The mapping, migration plan, resolution and timer delay are pure functions (`mapLegacyToNew`, `planMigration`, `resolveUpdateSettings`, `computeNextCheckDelay`) unit-tested in `tests/settings.test.ts`; the `vscode` wrappers stay thin.

### Manifest (`manifest-manager.ts`)

`.alcops-manifest.json` in the analyzers folder is the source of truth for installation state. It tracks: ALCops version, AL extension version at install time, target framework, and file list. The `pendingUpdate`/`pendingVersion` fields are deprecated: older versions wrote them to install on the next startup; they are only read (`getLegacyPendingUpdate`) and removed (`clearLegacyPendingUpdate`), never written.

### Locked File Handling

On Windows, the AL Language server loads the analyzer DLLs in place (no shadow copy) and keeps them memory-mapped: they cannot be overwritten (`EBUSY`) or deleted (`EPERM`), but they can be renamed within the same volume. So there is no lock detection and no prompt: `stageAndReplaceFiles` renames the old files into `.alcops-old/<timestamp>/` (a subfolder of the analyzers folder, so always the same volume) and copies the new ones in, the same on every platform. The running server keeps using the renamed files; after a window reload the new server loads the new ones, hence the non-modal "Reload Window" prompt (other windows with an AL project need a reload too). `cleanupAsideFolders()` runs after every install and at every startup: it removes `.alcops-old/*` on a best-effort basis, but only folders older than `ASIDE_MIN_AGE_MS` (15 min; the timestamp from the folder name, else the mtime), because another window may have just created one and still need it for its rollback. Folders that are still locked stay for a later start. Legacy `.backup-*` folders are removed regardless of age. The `fsOps` (and, for the cleanup, `now`) options only exist so tests can inject a failure or the time. If a rollback step fails and an old file is left only in the aside folder, the missing-files check of `needsReinstallation()` reinstalls that version at the next startup.

## Conventions

- **Import suffixes**: all local imports must end with `.js` (e.g., `import { foo } from './bar.js'`). Required by the esbuild + TypeScript ESM-style resolution setup.
- **Error formatting**: use `formatError()` from `utils.ts` for all user-facing error messages.
- **User notifications**: use `showTimedMessage()` from `utils.ts` for non-actionable status messages (auto-dismissing). Use `vscode.window.showInformationMessage`/`showErrorMessage` only when user action is needed.
- **Bundling**: esbuild bundles everything into a single `dist/extension.js`. The `vscode` module is external. Runtime dependencies (`fflate`, `semver`) are bundled in.
- **TypeScript strict mode** is enabled. Target is ES2022, module resolution is Node16.
- **ESLint rules**: type-aware `recommendedTypeChecked` on `src/` (`npm run lint` is `eslint src --max-warnings 0`, so warnings fail too). `no-floating-promises` also checks VS Code `Thenable`s: mark deliberate fire-and-forget calls with `void` (not `await`, which changes timing). No `any`: type `Extension.packageJSON` through `ExtensionPackageJson` and use `unknown` plus narrowing elsewhere. Use `String(error)` in template literals. Also: naming conventions for imports, curly braces required, strict equality (`===`), semicolons required.
- **Formatting**: `.editorconfig` sets 4-space indentation and LF line endings (2 spaces for JSON/YAML); `.gitattributes` enforces LF in the repo.
- **Versioning**: GitVersion with GitHubFlow calculates SemVer from git history. Never manually edit `version` in `package.json`. Branch from `main`, release via `release/*` branches and `v*` tags.
- **VS Code engine floor**: `engines.vscode` follows the minimum required by the AL Language extension (`ms-dynamics-smb.al`), or a newer API ALCops needs: currently `^1.101.0`, because the MCP server integration uses `vscode.lm.registerMcpServerDefinitionProvider` (finalized in VS Code 1.101). `@types/vscode` is pinned exactly to that version and excluded from Dependabot. Never bump `@types/vscode` on its own; raise both together, and only when the AL extension raises its floor or ALCops needs a newer API. `vsce package` fails if `@types/vscode` exceeds `engines.vscode`.
- **CI checks before PR**: run `npm run lint && npm run typecheck && npm run unit-test`.
- **Changelog**: every PR must update `CHANGELOG.md` under `## [Unreleased]` following [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) format. See [Changelog Rules](#changelog-rules) below for details.

## Testing

- **Unit tests**: run `npm run unit-test` (vitest). Test files live in `tests/**/*.test.ts`. Uses `globals: true` so `describe`/`it`/`expect` are available without imports.
- **Fixture DLLs**: minimal stub assemblies in `tests/fixtures/` for testing framework detection. One per target framework (e.g., `compiler-net80/`, `compiler-netstandard21/`).
- **Convention**: always include unit tests for new or refactored functionality. Pure Node.js modules (no VS Code API) should be tested with vitest. Integration tests requiring the VS Code host can use `@vscode/test-cli`.

## Changelog Rules

Every pull request that introduces user-facing changes, bug fixes, refactors, or dependency updates **must** include a corresponding entry in `CHANGELOG.md`.

1. Add entries under the `## [Unreleased]` section at the top.
2. Follow the [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) format with these subsection headers:
   - **Added** for new features
   - **Changed** for changes in existing functionality or refactors
   - **Fixed** for bug fixes
   - **Removed** for removed features
   - **Performance** for performance improvements
   - **Deprecated** for soon-to-be removed features
3. Write entries as concise, user-oriented bullet points. Reference issue/PR numbers where applicable (e.g., `([#18](https://github.com/ALCops/vscode-extension/issues/18))`).
4. Group dependency bumps (npm, GitHub Actions) into a single "Update npm dev dependencies" or "Update GitHub Actions dependencies" line under **Changed**, unless a specific bump is noteworthy.
5. Do not create a new version heading. Version headings are added during the release process.
6. If the `## [Unreleased]` section does not exist, create it immediately after the top-level heading and format description.

## NuGet User-Agent (do not change)

**Do not change `getUserAgent()` in `src/downloader.ts`.** It sends `NuGet VS VSIX/{version} (Node.js {v}; {os} {release})` on purpose, for both the NuGet registration queries and the package downloads.

NuGet.org only shows clients in its [per-package download statistics](https://www.nuget.org/stats/packages/ALCops.Analyzers?groupby=ClientName&groupby=ClientVersion) when the User-Agent matches a pattern in NuGetGallery's `knownclients.yaml`; any custom `Product/Version` string is classified as "Other" and hidden. Mimicking the known `NuGet VS VSIX` client makes the extension's downloads visible, and the ALCops version number tells them apart from the real client.

Before changing anything related to the User-Agent or NuGet requests in `src/downloader.ts`, read [docs/nuget-useragent.md](docs/nuget-useragent.md). It is the full research note: how NuGet.org parses User-Agents, what was tested, the alternative of a NuGetGallery PR, and the plan for the Azure DevOps extension.

## PR Checklist

- [ ] `npm run lint && npm run typecheck && npm run unit-test` pass.
- [ ] `CHANGELOG.md` has an entry under `## [Unreleased]` (see [Changelog Rules](#changelog-rules)).
- [ ] New or refactored functionality has unit tests.
- [ ] `AGENTS.md` is updated if architecture or conventions changed.
- [ ] All local imports end with `.js`.
- [ ] `version` in `package.json` was not edited by hand.
