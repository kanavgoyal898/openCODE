# 12. Install from a package attached to each GitHub Release

- Status: accepted
- Date: 2026-12-09

## Context

openCODE could only be installed from a checkout: clone, `npm ci`, `npm run build`, `npm install -g ./packages/cli`. The installed command was a symlink into the checkout, so the folder had to stay put, and upgrading took four steps.

Publishing to the npm registry isn't possible under the current names: the `@opencode` scope (including `@opencode/cli` and `@opencode/core`) belongs to the opencode.ai project. `npm install -g github:…` can't work either, because npm installs only a repository's root, and openCODE's root is a private workspace container whose packages import each other by those `@opencode/...` names.

## Decision

- Each release gets a self-contained npm package, `opencode.tgz` (plus a versioned `opencode-X.Y.Z.tgz`), attached to the GitHub Release. Users install it with `npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz`. `latest/download` always points to the newest release.
- `scripts/pack-release.mjs` builds it: the CLI's `dist/` at the top, and `@opencode/core` and `@opencode/daemon` as plain folders under `lib/`, with their `@opencode/...` imports rewritten to relative paths (an unknown one fails the build). Core keeps its layout, so its migrations are found as in development. The package's `dependencies` are the third-party dependencies of all three; npm installs them from the registry, including better-sqlite3's prebuilt binaries. Type declarations aren't shipped. The package name is `@kanavgoyal898/opencode`; it is only the folder npm installs into, as the package is never published to the registry.
- Bundling the workspace packages with `bundleDependencies` was tried and rejected: npm then treats their dependencies as bundled too and never downloads them, and better-sqlite3's native binary can't be shipped for every platform in one file.
- `scripts/smoke-release.mjs` installs the package into an empty prefix and uses it: `--version`, `status` (which starts the bundled daemon and runs every migration), a check that the daemon process is the installed copy, loading the dashboard's modules, and `db export`. CI runs it on every PR. The release workflow builds the package from the release tag, runs the same smoke test, and uploads it with the workflow's own token.

## Consequences

- Installing and upgrading is one npm command, with no checkout and no build tools.
- A release can't ship a package that doesn't install and start: CI and the release job both run the smoke test.
- The command is still `opencode`, which opencode.ai's agent also uses, so the two can't be installed globally side by side. A rename would solve that, and would also allow publishing to the npm registry.
- A new runtime import of a workspace package by a new name must be added to `TARGETS` in `scripts/pack-release.mjs`; the build fails until it is.
