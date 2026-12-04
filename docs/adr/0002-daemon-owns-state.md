# 2. A local daemon owns all state; CLI and VS Code are thin RPC clients

- Status: accepted
- Date: 2026-12-04

## Context

The user works in VS Code and wants a tool, not a web UI. Polling must happen even when VS Code is closed, and exactly one poller must run. SQLite through `better-sqlite3` is a native module, and loading it inside VS Code's Electron runtime is fragile because of ABI mismatches.

## Decision

A single daemon process (`packages/daemon`, system Node 24) owns the SQLite DB, the scheduler and the job queue. It exposes JSON-RPC 2.0 over a unix socket at `~/.opencode/opencode.sock`, including a `subscribe` event stream. `packages/cli` and `packages/vscode` are thin clients of it. The extension starts the daemon if it isn't running. `opencode daemon install` adds a launchd agent so the daemon is always on.

## Consequences

- The extension bundle has no native dependencies.
- One code path, `core/store`, serves CRUD for both UIs.
- The cost is daemon lifecycle management: starting, version skew between the daemon and its clients, and socket permissions. The RPC handshake must check the protocol version, and the socket file must have mode 0600.
