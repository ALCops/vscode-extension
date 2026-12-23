# ALCops for VS Code

ALCops helps you write, maintain and review AL code for Microsoft Dynamics 365 Business Central in Visual Studio Code. A collection of analyzers identifies potential issues, enforces coding standards and highlights opportunities to improve code quality from runtime errors to maintainability.

![ALCops reports PC0035 for a CalcFields call inside a loop and moves it to SetAutoCalcFields with a Quick Fix](images/hero.gif)

<p align="center">
  <strong>You write the code, we write the rules.</strong>
</p>

<p align="center">
  <a href="https://alcops.dev/">alcops.dev</a>
  &nbsp;&nbsp;&middot;&nbsp;&nbsp;
  <a href="https://alcops.dev/docs/analyzers/">Rules reference</a>
  &nbsp;&nbsp;&middot;&nbsp;&nbsp;
  <a href="https://alcops.dev/docs/getting-started/configuration/">Configuration</a>
</p>

## Why ALCops

- **Catch bugs before your users do.** PlatformCop flags code that the AL runtime rejects, ignores or runs differently from what it says.
- **Fix, don't just find.** Many rules come with a code fix. Press `Ctrl+.` (`Cmd+.` on macOS) to fix one finding, or fix your whole project at once and follow the progress.
- **No DLLs to copy.** ALCops downloads the analyzer build that matches your AL Language version, and installs it again after every AL Language update.
- **You decide what runs.** Switch the ALCops analyzers and Microsoft's CodeCop, UICop, AppSourceCop and PerTenantExtensionCop on or off from the status bar.
- **One configuration for the whole team.** Tune the rules in `alcops.json`, with IntelliSense while you type. A project can extend a shared company baseline from a URL and override only what it needs.
- **The same rules outside the editor.** Run ALCops in your [AL-Go for GitHub or Azure DevOps pipeline](https://alcops.dev/docs/getting-started/cicd/), or give your AI assistant the ALCops code fixes through the [MCP server](https://alcops.dev/docs/getting-started/ai-tooling/).

## Six analyzers, six questions

Every analyzer asks one question about your code, and you switch each one on or off on its own.

| Analyzer | Asks | For example |
|----------|------|-------------|
| [PlatformCop](https://alcops.dev/docs/analyzers/platformcop/) | Does it work? | [PC0035](https://alcops.dev/docs/analyzers/platformcop/pc0035/): `CalcFields` inside a loop runs one extra query per record. |
| [ApplicationCop](https://alcops.dev/docs/analyzers/applicationcop/) | Does it fit Business Central? | [AC0002](https://alcops.dev/docs/analyzers/applicationcop/ac0002/): a single-field primary key without `NotBlank` accepts an empty key. |
| [LinterCop](https://alcops.dev/docs/analyzers/lintercop/) | Is it maintainable? | [LC0090](https://alcops.dev/docs/analyzers/lintercop/lc0090/): cognitive complexity above the threshold. |
| [DocumentationCop](https://alcops.dev/docs/analyzers/documentationcop/) | Is it explained? | [DC0001](https://alcops.dev/docs/analyzers/documentationcop/dc0001/): a `Commit` without a comment that explains why. |
| [FormattingCop](https://alcops.dev/docs/analyzers/formattingcop/) | Does it read the same everywhere? | [FC0002](https://alcops.dev/docs/analyzers/formattingcop/fc0002/): casing that differs from the declaration. |
| [TestAutomationCop](https://alcops.dev/docs/analyzers/testautomationcop/) | Will the test runner run it? | [TA0001](https://alcops.dev/docs/analyzers/testautomationcop/ta0001/): a global procedure in a test codeunit that is not a test method. |

Every rule has its own page with examples and options in the [rules reference](https://alcops.dev/docs/analyzers/).

## Get started

You need VS Code 1.100 or later and the [AL Language extension](https://marketplace.visualstudio.com/items?itemName=ms-dynamics-smb.al).

1. Install ALCops from the Marketplace, or run `code --install-extension arthurvdv.alcops`.
2. ALCops downloads the analyzers that match your AL Language version and installs them. A notification shows the progress.
3. Reload the window when ALCops asks. The AL Language server only loads new analyzers when it starts.
4. Click the analyzer count in the status bar and tick the analyzers you want.

   ![The analyzer picker with the Microsoft, ALCops and third-party analyzers, opened from the status bar](images/analyzer-picker.png)

5. Optional: add an `alcops.json` file to your project to tune the rules. IntelliSense suggests every setting. See the [configuration guide](https://alcops.dev/docs/getting-started/configuration/).

   ![IntelliSense for the settings in alcops.json](images/alcops-json.png)

## How it works

The AL compiler runs code analyzers: DLLs in the folder of the AL Language extension, switched on in the `al.codeAnalyzers` setting. ALCops takes care of both.

- **Matches your AL version.** ALCops installs the build of the [ALCops.Analyzers](https://www.nuget.org/packages/ALCops.Analyzers) NuGet package that fits the .NET target of your AL compiler, and installs it again after an AL Language update.
- **Verifies before it installs.** Every package must match the SHA-512 hash that NuGet publishes, or nothing is installed.
- **Updates without closing VS Code.** The AL Language server keeps the analyzer files open, so ALCops moves them aside instead of overwriting them. A window reload switches to the new version.
- **One install for every window.** All open VS Code windows share the analyzers: one window installs, the others offer a reload.
- **Talks to NuGet only.** The extension connects to `api.nuget.org` and sends no telemetry. For IntelliSense, VS Code fetches the `alcops.json` schema from `raw.githubusercontent.com`.

## Settings and commands

| Setting | Default | What it does |
|---------|---------|--------------|
| `alcops.updates.mode` | `notify` | `auto` installs updates, `notify` asks first, `manual` waits until you run a command. |
| `alcops.updates.channel` | `stable` | The releases you get: `stable`, `beta` or `alpha`. |
| `alcops.updates.checkInterval` | `24` | Hours between update checks (1 to 720). |

The three update settings apply to every window, so they live in your user settings.

Commands: **ALCops: Select Code Analyzers**, **ALCops: Check for Updates**, **ALCops: Install** and **ALCops: Copy Version Information**.

## Get help

- **Questions, false positives and rule ideas:** start at [Get help](https://alcops.dev/docs/get-help/) on alcops.dev.
- **Problems with the extension** (install, updates, picker): [open an issue](https://github.com/ALCops/vscode-extension/issues) and paste the output of **ALCops: Copy Version Information**.
- **Logs:** the **ALCops** output channel shows every install and update. Set its log level to Debug for network details.

## Built in the open

ALCops is open source under the [MIT license](LICENSE), and its rules are created together with the Business Central community. Want to work on this extension? Start with [CONTRIBUTING.md](CONTRIBUTING.md).
