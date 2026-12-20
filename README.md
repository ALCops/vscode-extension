# ALCops for VS Code

[![Marketplace version](https://vsmarketplacebadges.dev/version-short/arthurvdv.alcops.svg)](https://marketplace.visualstudio.com/items?itemName=arthurvdv.alcops)
[![Marketplace installs](https://vsmarketplacebadges.dev/installs/arthurvdv.alcops.svg)](https://marketplace.visualstudio.com/items?itemName=arthurvdv.alcops)
[![Build](https://github.com/ALCops/vscode-extension/actions/workflows/build-and-release.yml/badge.svg)](https://github.com/ALCops/vscode-extension/actions/workflows/build-and-release.yml)
[![License](https://img.shields.io/github/license/ALCops/vscode-extension)](LICENSE)

This extension installs the ALCops code analyzers for the AL Language extension of Microsoft Dynamics 365 Business Central, keeps them up to date, and lets you choose which analyzers run on your code. You do not download or copy any analyzer files yourself.

Full documentation of the analyzers and their rules: [alcops.dev](https://alcops.dev/).

## What is ALCops

ALCops is a collection of code analyzers for AL. They run inside the AL compiler next to the analyzers from Microsoft (CodeCop, UICop, PerTenantExtensionCop and AppSourceCop) and report their findings in the editor and in the Problems panel.

| Cop | What it checks |
|-----|----------------|
| [ApplicationCop](https://alcops.dev/docs/analyzers/applicationcop/) | Correct modeling of Business Central objects: tables, pages, permissions and metadata. |
| [DocumentationCop](https://alcops.dev/docs/analyzers/documentationcop/) | Documentation in code, such as procedure comments. |
| [FormattingCop](https://alcops.dev/docs/analyzers/formattingcop/) | Consistent, readable code style. |
| [LinterCop](https://alcops.dev/docs/analyzers/lintercop/) | Code smells and better implementation patterns for maintainable code. |
| [PlatformCop](https://alcops.dev/docs/analyzers/platformcop/) | AL language and runtime correctness: patterns that always fail or behave unpredictably. |
| [TestAutomationCop](https://alcops.dev/docs/analyzers/testautomationcop/) | Structure and correctness of test codeunits and test procedures. |

Browse all rules in the [rules reference](https://alcops.dev/docs/analyzers/).

## Why use this extension

- **No manual setup.** ALCops downloads the analyzers and installs them into the AL Language extension for you, including the build that fits your AL version.
- **Always current.** New releases are checked for at startup and at a regular interval, on the release channel you choose (stable, beta or alpha). You decide whether updates install automatically, after a prompt, or only on request.
- **Analyzer picker in the status bar.** Turn the Microsoft, ALCops and third-party analyzers on or off from one list, without editing `al.codeAnalyzers` by hand.
- **IntelliSense for `alcops.json`.** The rule configuration file is validated against the ALCops schema, with completion while you type.
- **Progress for "fix all" code actions.** Long-running fixes across a project or workspace show progress and a summary.
- **Version information in one click.** Copy the versions of the extension, the analyzers, the AL Language extension and VS Code for a bug report.
- **One install for every window.** All open VS Code windows share the same analyzers, and only one of them installs at a time.

## Requirements

- Visual Studio Code 1.100.0 or later.
- The official [AL Language extension](https://marketplace.visualstudio.com/items?itemName=ms-dynamics-smb.al) for Microsoft Dynamics 365 Business Central. ALCops installs the analyzer build that matches the installed AL version, and installs it again when the AL Language extension is updated.
- Access to `https://api.nuget.org`. The analyzers are downloaded from NuGet, and each download is checked against the hash NuGet publishes before anything is installed. IntelliSense for `alcops.json` fetches its schema from `https://raw.githubusercontent.com`.

## Quick start

1. Install **ALCops** from the Visual Studio Marketplace.
2. On the first start, ALCops downloads the latest analyzers from your update channel (stable by default) and installs them into the AL Language extension. A notification shows the progress.
3. If ALCops asks you to reload the window, do so: the AL Language extension only loads the analyzers after a reload.
4. Click the ALCops item in the status bar (a search icon with the number of active analyzers), or run **ALCops: Select Code Analyzers** from the Command Palette, and tick the analyzers you want.

   ![ALCops status bar item with the number of active analyzers](images/status-bar.png)

   ![Analyzer picker with Microsoft, ALCops and third-party analyzers](images/analyzer-picker.png)

5. Optional: add an `alcops.json` file to the root of your AL project to configure the rules. IntelliSense helps you write it. See the [configuration guide](https://alcops.dev/docs/getting-started/configuration/).

## Selecting analyzers

The picker lists the analyzers in three groups:

- **Microsoft Code Analyzers**: CodeCop, UICop, PerTenantExtensionCop and AppSourceCop, which ship with the AL Language extension.
- **ALCops Code Analyzers**: the analyzers of the installed ALCops version.
- **Third-Party Analyzers**: any other analyzer already listed in your `al.codeAnalyzers` setting. They stay selected unless you untick them.

Your selection is saved in the `al.codeAnalyzers` setting. If that setting already exists in the workspace folder, workspace or user settings, the picker updates it there. Otherwise it is saved in the settings of the workspace folder of the active file (in a multi-root workspace), in the workspace settings when a folder is open, or else in your user settings.

When you select an ALCops analyzer, the picker also adds `ALCops.Common.dll`, a shared library that every ALCops analyzer needs. It is not counted as an analyzer.

The status bar item shows the number of active analyzers. Its tooltip shows the versions of the extension, the analyzers (with the update channel) and the AL Language extension.

## Updates

ALCops checks NuGet for a new analyzer version every `alcops.updates.checkInterval` hours: at startup when the last check is older than that, and then while VS Code stays open.

**Channels** (`alcops.updates.channel`):

- `stable`: the latest recommended version for production.
- `beta`: pre-release versions for testing new features.
- `alpha`: experimental versions with the latest features.

After you switch channels, the next update check offers (or, in `auto` mode, installs) the latest version of the new channel, which can be lower than the version you have. In `manual` mode, run **ALCops: Install** to get the latest version of the new channel.

**Modes** (`alcops.updates.mode`):

- `auto`: download and install a new version automatically.
- `notify` (default): show a notification with **Install Now** and **Skip This Version**. A skipped version is not offered again by the automatic check; a newer release is.
- `manual`: no automatic checks. Use the commands below.

**ALCops: Check for Updates** looks for a new version right away and also offers a version you skipped earlier. **ALCops: Install** installs the latest version of your channel.

Every install shows a notification with the download progress. You can cancel during the download, which leaves the installed analyzers unchanged. After an install, ALCops asks you to reload the window so the AL Language extension picks up the new analyzers. Other open windows notice the install and offer a reload as well. Windows where the AL Language extension is not active only show a short status bar message.

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `alcops.updates.mode` | `notify` | How updates are handled: `auto`, `notify` or `manual`. |
| `alcops.updates.channel` | `stable` | Which releases to receive: `stable`, `beta` or `alpha`. |
| `alcops.updates.checkInterval` | `24` | Hours between automatic update checks (1-720). Not used in `manual` mode. |
| `alcops.showCodeActionProgress` | `true` | Show progress and a summary for "fix all" code actions. |

The three update settings apply to every VS Code window and can only be set in your user settings, because one install serves every window. `alcops.showCodeActionProgress` can also be set per workspace. Example user settings:

```json
{
  "alcops.updates.mode": "notify",
  "alcops.updates.channel": "stable",
  "alcops.updates.checkInterval": 24,
  "alcops.showCodeActionProgress": true
}
```

## Commands

| Command | Description |
|---------|-------------|
| `ALCops: Check for Updates` | Check for a new version now and offer to install it, including a version you skipped. |
| `ALCops: Install` | Install the latest version of the selected channel. |
| `ALCops: Select Code Analyzers` | Open the analyzer picker (same as clicking the status bar item). |
| `ALCops: Copy Version Information` | Copy the versions of the extension, analyzers, AL Language extension, VS Code and your OS to the clipboard. |

## Progress for "fix all" code actions

A "fix all ... in project" or "fix all ... in workspace" code action can run for several minutes on a large codebase, and the AL Language extension shows nothing while it works. ALCops shows a notification while the AL Language server computes the changes, then how many edits are applied to how many files. When it finishes you get a summary with a **Save All** button, because the changed files are left open and unsaved. Turn this off with `alcops.showCodeActionProgress`.

This relies on undocumented internals of the AL Language extension. If a future AL version changes them, ALCops falls back to the default behaviour without progress. The "ALCops" output channel logs whether the feature is active.

## Troubleshooting

- **Check the log.** ALCops writes to the "ALCops" output channel (View > Output, then select ALCops). Set its log level to Debug for more detail, including network requests.
- **The new analyzers are not active after an install.** Reload the window (Developer: Reload Window). The AL Language extension only loads the new analyzers after a reload, in every window with an AL project.
- **"Could not query NuGet (api.nuget.org) for the latest ALCops version".** ALCops could not reach NuGet. Click **Show Log** to see the reason, and check that your network or proxy allows access to `https://api.nuget.org`.
- **Reporting a problem.** Run **ALCops: Copy Version Information** and paste the result into your report.
  - Problems with the extension (installing, updating, the picker): [ALCops/vscode-extension issues](https://github.com/ALCops/vscode-extension/issues).
  - False positives, rule problems and rule ideas: [ALCops/Analyzers](https://github.com/ALCops/Analyzers).

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, and the [issue tracker](https://github.com/ALCops/vscode-extension/issues) for open work.

## License

MIT. See [LICENSE](LICENSE).
