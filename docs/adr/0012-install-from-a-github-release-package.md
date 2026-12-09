# 12. Install from a package attached to each GitHub Release

- Status: accepted
- Date: 2026-12-09

## Context

openCODE could only be installed from a checkout: clone, `npm ci`, `npm run build`, `npm install -g ./packages/cli`. The installed command was a symlink into the checkout, so the folder had to stay put, and upgrading took four steps.

Publishing to the npm registry isn't possible under the current names: the `@opencode` scope (including `@opencode/cli` and `@opencode/core`) belongs to the opencode.ai project. `npm install -g github:…` can't work either, because npm installs only a repository's root, and openCODE's root is a private workspace container whose packages import each other by those `@opencode/...` names.

## Decision

- Each release gets a self-contained npm package, `opencode.tgz` (plus a versioned `opencode-X.Y.Z.tgz`), attached to the GitHub Release. Users install it with `npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz`. `latest/download` always points to the newest release. A new release is marked as a pre-release until its package is attached, so `latest` never points at a release without one; if the package job fails, `latest` stays on the previous release.
- `scripts/pack-release.mjs` builds it: the CLI's `dist/` at the top, and `@opencode/core` and `@opencode/daemon` as plain folders under `lib/`, with their `@opencode/...` imports rewritten to relative paths (an unknown one fails the build). Core keeps its layout, so its migrations are found as in development. Type declarations aren't shipped. The package name is `@kanavgoyal898/opencode`; it is only the folder npm installs into, as the package is never published to the registry.
- Every third-party dependency, direct and transitive, ships inside the package (`bundleDependencies`) at the version in the root `package-lock.json`, the one CI tested. The script installs that exact tree into the staging folder (`npm ci --omit=dev --ignore-scripts` from a lockfile it derives from the root one) and checks every version. better-sqlite3 13 already carries prebuilt binaries for macOS, Linux (glibc and musl) and Windows, on x64 and arm64, in its own npm package and has no install script, so bundling it is the same as installing it; the script refuses any dependency with an install script. The package is about 18 MB, and installing it downloads nothing else.
- Alternatives rejected:
  - plain `dependencies` with caret ranges: each user would get whatever versions are newest that day, not the tested ones;
  - an `npm-shrinkwrap.json` in the package: npm ignores it when it installs a tarball from a file or URL (tested: a pinned older version was replaced by the newest in range);
  - bundling `@opencode/core` and `@opencode/daemon` as packages: npm then treated their dependencies as bundled and never installed them.
- `scripts/smoke-release.mjs` installs the package into an empty prefix, offline with an empty npm cache (so it can't depend on the registry), checks every dependency's version, and uses it: `--version`, `status` (which starts the bundled daemon and runs every migration), a check that the daemon process is the installed copy, loading the dashboard's modules, and `db export`. CI runs it on every PR. The release workflow builds the package from the release tag, runs the same smoke test, and uploads it with the workflow's own token.

## Consequences

- Installing and upgrading is one npm command, with no checkout and no build tools. Re-running it with the same URL upgrades (tested by swapping the served file).
- Every user runs exactly the dependency versions CI tested. Dependency updates reach users only through a new release.
- A release can't ship a package that doesn't install and start: CI and the release job both run the smoke test.
- The command is still `opencode`, which opencode.ai's agent also uses, so the two can't be installed globally side by side. A rename would solve that, and would also allow publishing to the npm registry.
- A new runtime import of a workspace package by a new name must be added to `TARGETS` in `scripts/pack-release.mjs`; the build fails until it is.
