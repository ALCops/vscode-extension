# ALCops for VS Code

A Visual Studio Code extension that integrates ALCops analyzers for the AL programming language in Microsoft Dynamics 365 Business Central.

## Requirements

- **Visual Studio Code**: Version 1.100.0 or later
- **AL Language Extension**: The official Microsoft AL Language extension for Business Central (version 12.0.875970 or later)

## Getting Started

1. Install the ALCops extension from the VS Code Marketplace
2. The extension will automatically download the ALCops analyzers on first use
3. Open an AL project in VS Code
4. Configure analyzer settings in your VS Code workspace settings as needed

## Extension Settings

This extension contributes the following settings:

* `alcops.automaticUpdates` (boolean): Automatically check for updates when VS Code starts. Updates follow the selected Version Channel. (default: `true`)
* `alcops.updateNotification` (string): How to handle available updates. Options: `auto-install`, `notify-only`, `manual`. (default: `notify-only`)
* `alcops.versionChannel` (string): Select which release versions to receive. Options: `stable`, `beta`, `alpha`. (default: `stable`)
* `alcops.checkUpdateInterval` (number): Hours between automatic update checks. Range: 1-720 hours. (default: `24`)
* `alcops.showCodeActionProgress` (boolean): Show a progress notification while a "fix all in project/workspace" code action runs, and a summary with a Save All shortcut when it finishes. (default: `true`)

Configure these settings in your VS Code `settings.json`:

```json
{
  "alcops.automaticUpdates": true,
  "alcops.updateNotification": "notify-only",
  "alcops.versionChannel": "stable",
  "alcops.checkUpdateInterval": 24,
  "alcops.showCodeActionProgress": true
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

3. **Background Monitoring**: Periodically checks for new updates at the interval you specify in `alcops.checkUpdateInterval` (default: 24 hours).

4. **Smart Updates**: Based on your `updateNotification` setting, the extension either:
   - Automatically downloads and installs updates (`auto-install`)
   - Notifies you when updates are available (`notify-only`)
   - Waits for your manual command to update (`manual`)

5. **Installing while AL is running**: The AL Language extension keeps the analyzer files in use, so ALCops moves the old files aside (into `.alcops-old`, cleaned up on a later start) and puts the new ones in place. Reload the window when prompted to activate the new version; other open windows with an AL project need a reload too. Only one window installs at a time, and the other open windows notice the install themselves: they refresh their status bar and offer a reload.

6. **User Control**: You can manually check for updates or trigger installation at any time using the ALCops commands in the VS Code command palette.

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
