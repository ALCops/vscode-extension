# Change Log

All notable changes to the ALCops extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Periodic update check during long sessions: ALCops now checks for updates every `alcops.updates.checkInterval` hours while VS Code stays open, not only at startup. Windows share the check time and each check claims it before querying NuGet, with a small random delay, which reduces duplicate checks across windows. No check runs while an update prompt is still open ([#99](https://github.com/ALCops/vscode-extension/issues/99))
- Every install shows a progress notification with the download percentage and the extraction and installation steps. The download can be cancelled from the notification, which leaves the installed analyzers unchanged; once the download is complete the install finishes ([#98](https://github.com/ALCops/vscode-extension/issues/98))
- Debug-level network traces in the ALCops output channel (each request with its connection steps, response status and errors). Set the log level of the ALCops output channel to Debug to see them ([#119](https://github.com/ALCops/vscode-extension/issues/119))

### Changed
- Rewrite the README as the Marketplace overview: why ALCops, the six analyzers with an example rule each, getting started, migrating from BusinessCentral.LinterCop, how the extension works, settings and commands; bring CONTRIBUTING.md in line with the current modules ([#104](https://github.com/ALCops/vscode-extension/issues/104))
- The Marketplace listing has a refreshed description and the tags that AL and Business Central extensions commonly use, to make ALCops easier to find ([#104](https://github.com/ALCops/vscode-extension/issues/104))
- Status messages that need no action (installed successfully, up to date, version will be skipped, analyzer selection, version information copied, fix-all summaries) are shown in the status bar for a few seconds and written to the ALCops output channel, instead of notifications that close on their own ([#98](https://github.com/ALCops/vscode-extension/issues/98))
- The update settings are consolidated under `alcops.updates.*`: `alcops.updates.mode` (`auto` / `notify` / `manual`), `alcops.updates.channel` and `alcops.updates.checkInterval`. They are machine-wide (application scope). Values of the old settings in the user settings are migrated automatically on startup; workspace settings files are not changed. An old setting whose value differs from an `alcops.updates.*` setting that is already set is kept (and ignored) instead of being removed ([#99](https://github.com/ALCops/vscode-extension/issues/99))
- `alcops.automaticUpdates`, `alcops.updateNotification`, `alcops.versionChannel` and `alcops.checkUpdateInterval` are deprecated and will be removed in a later release ([#99](https://github.com/ALCops/vscode-extension/issues/99))
- Type-aware ESLint rules (no floating promises, no `any`), `.editorconfig` and `.gitattributes` for consistent formatting ([#95](https://github.com/ALCops/vscode-extension/issues/95))
- The update notification now offers "Install Now" and "Skip This Version", replacing "Remind Later" and "Never". A skipped version is no longer offered or auto-installed by the automatic check, but "Check for Updates" still offers it, newer releases are offered again, and installing the skipped version clears the skip ([#96](https://github.com/ALCops/vscode-extension/issues/96))
- All installs (command, update check, pending and reinstall at startup) now go through a single install pipeline with a typed outcome ([#96](https://github.com/ALCops/vscode-extension/issues/96))
- Analyzer DLLs that the AL Language server has locked are now replaced in place: the old files are renamed aside into `.alcops-old` (removed again on a later start) and the new ones copied in, followed by a non-modal "Reload Window" prompt. An install deferred to the next startup by an earlier version is completed once at startup ([#97](https://github.com/ALCops/vscode-extension/issues/97))
- The analyzer picker and status bar were restructured: the `Select Code Analyzers` command is registered with the other commands, and the selection logic has unit tests ([#102](https://github.com/ALCops/vscode-extension/issues/102))
- CI also runs the unit tests on Windows, including a test that replaces an analyzer DLL while another process has it loaded, which proves the rename-aside install and its rollback on the platform where files are locked ([#103](https://github.com/ALCops/vscode-extension/issues/103))

### Fixed
- ALCops commands are available immediately after activation instead of failing with "command not found" while the startup checks run ([#96](https://github.com/ALCops/vscode-extension/issues/96))
- An install started while another one is running is refused instead of deploying the same files twice ([#96](https://github.com/ALCops/vscode-extension/issues/96))
- "Check for Updates" now records the check time even when ALCops is already up to date ([#96](https://github.com/ALCops/vscode-extension/issues/96))
- A failed install now rolls back completely, including removing files that were newly added, and analyzer files missing from the analyzers folder are reinstalled at the next startup ([#97](https://github.com/ALCops/vscode-extension/issues/97))
- Several VS Code windows no longer install at the same time: an install lock in the AL extension's analyzers folder lets one window install while the others skip it (an install command shows "an installation is already running in another window"). A lock left behind by a crashed window is taken over after its process is gone or after 10 minutes ([#101](https://github.com/ALCops/vscode-extension/issues/101))
- When ALCops is installed in one window, the other open windows now notice it: their status bar shows the new version, and windows with an active AL Language extension offer to reload ([#101](https://github.com/ALCops/vscode-extension/issues/101))
- `ALCops: Install` and `ALCops: Check for Updates` no longer hang silently when NuGet cannot be reached: a request that gets no response fails after 30 seconds instead of waiting forever, both commands show a progress notification while they look up the latest version, and a failed lookup shows an error with the reason and a "Show Log" button ([#119](https://github.com/ALCops/vscode-extension/issues/119))
- When `al.codeAnalyzers` is not set anywhere, the analyzer picker now writes the selection to the workspace settings (the folder of the active file in a multi-root workspace) instead of the user settings; without a workspace, or when the setting exists only in the user settings, it still writes to the user settings. An empty `al.codeAnalyzers` string in the workspace or folder settings now counts as set, so the picker writes to that scope ([#102](https://github.com/ALCops/vscode-extension/issues/102))

### Removed
- The modal locked-files dialog with "Close Window & Relaunch" and "Install on Next Start" ([#97](https://github.com/ALCops/vscode-extension/issues/97))

### Security
- Every downloaded ALCops package is checked against the SHA-512 hash that NuGet publishes for it. A package without a published hash or with a different hash is not installed, and the analyzers folder stays unchanged ([#100](https://github.com/ALCops/vscode-extension/issues/100))
- Requests to NuGet only go to `https://api.nuget.org`, also after a redirect, follow at most 5 redirects, fail after 30 seconds without data, and refuse responses and packages above a size limit ([#100](https://github.com/ALCops/vscode-extension/issues/100))
- Only the analyzer files of the matching `lib/` folder are extracted from the package. A package with an entry that points outside the extraction folder (an absolute path or `..`), too many entries or a too large uncompressed size is refused as a whole ([#100](https://github.com/ALCops/vscode-extension/issues/100))
- The `.alcops-manifest.json` in the analyzers folder is validated when it is read; an invalid manifest, for example with a file entry that contains a path, is ignored and leads to a reinstall ([#100](https://github.com/ALCops/vscode-extension/issues/100))
- A version number is checked before it is used in a download URL or path, including a pending install left behind by an earlier version ([#100](https://github.com/ALCops/vscode-extension/issues/100))

## [1.5.0] - 2026-12-06

### Added
- Progress notification for long-running "fix all … in project/workspace" code actions: shows that the AL Language server is computing the changes, then how many edits are applied to how many files, and finishes with a summary and a Save All shortcut. Can be turned off with `alcops.showCodeActionProgress` ([#89](https://github.com/ALCops/vscode-extension/issues/89), [#90](https://github.com/ALCops/vscode-extension/issues/90))

### Changed
- Lower the minimum VS Code version to 1.100.0 (matching the AL Language extension) and exclude `@types/vscode` from Dependabot so the floor is no longer raised by routine dependency bumps ([#79](https://github.com/ALCops/vscode-extension/pull/79))
- Status bar item now shows a search icon instead of the "ALCops:" label, and has an accessible name for screen readers ([#84](https://github.com/ALCops/vscode-extension/pull/84))

## [1.4.1] - 2026-09-03

### Added
- "ALCops: Copy Version Information" command — copies extension, analyzers, AL Language, VS Code, and OS version details to the clipboard for issue reports
- "ALCops" output channel with extension/analyzers version banner on activation and logging of install/update activity
- Status bar tooltip now shows the extension, analyzers (with channel), and AL Language versions

## [1.4.0] - 2026-08-20

### Fixed
- Fix "DLL file not found" installation failure on AL Language extension 18+ (BC 29), which moved all DLLs from `bin/Analyzers/` directly into `bin/`. The analyzers folder is now detected by probing for `Microsoft.Dynamics.Nav.CodeAnalysis.dll` (flat `bin/` layout first, legacy `bin/Analyzers/` as fallback) ([ALCops/Analyzers#442](https://github.com/ALCops/Analyzers/discussions/442))

## [1.3.4] - 2026-05-09

### Added
- Add extension icon ([#37](https://github.com/ALCops/vscode-extension/pull/37))

### Changed
- Update dependencies ([#36](https://github.com/ALCops/vscode-extension/pull/36))

## [1.3.3] - 2026-04-26

### Changed
- Change NuGet download User-Agent from `ALCops-VSCode/{version}` to `NuGet VS VSIX/{version}` format with OS info, matching a recognized NuGet.org known client pattern for download statistics visibility

## [1.3.2] - 2026-04-23

### Changed
- Switch NuGet version queries from V3 Flat Container to V3 Registration API (`registration5-gz-semver2`), which provides listing status per version and excludes unlisted packages from update suggestions
- Switch package downloads from V2 API (`www.nuget.org/api/v2/package/`) to V3 Flat Container (`api.nuget.org/v3-flatcontainer/`), fixing User-Agent not appearing in NuGet.org download statistics
- Handle paginated NuGet Registration API responses for packages with 128+ versions (external pages fetched in parallel)

## [1.3.1] - 2026-04-22

### Added
- IntelliSense support for `alcops.json` settings files (autocompletion, validation, documentation) via JSON Schema hosted in the Analyzers repository

## [1.3.0] - 2026-04-17

### Added
- Send `User-Agent` header (`ALCops-VSCode/{version}`) on all NuGet HTTP requests for download statistics tracking on NuGet.org
- Add CI workflow (`.github/workflows/ci.yml`) to run lint, typecheck, and unit tests on pull requests

### Fixed
- Add netstandard fallback in `findMatchingLibFolder` to support AL extension assemblies targeting netstandard2.0 (e.g., netstandard2.1 matches netstandard2.0)
- Update token name for VS Code Marketplace publishing in CI workflow
- Scope `tsconfig.json` to `src/` via `include` and add explicit `types: ["node"]` to fix TS6059 errors from test files outside `rootDir`
- Update `engines.vscode` from `^1.110.0` to `^1.116.0` to match `@types/vscode`, fixing `vsce package` build failure

### Changed
- Replace `pe-struct` PE parsing with lightweight binary `TargetFrameworkAttribute` string search for .NET framework detection, removing the `pe-struct` dependency
- Migrate to unified `typescript-eslint` package, replacing legacy `@typescript-eslint/eslint-plugin` and `@typescript-eslint/parser`
- Update npm dev dependencies (TypeScript 5.9.3 → 6.0.2 and others)
- Update GitHub Actions dependencies
- Restructure CI into DRY pattern: extract shared `build-test.yml` reusable workflow, rename `ci.yml` to `pull-request.yml`, and have `build-and-release.yml` reuse `build-test.yml` (matching `ALCops/Analyzers` repo pattern)
- Add `vsce package` validation step to CI to catch `@types/vscode` vs `engines.vscode` mismatches on pull requests before merge
- Use `npx vsce` instead of global `npm install -g @vscode/vsce` in build-and-release workflow

## [1.2.5] - 2026-03-29

### Added
- Detect and display third-party code analyzers (e.g., `BusinessCentral.LinterCop.dll`) in the quick-pick menu ([#18](https://github.com/ALCops/vscode-extension/issues/18))
- Group analyzers by source with separator labels: Microsoft Code Analyzers, ALCops Code Analyzers, and Third-Party Analyzers

### Changed
- Added `source` property to `CodeAnalyzerInfo` to distinguish default, ALCops, and third-party analyzers

## [1.2.4] - 2026-03-06

### Fixed
- Removed `extensionDependencies` on AL Language extension to prevent forced activation in non-AL workspaces ([#15](https://github.com/ALCops/vscode-extension/pull/15))

### Changed
- Updated npm dev dependencies
- Updated GitHub Actions dependencies

## [1.2.3] - 2026-02-28

### Added
- Added contributing guidelines (`CONTRIBUTING.md`)

### Changed
- Replaced intrusive notification popups with non-intrusive timed messages using `showTimedMessage`
- Bumped `@types/vscode` from 1.104.0 to 1.109.0 and updated VS Code engine to `^1.109.0`

## [1.2.2] - 2026-02-21

### Fixed
- Resolved two ESLint warnings
- Downgraded `@types/vscode` to `1.104.0` for engine compatibility

### Changed
- Replaced `unzipper` with `fflate` for zip extraction
- Updated GitHub Actions dependencies (including `actions/checkout` v6)
- Updated npm dependencies, including `@vscode/vsce`, `@types/node`, and `eslint`

## [1.2.1] - 2026-02-21

### Performance
- Bundled extension with esbuild, reducing the VSIX to a single `dist/extension.js` (minified)
- Added `.vscodeignore` rules to exclude `node_modules`, `out`, dev tooling, and source maps from the published package


## [1.2.0] - 2026-02-21

### Changed
- Refactored code analyzers manager and downloader for improved functionality
- Removed `isCommon` property from `CodeAnalyzerInfo` interface
- Added `refresh` method to `CodeAnalyzersManager` to reload analyzers from the manifest
- Streamlined version querying logic in `queryLatestVersion` function
- Simplified file locking checks and user prompts in `handleLockedFiles`
- Enhanced error handling with a new `formatError` utility function
- Added `launchNewVSCodeWindow` function to handle opening new VS Code instances across different environments
- Cleaned up unused functions and improved overall code readability
- Added Dependabot configuration and committed lockfile
- Fixed CI build workflow and updated release artifact type from .nupkg to .vsix

## [1.1.1] - 2026-01-25

### Fixed
- Added installation mutex to prevent race conditions during concurrent installation attempts
- Fixed status bar count to include non-standard code analyzers (e.g., third-party analyzers with `${analyzerFolder}` prefix)
- Fixed GitHub repository link in README.md

### Changed
- Refactored auto-updater to streamline installation recovery and update checks
- Enhanced version manager with reinstallation logic

## [1.1.0] - 2025-10-17

### Added
- Add Code Analyzers Manager and Status Bar integration

## [1.0.1] - 2025-10-17

### Added
- Initial release of ALCops extension