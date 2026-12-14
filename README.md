# ALCops for VS Code

A Visual Studio Code extension that integrates ALCops analyzers for the AL programming language in Microsoft Dynamics 365 Business Central.

## Requirements

- **Visual Studio Code**: Version 1.101.0 or later
- **AL Language Extension**: The official Microsoft AL Language extension for Business Central (version 12.0.875970 or later)
- **.NET 10 SDK** (optional): only for the [MCP server for AI agents](#mcp-server-for-ai-agents). Without it the analyzers work as before.

## Getting Started

1. Install the ALCops extension from the VS Code Marketplace
2. The extension will automatically download the ALCops analyzers on first use
3. Open an AL project in VS Code
4. Configure analyzer settings in your VS Code workspace settings as needed

## Extension Settings

This extension contributes the following settings:

* `alcops.updates.mode` (string): How updates are handled. Options: `auto`, `notify`, `manual`. (default: `notify`)
* `alcops.updates.channel` (string): Which releases to receive. Options: `stable`, `beta`, `alpha`. (default: `stable`)
* `alcops.updates.checkInterval` (number): Hours between automatic update checks. Range: 1-720 hours. (default: `24`)
* `alcops.showCodeActionProgress` (boolean): Show a progress notification while a "fix all in project/workspace" code action runs, and a summary with a Save All shortcut when it finishes. (default: `true`)
* `alcops.mcp.enabled` (boolean): Make the ALCops MCP server available to AI agents. `false` turns off the server, its install and its notifications. (default: `true`)
* `alcops.mcp.serverPath` (string): An `alcops-mcp` executable to use instead of the managed install, for example a local build. Skips the .NET SDK check, the install and the updates. User settings only. (default: empty)
* `alcops.mcp.devToolsPath` (string): Folder with the AL development tools for the MCP server. User settings only. (default: empty, see [MCP server for AI agents](#mcp-server-for-ai-agents))
* `alcops.mcp.proxyAlmcp` (boolean): Also expose the tools of Microsoft's AL MCP server (`al_*`); `false` starts the server with `--no-proxy`. (default: `true`)
* `alcops.mcp.additionalArgs` (string[]): Extra command-line arguments for the MCP server, appended last. User settings only. (default: `[]`)

The update settings apply to all windows (application scope). The deprecated `alcops.automaticUpdates`, `alcops.updateNotification`, `alcops.versionChannel` and `alcops.checkUpdateInterval` settings are migrated automatically.

Configure these settings in your VS Code `settings.json`:

```json
{
  "alcops.updates.mode": "notify",
  "alcops.updates.channel": "stable",
  "alcops.updates.checkInterval": 24,
  "alcops.showCodeActionProgress": true,
  "alcops.mcp.enabled": true,
  "alcops.mcp.proxyAlmcp": true,
  "alcops.mcp.additionalArgs": []
}
```

## Known Issues

- First-time setup may take a few moments while analyzers are downloaded
- Some analyzer rules may require specific Business Central versions

Please report any issues on the [GitHub repository](https://github.com/ALCops/vscode-extension).

## How It Works

The ALCops extension simplifies analyzer management through an automated lifecycle:

1. **Activation**: When VS Code starts, the extension automatically activates and checks for existing ALCops analyzers in the AL Language extension's analyzers folder (the flat `bin/` folder on AL 18+, `bin/Analyzers` on older versions).

2. **Version Management**: The extension tracks the currently installed ALCops version and compares it against the available versions based on your selected version channel (stable, beta, or alpha).

3. **Background Monitoring**: Periodically checks for new updates at the interval you specify in `alcops.updates.checkInterval` (default: 24 hours).

4. **Smart Updates**: Based on your `alcops.updates.mode` setting, the extension either:
   - Automatically downloads and installs updates (`auto`)
   - Notifies you when updates are available (`notify`)
   - Waits for your manual command to update (`manual`)

5. **Installing while AL is running**: The AL Language extension keeps the analyzer files in use, so ALCops moves the old files aside (into `.alcops-old`, cleaned up on a later start) and puts the new ones in place. Reload the window when prompted to activate the new version; other open windows with an AL project need a reload too.

6. **User Control**: You can manually check for updates or trigger installation at any time using the ALCops commands in the VS Code command palette.

### MCP server for AI agents

ALCops makes the [ALCops MCP server](https://github.com/ALCops/mcp-server) available to AI agents in VS Code, such as GitHub Copilot in agent mode, without any `mcp.json` setup. It appears as **ALCops** in `MCP: List Servers` and offers the ALCops tools (`analyze`, `list_rules`, `get_fixes`, `apply_fix`, `apply_fix_all`) plus, by default, the `al_*` tools of Microsoft's AL MCP server (`almcp`), which it proxies.

- **Install**: ALCops installs the `ALCops.Mcp` .NET tool with `dotnet tool install` into its own storage folder (`<VS Code global storage>/arthurvdv.alcops/mcp-tools`), not as a global tool. This needs the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0); without it you get one notification per session and the server is not listed.
- **Updates**: the MCP server follows the analyzers' update settings (`alcops.updates.mode` and `alcops.updates.channel`). The first install happens in the background without a prompt or notification; later updates are checked together with the analyzers, also by "ALCops: Check for Updates" and "ALCops: Install". Switching to a lower channel offers the lower version.
- **AL development tools**, in this order: `alcops.mcp.devToolsPath` when set; else the AL Language extension's `bin` folder when it contains the compiler and `almcp` (AL Language 18 and later), in which case the server reuses the ALCops analyzers this extension installed there (until they are installed, the server downloads them itself, and the server restarts with the installed ones afterwards); else the server finds the tools itself and downloads the ALCops analyzers of your channel.
- **Projects**: the server is only offered, installed and updated automatically when the workspace contains an AL `app.json` (one with `id`, `publisher`, `version` and AL keys such as `runtime`; an Expo or React Native `app.json` does not count). A new AL project (for example from "AL: Go!") is picked up without a reload. It gets every workspace folder (`--projects`) and starts in the first one.
- **Logs**: the "ALCops" output channel shows the install, the SDK check and the exact command line; VS Code's MCP output for the **ALCops** server shows the server's own log.
- **Opt out**: set `alcops.mcp.enabled` to `false`.

On Windows a running MCP server locks its executable, so an update while it runs fails with an error notification. Stop the server (`MCP: List Servers` > **ALCops** > Stop) or reload the window and choose **Retry**; the next update check offers it again.

### Progress for "fix all" code actions

A "fix all ... in project" or "fix all ... in workspace" code action can run for several minutes on a large codebase, and the AL Language extension shows nothing while it works. ALCops shows a notification while the AL Language server computes the changes (this phase cannot be cancelled and reports no percentage), then how many edits are being applied to how many files. When it finishes you get a summary with a **Save All** button, because the changed files are left open and unsaved. Turn this off with `alcops.showCodeActionProgress`.

This relies on undocumented internals of the AL Language extension. If a future AL version changes them, ALCops silently falls back to the current behaviour (no progress shown); the "ALCops" output channel logs whether the feature is active.

## Contributing

Contributions are welcome! Please feel free to submit issues or pull requests to improve the extension.

## License

This extension is licensed under the MIT License. See the LICENSE file for details.

## References

- [ALCops](https://alcops.dev/)
- [AL Language extension for Microsoft Dynamics 365 Business Central](https://marketplace.visualstudio.com/items?itemName=ms-dynamics-smb.al)
