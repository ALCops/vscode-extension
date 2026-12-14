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
- [VS Code](https://code.visualstudio.com/) 1.101 or later with the [AL Language extension](https://marketplace.visualstudio.com/items?itemName=ms-dynamics-smb.al) installed
- The [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0), to try the MCP server integration

**Install dependencies:**

```bash
git clone https://github.com/ALCops/vscode-extension.git
cd vscode-extension
npm ci
```

## Project Structure

```
├── src/
│   ├── extension.ts              # Entry point: activation, command registration
│   ├── auto-updater.ts           # Update lifecycle: check, notify, install; runs the update companions
│   ├── update-prompt.ts          # "Install Now" / "Skip This Version" prompt shared by both updaters
│   ├── version-manager.ts        # Tracks installed version, check intervals, reinstall logic
│   ├── downloader.ts             # Downloads and extracts NuGet packages from nuget.org
│   ├── manifest-manager.ts       # Reads/writes .alcops-manifest.json in the analyzers folder
│   ├── code-analyzers-manager.ts # Discovers analyzers from manifest, manages quick-pick list
│   ├── status-bar-manager.ts     # Status bar item showing active analyzer count
│   ├── dotnet-parser.ts          # Scans the compiler DLL for TargetFrameworkAttribute to detect TFM
│   ├── file-staging.ts           # Rename-aside file replacement with full rollback, cleanup of .alcops-old
│   ├── al-extension-handler.ts   # Locates the AL extension and its analyzers folder
│   ├── analyzers-layout.ts       # Resolves the analyzers folder (flat bin/ on AL 18+, bin/Analyzers before)
│   ├── code-action-progress.ts   # Hooks the AL language client to show fix-all progress
│   ├── fix-all-progress.ts       # Pure helpers for fix-all progress (scope, edit counts, messages)
│   ├── logger.ts                 # "ALCops" log output channel and logging facade
│   ├── version-info.ts           # Gathers version info for the status bar tooltip, clipboard and log banners
│   ├── mcp/
│   │   ├── mcp-server-manager.ts     # VS Code wiring: MCP provider, install, updates, notifications
│   │   ├── mcp-server-definition.ts  # Pure: DevTools source chain and the server command line
│   │   ├── al-project.ts             # Pure: is this app.json an AL app manifest?
│   │   ├── mcp-tool-installer.ts     # Pure: tool path, installed version, dotnet tool install
│   │   └── dotnet-cli.ts             # Pure: execFile wrapper and .NET SDK detection
│   └── utils.ts                  # Shared helpers (formatError, showTimedMessage)
├── dist/                         # esbuild output (gitignored)
├── esbuild.mjs                   # Bundle configuration
├── eslint.config.mjs             # ESLint flat config
├── tsconfig.json                 # TypeScript configuration
├── GitVersion.yml                # GitVersion configuration for SemVer
└── package.json                  # Extension manifest, commands, settings, dependencies
```

### Module Dependency Graph

```mermaid
graph LR
    EXT[extension.ts] --> AU[auto-updater.ts]
    EXT --> VM[version-manager.ts]
    EXT --> SBM[status-bar-manager.ts]
    EXT --> CAP[code-action-progress.ts]
    EXT --> MSM[mcp/mcp-server-manager.ts]

    AU --> DL[downloader.ts]
    AU --> VM
    AU --> MM[manifest-manager.ts]
    AU --> AEH[al-extension-handler.ts]
    AU --> FS[file-staging.ts]
    AU --> UP[update-prompt.ts]
    AU -. UpdateCompanion .-> MSM

    MSM --> MSD[mcp/mcp-server-definition.ts]
    MSM --> MTI[mcp/mcp-tool-installer.ts]
    MTI --> DC[mcp/dotnet-cli.ts]
    MSM --> DC
    MSM --> DL
    MSM --> VM
    MSM --> UP
    MSM --> AEH
    SBM --> MSM

    SBM --> CAM[code-analyzers-manager.ts]
    CAM --> MM

    DL --> MM
    DL --> FS
    DL --> AEH
    DL --> DP[dotnet-parser.ts]
    DL --> U[utils.ts]

    VM --> MM
    VM --> AEH
    FS --> MM

    CAP --> FAP[fix-all-progress.ts]
    CAP --> AEH
    CAP --> U
```

## Architecture Overview

### Activation Flow

When VS Code starts with the AL extension present, the extension activates and runs through a startup sequence:

```mermaid
flowchart TD
    A[VS Code starts] --> B[onStartupFinished]
    B --> C[extension.activate]
    C --> D[Create VersionManager]
    C --> E[Create AutoUpdater]
    C --> F[Create StatusBarManager]
    C --> CP[Create CodeActionProgressTracker]
    C --> MS[Create McpServerManager: register MCP provider]
    MS --> MSC[performStartupChecks: .NET SDK, first install]
    E --> G[performStartupChecks]
    G --> CL[Clean up old .alcops-old folders]
    CL --> H{Legacy pending update?}
    H -- Yes --> I[Install legacy pending version once]
    H -- No --> J{Needs reinstallation?}
    J -- Yes, AL ext changed or files missing --> K[Reinstall previous version]
    J -- No --> L{Auto-updates enabled?}
    L -- Yes --> M[Check for updates]
    L -- No --> N[Done]
```

### Download and Installation

The `downloader.ts` module handles downloading `.nupkg` packages from NuGet, extracting them, and deploying analyzer DLLs into the AL extension's analyzers folder: the flat `bin/` folder on AL 18 and later, `bin/Analyzers` on older versions (see `analyzers-layout.ts`).

```mermaid
sequenceDiagram
    participant AU as AutoUpdater
    participant DL as downloader
    participant NU as NuGet API
    participant FS as File System
    participant MF as ManifestManager
    participant ST as FileStaging

    AU->>DL: downloadALCopsAnalyzers(version)
    Note over DL: Acquires InstallationMutex
    DL->>NU: GET /v3-flatcontainer/alcops.analyzers/{version}/alcops.analyzers.{version}.nupkg
    NU-->>DL: .nupkg (zip)
    DL->>FS: Write to temp dir
    DL->>DL: extractZip (fflate)
    DL->>DL: getTargetFramework (Buffer.indexOf scan)
    DL->>DL: findMatchingLibFolder (net8.0, netstandard2.1, ...)
    DL->>ST: stageAndReplaceFiles (rename old files into .alcops-old, copy new ones)
    ST->>MF: commit: writeManifest
    alt Copy or manifest write failed
        ST->>FS: Roll back (delete new files, rename old ones back)
        DL-->>AU: throw Error
    else Staged
        DL->>ST: cleanupAsideFolders (older aside folders only)
        DL-->>AU: installed (reloadRequired = AL extension active)
        AU->>AU: Reload Window prompt (or success toast)
    end
```


### Key Design Decisions

- **InstallationMutex:** All downloads go through a single mutex in `downloader.ts`. This prevents race conditions when multiple triggers (startup check, manual command, background timer) try to install simultaneously.
- **Rename-aside staging with rollback:** `file-staging.ts` renames each existing DLL into `.alcops-old/<timestamp>/` before copying the new one in. On any failure, including the manifest write that runs as its last step, it deletes the new files and renames the old ones back, so the analyzers folder is never left half-updated.
- **Locked file handling:** On Windows, the AL Language server keeps analyzer DLLs memory-mapped while active: they cannot be overwritten or deleted, but they can be renamed. So installs work while AL is running, and a non-modal "Reload Window" prompt activates the new version (other windows with an AL project need a reload too). `.alcops-old` folders older than 15 minutes are removed at startup (and after later installs) once nothing has them loaded. A `pendingUpdate` left in the manifest by older versions is installed once at startup and then removed.
- **Target framework detection:** Rather than hardcoding which .NET TFM to use, `dotnet-parser.ts` scans `Microsoft.Dynamics.Nav.CodeAnalysis.dll` for the `TargetFrameworkAttribute` metadata string with `Buffer.indexOf()` (no PE parsing, no .NET runtime) to determine the correct `lib/` subfolder from the NuGet package.
- **MCP server as an update companion:** `McpServerManager` (`mcp/`) is the only MCP module that uses the VS Code API; the DevTools chain, the command line, the tool install and the SDK detection are pure and unit-tested. It registers the MCP server definition provider synchronously in `activate()`, installs the `ALCops.Mcp` .NET tool on first use, and plugs into `AutoUpdater` through the `UpdateCompanion` interface, so its update checks share the analyzers' check slot, prompts and busy state. The companions do not need the AL Language extension; only the analyzers' part is skipped without it.
- **Zero-dependency zip extraction:** Uses `fflate` (pure JS, zero transitive dependencies) instead of `unzipper` to avoid bundling issues with optional AWS SDK requires.

## Build and Run

| Command | Description |
|---|---|
| `npm run bundle` | Bundle with esbuild (development, with sourcemaps) |
| `npm run watch:bundle` | Bundle in watch mode |
| `npm run compile` | TypeScript compilation (for type checking and tests) |
| `npm run typecheck` | Type check without emitting |
| `npm run lint` | Run ESLint |
| `npm run clean` | Remove `out/` and `dist/` |

**Run in VS Code:**

1. Open the project in VS Code
2. Press `F5` to launch the Extension Development Host
3. The extension activates automatically when the AL Language extension is present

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
3. Run `npm run lint` and `npm run typecheck` before pushing
4. Open a PR against `main` with a clear description of what changed and why
5. CI runs lint, type check, and packaging automatically

## Reporting Issues

Open an issue at [github.com/ALCops/vscode-extension/issues](https://github.com/ALCops/vscode-extension/issues) with:

- VS Code version and OS
- AL Language extension version
- Steps to reproduce
- Expected vs actual behavior
- Any relevant error output from the Output panel (select "ALCops" or "Extension Host")

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
