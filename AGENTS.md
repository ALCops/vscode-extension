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

`extension.ts` is the entry point. On `onStartupFinished`, it creates four core objects, registers the commands, and only then starts three independent background steps, so commands are available immediately: `void migrateLegacySettings()` (never rejects; nothing waits for it because `getUpdateSettings()` falls back to the legacy values), `autoUpdater.startPeriodicChecks()`, and `void autoUpdater.performStartupChecks()`. The periodic checks do not wait for the startup checks, which can wait on an open prompt for a long time. While an install is in flight, `AutoUpdater.install()` refuses a second one (for example from a command during startup); the `InstallationMutex` in `downloader.ts` remains a lower-level safeguard against concurrent downloads.

1. **VersionManager** — reads `.alcops-manifest.json` from the AL extension's analyzers folder, tracks installed version, determines if reinstallation is needed (e.g., AL extension updated). Also stores the last update check time and the version the user skipped (`alcops.skippedVersion`) in `globalState`; the last check time is shared by all windows, and `performUpdateCheck()` writes it right after `shouldCheckForUpdates()` passes (before the NuGet query) to claim the slot, which reduces duplicate checks across windows. `shouldCheckForUpdates()` uses `getUpdateSettings().checkIntervalHours`.
2. **AutoUpdater** — orchestrates the startup sequence: cleanup of replaced files (`cleanupAsideFolders`) → legacy pending install → reinstallation check (`VersionManager.needsReinstallation()`: AL extension changed, no manifest, or files listed in the manifest missing on disk, e.g. after a failed rollback; it reinstalls the same version) → auto-update check. Queries NuGet for latest version and respects the update settings from `getUpdateSettings()` (channel stable/beta/alpha, mode auto/notify/manual; see [Update Settings](#update-settings-settingsts)). `startPeriodicChecks()` starts an `UpdateScheduler` (`update-scheduler.ts`): a self-rescheduling `setTimeout` that fires when the shared last check time is one `checkInterval` old, plus `DUE_MARGIN_MS` (1 s, so it never fires just before the check is due) and a random jitter of up to `MAX_JITTER_MS` (5 min). The delay is at least `RETRY_FLOOR_MS` (1 h) after start and after every tick, so a failing or skipped check cannot busy-loop, and is capped at the `setTimeout` maximum of 2^31-1 ms. No timer runs in `manual` mode, a change to the update settings reschedules it, and `dispose()` stops it. A tick runs only `performUpdateCheck({ periodic: true })` (never the cleanup, legacy pending install or reinstall) and is skipped while `isBusy()` (an update prompt is open or an install is in flight). Every install (commands, update prompt, auto-install, legacy pending, reinstall; periodic or not) goes through the single `install(version, { reason, interactive })` method and behaves the same: every install, interactive or not, runs inside a cancellable `withProgress` notification titled `ALCops v<version>` (`Downloading... N%` → `Extracting...` → `Installing...`, built by `createInstallProgressReporter`). `AutoUpdater` owns the notification, the `AbortController` and the user-facing strings; `downloadALCopsAnalyzers(version, { signal?, onProgress? })` returns `InstallOutcome = { kind: 'installed'; version; reloadRequired } | { kind: 'cancelled'; version }` (errors are thrown, caught and reported by `install()`, which never rejects). Cancelling the notification aborts the download; after the download a cancel request is ignored. A cancelled install is a result, not an error: no event, no skip clearing, no reload prompt, no message, only a log line. A successful install fires the `onDidInstallAnalyzers` event and clears the skip if that version was skipped. With `reloadRequired` (the AL extension was active) it shows a non-modal "Reload Window" prompt that runs `workbench.action.reloadWindow`, fired with `void` so `install()` returns and `isBusy()` clears while it is open; otherwise a 5 s status bar message (`showStatusMessage`). `install()` returns an `InstallResult`: the `InstallOutcome`, `{ kind: 'busy' }` when it refuses because another install is in flight (no download; status bar message only when interactive), or `null` on error. In the startup chain any result (installed, busy or cancelled) stops the chain; only a failed install (`null`) falls through to the next step. A cancelled reinstall is attempted again at the next startup (`needsReinstallation()` is still true); a cancelled update is offered again at the next due check; a cancelled legacy pending install is not retried (one attempt only). The legacy pending install (`pendingUpdate`/`pendingVersion` written by older versions) is attempted once: the fields are removed afterwards whatever the result, and only removed (no install) when that version is already installed or is not a valid package version (`getLegacyPendingUpdate` clears the fields itself and returns null). An update prompt answered after its version got installed in the meantime is ignored. The update prompt offers `Install Now` / `Skip This Version`; the automatic check never offers or auto-installs the skipped version, the manual "Check for Updates" command ignores the skip.
3. **StatusBarManager** — shows active analyzer count in the status bar, registers the `alcops.selectCodeAnalyzers` command (quick-pick UI). Subscribes to `onDidInstallAnalyzers` to refresh after installs.
4. **CodeActionProgressTracker** (`code-action-progress.ts`) — hooks the AL extension's undocumented `vscode-languageclient` instance (`executeCommand`/`provideCodeActions` middleware, `handleApplyWorkspaceEdit`) to show a progress toast and summary for "fix all in project/workspace" code actions; degrades silently when the internals differ. Pure, unit-tested helpers live in `fix-all-progress.ts`.

### Download Pipeline (`downloader.ts`, `nuget.ts`, `http.ts`)

Three modules: `http.ts` is the generic hardened transport, `nuget.ts` the NuGet client on top of it, and `downloader.ts` the install orchestration, extraction and staging.

- **`http.ts`** (no direct `vscode` import): every outbound request goes through `fetchJson(url, { headers, maxBytes? })` (returns `unknown`; gzip via `zlib.gunzipSync` with `maxOutputLength`) or `downloadToFile(url, filePath, { headers, signal?, onProgress?, maxBytes? })` (resolves `'completed' | 'cancelled'`; on abort or failure the partial file is removed before it settles). Both use `httpsGetWithRedirects`, which keeps the `https.get(url, { headers, signal }, cb)` call shape (the tests mock it), validates every hop with `validateRequestUrl` (`https:` only, host in `ALLOWED_HOSTS` = `api.nuget.org`, no port or credentials), follows 301/302/303/307/308 with relative locations up to `MAX_REDIRECTS` (5, then `Too many redirects (max 5)`), consumes redirect and non-2xx responses (`response.resume()`), and destroys the request after `IDLE_TIMEOUT_MS` (30 s) without data (an idle timeout, not a total deadline). Size caps: `MAX_JSON_BYTES` (10 MiB, received and decompressed) and `MAX_PACKAGE_BYTES` (100 MiB; a larger `content-length` is refused before the body, a larger body fails).
- **`nuget.ts`**: `getUserAgent()` and `nugetHeaders()` (see [NuGet User-Agent](#nuget-user-agent-do-not-change)), `queryNuGetRegistration` / `queryLatestVersion` (NuGet v3 registration API, `registration5-gz-semver2` hive, responses narrowed with type guards), `getPackageDownloadUrl` (flat container), `fetchPackageHash(version)` (registration leaf → `catalogEntry['@id']` → catalog leaf `packageHash` with `packageHashAlgorithm: "SHA512"`; required: no hash, another algorithm or not 64 bytes throws) and `verifyPackageHash(filePath, expected, version)` (streamed SHA-512, `crypto.timingSafeEqual`). `isValidPackageVersion(v)` is `semver.valid(v) === v`; `assertValidPackageVersion` is the one check for every version that goes into a URL or path (URL builder, `fetchPackageHash`, `downloadALCopsAnalyzers`, and `getLegacyPendingUpdate` through `isValidPackageVersion`). `nuget.ts` must not import `manifest-manager.ts` (the reverse import exists).
- **`downloader.ts`**: `downloadALCopsAnalyzers(version, { signal?, onProgress? })` wraps the install in an `InstallationMutex` as a lower-level safeguard against concurrent downloads (`AutoUpdater` already refuses a second install while one is in flight). It has no `vscode` dependency for progress: it reports `InstallProgress` steps (`downloading` with `bytesReceived`/`totalBytes`, `extracting`, `installing`) through `onProgress`, and only the download is cancellable through `signal`.

The flow of `downloadALCopsAnalyzersInternal`:

1. Fail fast before any network request: `assertValidPackageVersion(version)`, the AL extension and its analyzers folder, and the target .NET framework read from `Microsoft.Dynamics.Nav.CodeAnalysis.dll` (e.g., net8.0, netstandard2.1) using `Buffer.indexOf()` to scan for the `TargetFrameworkAttribute` metadata string in the binary (no PE parsing, no .NET runtime required).
2. `onProgress({ step: 'downloading' })`, `fetchPackageHash(version)`, then `downloadToFile` of the `.nupkg` into a `mkdtemp` folder, capped at the catalog `packageSize` when published (a larger body cannot match the hash; at most `MAX_PACKAGE_BYTES`), reporting the bytes received per chunk (`totalBytes` from `content-length`, undefined when missing). On abort it returns `{ kind: 'cancelled', version }` (also when the signal was aborted right after the download finished); a cancel after that point is ignored.
3. `verifyPackageHash`: a mismatch throws `Integrity check failed: ... Nothing was installed.` before anything is extracted.
4. `extractLibFolder(zipPath, extractDir, targetFramework)` with `fflate` (pure JS, zero transitive deps), two `unzipSync` passes with a `filter`. Pass 1 decompresses nothing and rejects the whole package (nothing written) on more than `MAX_ZIP_ENTRIES` (1000) entries, more than `MAX_ZIP_TOTAL_BYTES` (200 MiB) declared uncompressed size, or any entry name that fails `isSafeZipEntryPath` (empty, NUL or `:`, absolute, drive letter, leading `/` or `\`, a `.`/`..` segment split on both separators, or resolving outside the extract folder). The lib folder is chosen from the entry list with the pure `findMatchingLibFolder(folders, targetFramework)`: net* targets fall back through lower minor versions then netstandard2.1; netstandard targets accept a higher minor version of the same major (e.g., netstandard2.1 satisfies netstandard2.0). Pass 2 writes only `lib/<folder>/<file>` entries (exactly one segment after the folder).
5. Stage the files with rename-aside (`file-staging.ts`, see [Locked File Handling](#locked-file-handling)): every existing target file, and every regular file of the previous manifest that the new package no longer ships, is renamed into `<analyzersDir>/.alcops-old/<timestamp>/`, then the new file is copied in. Any failure rolls back to the exact previous state (new files deleted, moved files renamed back) and throws; on `EPERM`/`EBUSY`/`EACCES` the message adds a hint to reload the window (`formatStagingError`).
6. As the `commit` step of staging, write `.alcops-manifest.json` (temp file + rename) with version, AL extension version, framework, and file list (regular files only, no pending fields). If that write fails, the files are rolled back too, so the files and the manifest never disagree.
7. `cleanupAsideFolders()` only sweeps aside folders older than the age threshold that are no longer locked, and legacy `.backup-*` folders; the folder this install just created normally stays until a later start. Return `{ kind: 'installed', version, reloadRequired: alExtension.isActive }`. The temp folder is always removed.

### Update Settings (`settings.ts`)

The update settings are `alcops.updates.mode` (`auto` / `notify` / `manual`), `alcops.updates.channel` (`stable` / `beta` / `alpha`) and `alcops.updates.checkInterval` (hours, 1-720), all `"scope": "application"` because one install serves every window. Read them only through `getUpdateSettings()`; never call `getConfiguration('alcops').get(...)` for update settings elsewhere.

- Only the Global (user) scope is read: the new key if it is set and valid, else the mapped legacy Global value, else the default. Invalid enum values are ignored and the interval is clamped.
- The deprecated keys `alcops.automaticUpdates`, `alcops.updateNotification`, `alcops.versionChannel` and `alcops.checkUpdateInterval` keep their schema plus a `markdownDeprecationMessage` until a later release removes them.
- `migrateLegacySettings()` runs on every activation and only touches the Global scope: it writes a new key only when it is not set yet and removes a legacy key set in Global only when it was migrated in this run, maps to the same value as the new key, or maps to nothing (`automaticUpdates: true`, unknown values), and only when all writes succeeded. A legacy key that conflicts with an already-set new key (for example a per-profile legacy value next to the application-scoped new key) is kept and logged as ignored, so its deprecation warning stays visible. It logs one line per key in the output channel (no toast), and never throws. Workspace and WorkspaceFolder values are never migrated or removed, so checked-in `.vscode/settings.json` files stay untouched. `automaticUpdates: false` maps to `manual` and wins over `updateNotification`.
- The mapping, migration plan, resolution and timer delay are pure functions (`mapLegacyToNew`, `planMigration`, `resolveUpdateSettings`, `computeNextCheckDelay`) unit-tested in `tests/settings.test.ts`; the `vscode` wrappers stay thin.

### Manifest (`manifest-manager.ts`)

`.alcops-manifest.json` in the analyzers folder is the source of truth for installation state. It tracks: ALCops version, AL extension version at install time, target framework, and file list. `readManifest` validates it with the pure `parseManifest(value)`: `alExtensionVersion`, `downloadedAt` and `targetFramework` must be strings, `alcopsVersion` a valid package version (`isValidPackageVersion`) or the legacy placeholder `'unknown'` (otherwise the reinstall would suggest a version that cannot be installed, at every startup), `files` a string array of plain file names (`isPlainFileName`, shared with `file-staging.ts`: no `/`, `\`, `:`, NUL, `.` or `..`), `pendingUpdate`/`pendingVersion` a boolean/string when present. An invalid manifest is treated as missing: `null` plus one `log.warn` (`Ignoring invalid manifest: <reason>`), which makes `needsReinstallation()` reinstall. The `pendingUpdate`/`pendingVersion` fields are deprecated: older versions wrote them to install on the next startup; they are only read (`getLegacyPendingUpdate`) and removed (`clearLegacyPendingUpdate`), never written.

### Locked File Handling

On Windows, the AL Language server loads the analyzer DLLs in place (no shadow copy) and keeps them memory-mapped: they cannot be overwritten (`EBUSY`) or deleted (`EPERM`), but they can be renamed within the same volume. So there is no lock detection and no prompt: `stageAndReplaceFiles` renames the old files into `.alcops-old/<timestamp>/` (a subfolder of the analyzers folder, so always the same volume) and copies the new ones in, the same on every platform. The running server keeps using the renamed files; after a window reload the new server loads the new ones, hence the non-modal "Reload Window" prompt (other windows with an AL project need a reload too). `cleanupAsideFolders()` runs after every install and at every startup: it removes `.alcops-old/*` on a best-effort basis, but only folders older than `ASIDE_MIN_AGE_MS` (15 min; the timestamp from the folder name, else the mtime), because another window may have just created one and still need it for its rollback. Folders that are still locked stay for a later start. Legacy `.backup-*` folders are removed regardless of age. The `fsOps` (and, for the cleanup, `now`) options only exist so tests can inject a failure or the time. If a rollback step fails and an old file is left only in the aside folder, the missing-files check of `needsReinstallation()` reinstalls that version at the next startup.

## Conventions

- **Import suffixes**: all local imports must end with `.js` (e.g., `import { foo } from './bar.js'`). Required by the esbuild + TypeScript ESM-style resolution setup.
- **Error formatting**: use `formatError()` from `utils.ts` for all user-facing error messages.
- **Outbound requests**: every HTTP request goes through `http.ts` (`fetchJson` / `downloadToFile`), never `https.get` directly, so the host allowlist (`ALLOWED_HOSTS`), redirect limit, idle timeout and size caps always apply. A new host needs an explicit entry in `ALLOWED_HOSTS`. NuGet requests pass `nugetHeaders()`.
- **User notifications**: use `showStatusMessage()` from `utils.ts` for non-actionable status messages (shown in the status bar for 5 s and also logged). Use `vscode.window.withProgress` for long-running work, and `vscode.window.showInformationMessage`/`showErrorMessage` only when user action is needed.
- **Bundling**: esbuild bundles everything into a single `dist/extension.js`. The `vscode` module is external. Runtime dependencies (`fflate`, `semver`) are bundled in.
- **TypeScript strict mode** is enabled. Target is ES2022, module resolution is Node16.
- **ESLint rules**: type-aware `recommendedTypeChecked` on `src/` (`npm run lint` is `eslint src --max-warnings 0`, so warnings fail too). `no-floating-promises` also checks VS Code `Thenable`s: mark deliberate fire-and-forget calls with `void` (not `await`, which changes timing). No `any`: type `Extension.packageJSON` through `ExtensionPackageJson` and use `unknown` plus narrowing elsewhere. Use `String(error)` in template literals. Also: naming conventions for imports, curly braces required, strict equality (`===`), semicolons required.
- **Formatting**: `.editorconfig` sets 4-space indentation and LF line endings (2 spaces for JSON/YAML); `.gitattributes` enforces LF in the repo.
- **Versioning**: GitVersion with GitHubFlow calculates SemVer from git history. Never manually edit `version` in `package.json`. Branch from `main`, release via `release/*` branches and `v*` tags.
- **VS Code engine floor**: `engines.vscode` follows the minimum required by the AL Language extension (`ms-dynamics-smb.al`), currently `^1.100.0`. `@types/vscode` is pinned exactly to that version and excluded from Dependabot. Never bump `@types/vscode` on its own; raise both together, and only when the AL extension raises its floor or ALCops needs a newer API. `vsce package` fails if `@types/vscode` exceeds `engines.vscode`.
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
   - **Security** for security hardening and vulnerability fixes
3. Write entries as concise, user-oriented bullet points. Reference issue/PR numbers where applicable (e.g., `([#18](https://github.com/ALCops/vscode-extension/issues/18))`).
4. Group dependency bumps (npm, GitHub Actions) into a single "Update npm dev dependencies" or "Update GitHub Actions dependencies" line under **Changed**, unless a specific bump is noteworthy.
5. Do not create a new version heading. Version headings are added during the release process.
6. If the `## [Unreleased]` section does not exist, create it immediately after the top-level heading and format description.

## NuGet User-Agent (do not change)

**Do not change `getUserAgent()` in `src/nuget.ts`.** It sends `NuGet VS VSIX/{version} (Node.js {v}; {os} {release})` on purpose, for every NuGet request: the registration queries, the catalog leaf (package hash) and the package downloads. Every NuGet request in `nuget.ts` and `downloader.ts` passes `nugetHeaders()` to the transport in `src/http.ts`, which sends the headers on every redirect hop.

NuGet.org only shows clients in its [per-package download statistics](https://www.nuget.org/stats/packages/ALCops.Analyzers?groupby=ClientName&groupby=ClientVersion) when the User-Agent matches a pattern in NuGetGallery's `knownclients.yaml`; any custom `Product/Version` string is classified as "Other" and hidden. Mimicking the known `NuGet VS VSIX` client makes the extension's downloads visible, and the ALCops version number tells them apart from the real client.

Before changing anything related to the User-Agent or NuGet requests in `src/nuget.ts` or `src/http.ts`, read [docs/nuget-useragent.md](docs/nuget-useragent.md). It is the full research note: how NuGet.org parses User-Agents, what was tested, the alternative of a NuGetGallery PR, and the plan for the Azure DevOps extension.

## PR Checklist

- [ ] `npm run lint && npm run typecheck && npm run unit-test` pass.
- [ ] `CHANGELOG.md` has an entry under `## [Unreleased]` (see [Changelog Rules](#changelog-rules)).
- [ ] New or refactored functionality has unit tests.
- [ ] `AGENTS.md` is updated if architecture or conventions changed.
- [ ] All local imports end with `.js`.
- [ ] `version` in `package.json` was not edited by hand.
