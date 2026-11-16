# Codex Account Helper

[简体中文](README.md) · [Download](https://github.com/wingjson/codex-account-helper/releases) · [MIT license](LICENSE.txt)

A local VS Code extension for Windows with Codex account switching, task recovery, new-conversation handoffs after compaction, and per-project agent collaboration led by the current Codex session. A single account works too; automatic rotation requires at least two available accounts.

## Features

- **Accounts and quota**: import local `auth.json` files, query official quota, reorder accounts, and select the next available account when a threshold is reached.
- **Task recovery**: save identified conversations and running tasks before switching, then restore sidebar and editor positions after reloading. Completed, stopped and uncertain submissions retain their distinct handling to avoid duplicate execution.
- **Context handoffs**: after the first newly observed compaction, wait for the current turn to finish, generate a bounded summary, and open a fresh conversation in the original location. Keep the old chat, recent user quotes, model, reasoning effort and permissions.
- **Project collaboration**: configure an executor, planning peer and code reviewer using local Codex, Claude, Grok or Antigravity tools. The current Codex session owns planning and final acceptance.
- **Reset credits**: inspect official reset credits, confirm manual use, or separately enable automatic use near expiration.

Accounts, recovery records and project settings stay on the local machine. The public build inherits your environment and proxy settings; it does not inject developer-specific launchers, proxies or preload scripts.

## Installation

1. Install the official OpenAI Codex extension.
2. Download the `.vsix` from [Releases](https://github.com/wingjson/codex-account-helper/releases).
3. Choose **Install from VSIX** in VS Code, or run:

   ```powershell
   code --install-extension .\codex-account-helper-1.5.9-pre.38.vsix
   ```

4. Run **Developer: Reload Window**.
5. Open the account manager from the Command Palette: **Codex 账号助手：打开账号管理**. Import accounts and refresh quota.
6. Open **配置轻量协作** to select local tools and save project roles.

The default rotation thresholds are 5% remaining in the five-hour window and 0% in the weekly window. The current account is checked every 60 seconds; an explicit quota interruption triggers an earlier query. Configure automatic handoffs, recovery and polling under `codexAccountHelper` settings.

A compaction handoff adds one model call for its summary. It waits for the current turn to finish instead of interrupting work as soon as compaction occurs.

## Supported environment

- Windows x64; VS Code 1.101+; Node.js 22.13+ for collaboration and development.
- The exact page adapter targets official Codex extension **26.1111.21308**. Version and file hashes are checked; unknown versions do not receive guessed patches.
- Local CLIs retain their existing installation and authentication. Tool paths can be selected in the collaboration panel.
- Windows sharing a VS Code profile and Codex home share the local account login. Each window keeps its own page recovery records.
- Third-party CLIs, official extension binaries, credentials and conversation history are not included.

## Build from source

Use Windows with Node.js 22.13+. The Windows lifetime guard is compiled with the system .NET Framework C# compiler.

```powershell
npm ci
npm run verify
npm test
npm run package
```

The output is `codex-account-helper.vsix` in the repository root. `src/` contains the extension and collaboration code, `media/` contains the panels and narrow bridge, `test/` contains tests, and `tools/WorkerGuard.cs` contains the Windows guard source.

Some native integration tests require `CODEX_BRIDGE_UPSTREAM` to point to an official extension copy of the supported version. That copy is not redistributed. Ordinary tests use isolated fixtures and do not require a real model account.

## Attribution and license

Derived from the MIT-licensed [imskriaz/codex-manager](https://github.com/imskriaz/codex-manager). Upstream attribution is retained. See [UPSTREAM.md](UPSTREAM.md) and [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt).

This is an independently maintained extension project.
