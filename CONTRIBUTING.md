# Contributing to ALCops for VS Code

Contributions are welcome, whether it's a bug fix, new feature, documentation improvement, or just a typo correction. This guide covers everything you need to get started.

## Table of Contents

- [Getting Started](#getting-started)
- [Development Setup](#development-setup)
- [Project Structure](#project-structure)
- [Architecture Overview](#architecture-overview)
- [Build and Run](#build-and-run)
- [Code Style](#code-style)
- [Branching and Versioning](#branching-and-versioning)
- [Submitting a Pull Request](#submitting-a-pull-request)
- [Reporting Issues](#reporting-issues)

## Getting Started

1. Fork the repository on GitHub
2. Clone your fork locally
3. Create a feature branch from `main`
4. Make your changes, commit, and push
5. Open a pull request against `main`

## Development Setup

**Prerequisites:**

- [Node.js](https://nodejs.org/) v22 or later
- [VS Code](https://code.visualstudio.com/) with the [AL Language extension](https://marketplace.visualstudio.com/items?itemName=ms-dynamics-smb.al) installed

**Install dependencies:**

```bash
git clone https://github.com/ALCops/vscode-extension.git
cd vscode-extension
npm ci
```

## Project Structure

```
├── src/
│   ├── extension.ts              # Entry point: activation, command registration, background startup steps
│   ├── auto-updater.ts           # Update lifecycle: startup checks, update prompt, install with progress
│   ├── version-manager.ts        # Tracks installed version, check time, skipped version, reinstall logic
│   ├── settings.ts               # Update settings (alcops.updates.*) and migration of the legacy settings
│   ├── update-scheduler.ts       # Timer for the periodic update check
│   ├── downloader.ts             # Install pipeline: download, hash check, safe extraction, staging
│   ├── nuget.ts                  # NuGet client: registration, catalog hash, package URL, version validation, User-Agent
│   ├── http.ts                   # Hardened https transport (host allowlist, redirects, timeouts, size caps)
│   ├── install-lock.ts           # Cross-window install lock in the analyzers folder
│   ├── manifest-manager.ts       # Reads/writes .alcops-manifest.json in the analyzers folder
│   ├── manifest-watcher.ts       # Watches the manifest for installs from other windows
│   ├── code-analyzers-manager.ts # Analyzer list and selection logic for the picker (no vscode import)
│   ├── status-bar-manager.ts     # Status bar item with the active analyzer count and the analyzer picker
│   ├── dotnet-parser.ts          # Scans the compiler DLL for TargetFrameworkAttribute to detect TFM
│   ├── file-staging.ts           # Rename-aside file replacement with full rollback, cleanup of .alcops-old
│   ├── al-extension-handler.ts   # Locates the AL extension and its analyzers folder
│   ├── analyzers-layout.ts       # Resolves the analyzers folder (flat bin/ on AL 18+, bin/Analyzers before)
│   ├── code-action-progress.ts   # Hooks the AL language client to show fix-all progress
│   ├── fix-all-progress.ts       # Pure helpers for fix-all progress (scope, edit counts, messages)
│   ├── logger.ts                 # "ALCops" log output channel and logging facade
│   ├── version-info.ts           # Gathers version info for the status bar tooltip, clipboard and log banners
│   └── utils.ts                  # Shared helpers (formatError, showStatusMessage)
├── tests/                        # Unit tests (vitest, tests/**/*.test.ts)
│   ├── fixtures/                 # Stub compiler DLLs per target framework
│   └── helpers/                  # Shared test helpers (staging file system ops, DLL locker)
├── docs/                         # Internal notes (not packaged), e.g. nuget-useragent.md
├── dist/                         # esbuild output (gitignored)
├── esbuild.mjs                   # Bundle configuration
├── eslint.config.mjs             # ESLint flat config
├── tsconfig.json                 # TypeScript configuration
├── vitest.config.ts              # Vitest configuration
├── GitVersion.yml                # GitVersion configuration for SemVer
└── package.json                  # Extension manifest, commands, settings, dependencies
```

### Module Dependency Graph

Edges to `logger.ts` and most edges to `utils.ts` are left out to keep the graph readable; almost every module imports them.

```mermaid
graph LR
    EXT[extension.ts] --> AU[auto-updater.ts]
    EXT --> VM[version-manager.ts]
    EXT --> SBM[status-bar-manager.ts]
    EXT --> CAP[code-action-progress.ts]
    EXT --> VI[version-info.ts]
    EXT --> ST[settings.ts]

    AU --> DL[downloader.ts]
    AU --> NG[nuget.ts]
    AU --> VM
    AU --> MM[manifest-manager.ts]
    AU --> AEH[al-extension-handler.ts]
    AU --> FS[file-staging.ts]
    AU --> IL[install-lock.ts]
    AU --> ST
    AU --> US[update-scheduler.ts]
    AU --> MW[manifest-watcher.ts]

    SBM --> CAM[code-analyzers-manager.ts]
    SBM --> AEH
    SBM --> VI
    CAM --> MM

    VI --> MM
    VI --> AEH
    VI --> ST

    DL --> NG
    DL --> HT[http.ts]
    DL --> MM
    DL --> FS
    DL --> AEH
    DL --> AL[analyzers-layout.ts]
    DL --> DP[dotnet-parser.ts]
    DL --> IL

    AEH --> AL
    NG --> HT
    HT --> U[utils.ts]
    MM --> NG
    MW --> MM

    VM --> MM
    VM --> AEH
    VM --> ST
    US --> ST
    FS --> MM

    CAP --> FAP[fix-all-progress.ts]
    CAP --> AEH
    CAP --> U
```

## Architecture Overview

### Activation Flow

The extension activates on `onStartupFinished`. It creates four core objects and registers the commands first, so they are available immediately, then starts four independent background steps. The startup checks stop early when the AL extension is not installed.

```mermaid
flowchart TD
    A[VS Code starts] --> B[onStartupFinished]
    B --> C[extension.activate]
    C --> D[Create VersionManager]
    C --> E[Create AutoUpdater]
    C --> F[Create StatusBarManager]
    C --> CP[Create CodeActionProgressTracker]
    C --> R[Register commands]
    R --> BG[Start four background steps]
    BG --> MS[migrateLegacySettings]
    BG --> PC[startPeriodicChecks: UpdateScheduler]
    BG --> W[startManifestWatcher: installs from other windows]
    BG --> G[performStartupChecks]
    G --> CL[Clean up old .alcops-old folders]
    CL --> SL[cleanupStaleLockFiles]
    SL --> H{Legacy pending update?}
    H -- Yes --> I[Install legacy pending version once]
    H -- No --> J{Needs reinstallation?}
    J -- Yes, AL ext changed, no manifest or files missing --> K[Reinstall]
    J -- No --> L{updates.mode is manual?}
    L -- No --> M[Check for updates]
    L -- Yes --> N[Done]
```

### Download and Installation

The `downloader.ts` module handles downloading `.nupkg` packages from NuGet, verifying and extracting them, and deploying analyzer DLLs into the AL extension's analyzers folder: the flat `bin/` folder on AL 18 and later, `bin/Analyzers` on older versions (see `analyzers-layout.ts`). The NuGet specifics (registration, catalog hash, URLs, User-Agent) live in `nuget.ts`; every request goes through the hardened transport in `http.ts` (https only, `api.nuget.org` only, at most 5 redirects, 30 s timeout for the response headers, 30 s idle timeout, size caps).

```mermaid
sequenceDiagram
    participant AU as AutoUpdater
    participant DL as downloader
    participant NG as nuget / http
    participant NU as NuGet API
    participant FS as File System
    participant MF as ManifestManager
    participant ST as FileStaging

    Note over AU: withProgress notification "ALCops v{version}" (cancellable)
    AU->>DL: downloadALCopsAnalyzers(version, { signal, onProgress })
    DL->>DL: assertValidPackageVersion, AL extension and analyzers folder
    DL->>FS: Take the install lock (.alcops-install.lock, exclusive create)
    alt Another window holds the lock
        DL-->>AU: locked (nothing downloaded; log line, status message when interactive)
    end
    DL->>DL: getTargetFramework (Buffer.indexOf scan)
    DL-->>AU: onProgress: downloading (bytes / content-length)
    DL->>NG: fetchPackageHash(version)
    NG->>NU: GET registration index, then the catalog leaf of the version
    NU-->>NG: packageHash (SHA512)
    DL->>NG: downloadToFile
    NG->>NU: GET /v3-flatcontainer/alcops.analyzers/{version}/alcops.analyzers.{version}.nupkg
    NU-->>DL: .nupkg (zip)
    DL->>FS: Write to temp dir
    alt Signal aborted during the download
        DL->>FS: Remove partial file and temp dir
        DL-->>AU: cancelled (log line only)
    else Downloaded
        DL->>NG: verifyPackageHash (throws on a mismatch, nothing installed)
        DL-->>AU: onProgress: extracting
        DL->>DL: extractLibFolder: check all entry names and limits, findMatchingLibFolder (net8.0, netstandard2.1, ...), write only lib/{tfm}/* (fflate)
        DL-->>AU: onProgress: installing
        DL->>ST: stageAndReplaceFiles (rename old files into .alcops-old, copy new ones)
        ST->>MF: commit: writeManifest
        alt Copy or manifest write failed
            ST->>FS: Roll back (delete new files, rename old ones back)
            DL-->>AU: throw Error
        else Staged
            DL->>ST: cleanupAsideFolders (older aside folders only)
            DL-->>AU: installed (reloadRequired = AL extension active)
            AU->>AU: Reload Window prompt (or status bar message)
        end
    end
    DL->>FS: Release the install lock (also on errors)
```


### Key Design Decisions

- **One install at a time, across windows:** within a window, `AutoUpdater.install()` refuses a second install while one runs (startup check, command, periodic check). Across VS Code windows, which all install into the same AL extension folder, `install-lock.ts` creates `.alcops-install.lock` in the analyzers folder exclusively (`wx`) with `{ pid, startedAt }` before any network request. A window that does not get it returns a `locked` outcome: it logs it, shows a status message only for an interactive install, and installs nothing. A lock whose process is gone or that is older than 10 minutes is stale and is taken over with an atomic rename, so only one window wins. `manifest-watcher.ts` watches `.alcops-manifest.json`, so the other windows refresh their status bar and offer a reload after an install.
- **Rename-aside staging with rollback:** `file-staging.ts` renames each existing DLL into `.alcops-old/<timestamp>/` before copying the new one in. On any failure, including the manifest write that runs as its last step, it deletes the new files and renames the old ones back, so the analyzers folder is never left half-updated.
- **Locked file handling:** On Windows, the AL Language server keeps analyzer DLLs memory-mapped while active: they cannot be overwritten or deleted, but they can be renamed. So installs work while AL is running, and a non-modal "Reload Window" prompt activates the new version (other windows with an AL project need a reload too). `.alcops-old` folders older than 15 minutes are removed at startup (and after later installs) once nothing has them loaded. A `pendingUpdate` left in the manifest by older versions is installed once at startup and then removed; it stays for the next startup when the install did not run (another install in flight, or another window holds the install lock).
- **Target framework detection:** Rather than hardcoding which .NET TFM to use, `dotnet-parser.ts` scans `Microsoft.Dynamics.Nav.CodeAnalysis.dll` for the `TargetFrameworkAttribute` metadata string with `Buffer.indexOf()` (no PE parsing, no .NET runtime) to determine the correct `lib/` subfolder from the NuGet package.
- **Verified downloads:** the package is checked against the SHA-512 `packageHash` from the NuGet catalog leaf before anything is extracted. Extraction rejects the whole package on any unsafe entry name (absolute, drive letter, `.`/`..`, outside the extraction folder) or when it exceeds the entry count or size limits, and only writes the files of the chosen `lib/<tfm>/` folder. The manifest is validated when read (`parseManifest`); an invalid one leads to a reinstall.
- **Zero-dependency zip extraction:** Uses `fflate` (pure JS, zero transitive dependencies) instead of `unzipper` to avoid bundling issues with optional AWS SDK requires.

## Build and Run

| Command | Description |
|---|---|
| `npm run bundle` | Bundle with esbuild (development, with sourcemaps) |
| `npm run watch:bundle` | Bundle in watch mode |
| `npm run compile` | TypeScript compilation (for type checking and tests) |
| `npm run typecheck` | Type check without emitting |
| `npm run lint` | Run ESLint |
| `npm run unit-test` | Run the unit tests (vitest). On Windows this needs PowerShell 7 (`pwsh`) on PATH for the locked-DLL test |
| `npm run clean` | Remove `out/` and `dist/` |

**Run in VS Code:**

1. Open the project in VS Code
2. Press `F5` to launch the Extension Development Host
3. The extension activates automatically when the AL Language extension is present

Under the F5 debugger, network requests in the Extension Development Host can hang (seen on VS Code 1.151.1); they fail after 30 s. To test install and update checks, start the host without the debugger: `code --extensionDevelopmentPath=<repo> <AL project folder>`.

**Package a VSIX:**

```bash
npx vsce package
```

## Code Style

- TypeScript strict mode
- ESLint enforces naming conventions, curly braces, strict equality, and semicolons
- Use `import` (ES modules) for all source files
- Suffix all local imports with `.js` (required for esbuild with TypeScript ESM-style resolution)
- Keep runtime dependencies minimal; prefer Node.js built-ins where possible
- Use `formatError()` from `utils.ts` for all user-facing error messages

## Branching and Versioning

The project uses [GitVersion](https://gitversion.net/) with [GitHubFlow](https://gitversion.net/docs/learn/branching-strategies/githubflow) for automatic SemVer calculation.

- **`main`** is the default branch.
- **`release/*`** branches trigger CI builds. Pushing a `v*` tag triggers a GitHub Release and VS Code Marketplace publish.
- Version numbers are derived automatically from Git history. Do not manually edit `version` in `package.json`.

## Submitting a Pull Request

1. Create a branch from `main` (e.g., `feature/my-change` or `fix/issue-123`)
2. Make focused, single-purpose commits
3. Add or update unit tests for new or changed functionality
4. Run `npm run lint && npm run typecheck && npm run unit-test` before pushing
5. Add an entry to `CHANGELOG.md` under `## [Unreleased]` ([Keep a Changelog](https://keepachangelog.com/en/1.0.0/) format)
6. Open a PR against `main` with a clear description of what changed and why
7. CI runs two jobs: `build-and-test` on ubuntu (lint, type check, unit tests, `vsce package`) and `unit-tests-windows` on windows-latest (unit tests, including the locked-DLL test)

## Reporting Issues

Open an issue at [github.com/ALCops/vscode-extension/issues](https://github.com/ALCops/vscode-extension/issues) with:

- VS Code version and OS
- AL Language extension version
- Steps to reproduce
- Expected vs actual behavior
- Any relevant error output from the Output panel (select "ALCops" or "Extension Host")

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
