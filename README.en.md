# AI Account Helper

[简体中文](README.md) · [Download](https://github.com/wingjson/codex-account-helper/releases) · [MIT license](LICENSE.txt)

A local VS Code extension for Windows with Codex account switching, task recovery, new-conversation handoffs after compaction, and per-project collaboration with a selectable coordinator. A single account works too; automatic rotation requires at least two available accounts.

## Features

- **Accounts and quota**: Import local `auth.json` files and view official quota, the current subscription period end, and renewal status. Reorder accounts and select the next available account when a threshold is reached.
- **Account export**: choose **导出全部账号** (Export all accounts) and a destination folder to save one official-format `*.auth.json` per account, including disabled accounts. These files contain login credentials and can be selected together when importing on another computer.
- **Remove an account** by choosing **删除账号** in the upper right of its Antigravity (Gemini) or Codex (GPT) card. Check the email address before confirming. This removes the helper’s local record and credentials, keeping the official session and exported files intact. Antigravity saves the current login when you add or switch accounts, so switch away from the old account before removing it.
- **Antigravity accounts**: save the current VS Code Antigravity login, then add another Google account through the official extension. Each card shows the plan, model quotas and reset times. Backup accounts show their last refresh. Credentials use VS Code SecretStorage. Manual switching reloads the window and verifies the native identity. Running tasks or other Antigravity processes block switching.
- **Task recovery**: Save Codex turns and their views as soon as they start. After a window reload or an account switch, restore the original views and verify the original turn before continuing. Completed, manually stopped and uncertain submissions are protected from duplicate execution.
- **Project titles** use `project — topic` for newly named main conversations and `续接 — project — topic · date #daily-number` for new handoffs. Existing history stays unchanged. Map project keywords and directories to labels in the local VS Code setting `codexAccountHelper.projectTitleAliases`, for example `{"shop-web":"Store","shop-api":"Store"}`. The helper checks the title and task text first, then uses the working directory’s alias or folder name.
- **Context handoffs**: after compaction, wait for the current turn to finish, generate a bounded summary, activate a fresh conversation in the original location and close the old tab. History remains available. Previously compacted chats also qualify when observed working again. Merely viewing history does not trigger a handoff. Keep recent user quotes, model, reasoning effort and permissions that can be inherited exactly.
- **Project collaboration**: choose a coordinator, executor, planning peers and code reviewers. Codex, Claude Code, Grok, Antigravity and Claude Cage can coordinate planning and final acceptance. An empty coordinator uses the current conversation.
- **Claude models** in Claude Code and Claude Cage include Claude Sonnet 5.6 and Claude Opus 5.6. Select a version to pin it, or keep `sonnet` or `opus` to follow the tool's default. Existing selections stay unchanged. The list follows [Anthropic's active models](https://platform.claude.com/docs/en/about-claude/model-deprecations). Access depends on your account and provider.
- **Cage** runs greetings and text reviews in isolation without creating or requiring a Cage project. A greeting sends one short message in conversational Taiwan Traditional Chinese. For reviews, Codex or Antigravity rewrites the sanitized brief in the same style. The host checks privacy again before sending. User-facing findings use Simplified Chinese. An empty wording-editor selection defaults to Codex.
- **Connection retries** cover failed Cage network checks, disconnected Gemini eligibility checks and missing Antigravity model lists before submission. The helper waits one second before retrying, then two seconds before the final attempt. Antigravity checks the model list in settings and before execution. If a nonempty list omits the selected model, the helper stops and keeps the selection. Explicit authentication, quota or safety failures stop retries. Submitted tasks and uncertain outcomes are never automatically replayed.
- **Rework limits** count rounds after the first execution. The default is two. Set zero for a single execution, enter a larger whole number, or select unlimited reworks. Open tasks use the saved setting on the next execution and keep their previous counts and time limits. Work stops at acceptance or when the same reviewer reports a matching blocker twice in a row on unchanged output.
- **Resuming work** waits for the final Codex result after a reconnect. A confirmed failure before the executor receives the task leaves the execution budget intact. An interrupted read-only review without a conclusion keeps its original model, effort and instructions, subject to current tool permissions. New tasks use the latest settings.
- **Reset credits**: inspect official reset credits, confirm manual use, or separately enable automatic use near expiration.

Accounts, recovery records and project settings stay on the local machine. The public build inherits your environment and proxy settings; it does not inject developer-specific launchers, proxies or preload scripts.

## Installation

1. Install the official OpenAI Codex extension.
2. Download the `.vsix` from [Releases](https://github.com/wingjson/codex-account-helper/releases).
3. Choose **Install from VSIX** in VS Code, or run:

   ```powershell
   code --install-extension .\codex-account-helper.vsix
   ```

4. Run **Developer: Reload Window**.
5. Open the account manager from the Command Palette: **AI账号助手：打开账号管理**. Import accounts and refresh quota.
6. Open **配置轻量协作** to select local tools and save project roles.

The default rotation thresholds are 5% remaining in the five-hour window and 0% in the weekly window. The current account is checked every 60 seconds; an explicit quota interruption triggers an earlier query. Configure automatic handoffs, recovery and polling under `codexAccountHelper` settings.

A compaction handoff adds one model call for its summary. It waits for the current turn to finish instead of interrupting work as soon as compaction occurs.

The first turn is accepted before naming and activating the new page, then the old tab closes. A handoff succeeds only after the page switch is confirmed. Failed page operations retry without resending the task. A new work turn during summarization keeps the handoff pending and refreshes the summary with the latest progress. Uncertain sends are never replayed, and permissions that cannot be inherited exactly leave the original chat in place.

## Supported environment

- Windows x64; VS Code 1.101+; Node.js 22.13+ for collaboration and development.
- After official Codex updates, the helper checks sidebar registration, webview messaging, and routing. A compatible adapter takes effect after the normal VS Code window reload. If an integration point cannot be verified, the helper reports the failure and preserves the current login and pages.
- Press `Ctrl+Shift+P` and select “Codex：打开本地对话历史” or use the history button in the editor or sidebar title bar. Search unarchived chats across all local projects by name or date. The most recently active chats appear first. Each title keeps its handoff date and number, followed by the last activity time (e.g. `15m · 2026-01-09 10:30:00`). Background tasks stay hidden. Manual task recovery still filters by the current workspace.
- A manual account switch checks for and installs a missing sidebar adapter.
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
