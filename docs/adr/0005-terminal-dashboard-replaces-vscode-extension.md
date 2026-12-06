# 5. A terminal dashboard replaces the VS Code extension

- Status: accepted
- Date: 2026-12-06

## Context

openCODE had two clients of the daemon: a VS Code extension (sidebar tree, webview detail panel, `opencode:` virtual documents, CodeLenses) and the `opencode` CLI. The owner decided to drop the extension and make openCODE a CLI dashboard application.

Keeping both meant every feature was built twice, once as a command and once as VS Code UI. The extension also carried its own toolchain (esbuild bundle, `.vsix` packaging, a manifest kept in sync with the code) and a rule that it may load only the pure `@opencode/core/rpc` entry point. Meanwhile the CLI already did everything, but one command at a time, with no live view of what needs attention.

## Decision

- Add a full-screen terminal dashboard to `@opencode/cli`: `opencode dashboard`, and `opencode` alone in a terminal. It is built with **Ink and React**, loaded on demand, so one-shot commands don't pay for them.
- It shows repos, each repo's Issues and Pull requests (active items, then Backlog and Done & ignored), and the selected item's triage, plan, implementation, drafts and notes. It subscribes to daemon events for live updates.
- Every action calls an RPC method the CLI already uses. The dashboard adds no RPC methods and no new way to write to GitHub. Posting, implementing, opening a PR and removing a repo go through confirmation dialogs. Posting shows the exact text, requires it all to have been on screen, and is pinned with `draftBodyHash`.
- Remove `packages/vscode` and everything that existed only for it: the bundle and `.vsix` packaging, the ESLint import restriction, the `notifications.vscode` setting (old config files still load; the key is ignored) and the `vscode` commit scope.

## Consequences

- One client codebase for interactive and scripted use. Features are written once, in the CLI package, and the dashboard's end-to-end tests drive the real daemon service through a fake terminal.
- Editing plans, drafts and profiles happens in `$EDITOR` instead of VS Code editors. There is no webview or virtual file system to secure, but terminal output is now the trust boundary: untrusted text goes through `clean`/`line1` (`dashboard/detail.ts`, which wrap `showDeceptiveChars` and normalise carriage returns and whitespace) before it is rendered.
- [ADR 0002](0002-daemon-owns-state.md) still holds. Its original reason (no native modules in VS Code's Electron runtime) is gone, but one daemon still gives one poller, one queue and one budget, and lets a dashboard stay open while CLI commands change data underneath it.
- `@opencode/core/rpc` stays free of native imports (a test enforces it), so a future light client can still use it.
- This is a breaking change for anyone who used the extension, released as a new major version.
