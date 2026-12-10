# 15. A sandboxed setup step installs dependencies before a run

- Status: accepted
- Date: 2026-12-10

## Context

Reproductions and implementations start in a fresh worktree with no dependencies installed. A reproduction's test then fails for the wrong reason, and an implementation spends Claude turns installing packages. Since [ADR 0014](0014-sandboxed-runs.md), openCODE can run a repository's commands in the OS sandbox, with network access only to package registries.

## Decision

- **The command.** Before Claude starts, openCODE runs one setup command in the worktree, inside the sandbox. It is the repo setting `checks.setup` (`""` means none), or else the profile's install command. It joins the confirmed command list (`checksHash`), so the user sees and pins it.
- **Failures.** A failed command the user set stops the run before any Claude spend. A failed profile command (Claude read it from the README; it may need `sudo` or a global install) is recorded, and the run goes on without it.
- **Installed files stay out of the change.** Tracked files the install rewrites are put back, and the user's earlier edits, new files and deletions stay as they were. The snapshot and the restore run through the same executor as the install (a small node script, `sandbox/restore-script.ts`), so with the sandbox on the OS keeps every write in the worktree: a symlink the install planted can't redirect one, however it races. openCODE itself only lists paths with git and exports HEAD's versions into a private folder; it never reads or writes the worktree's files (#100). Untracked paths it creates go to a per-worktree excludes file outside the sandbox's write area, which openCODE's git reads as `core.excludesFile` (starting from the user's global ignore file). `commitAll` resets the index to the run's base before adding, so a commit Claude made itself follows the same rules.
- **Installing again.** Setup runs again before the checks when a dependency manifest or lockfile changed against the base. That reinstall keeps its tracked changes (the lockfile update belongs to the change) and folds them into the commit. Every re-check runs setup first.
- **Reporting.** The setup result is `record.setup`, apart from the checks, so the PR's Verification section and the "checks passed" summaries only count checks that ran on the change.

## Consequences

- Runs start with dependencies, so reproductions fail for the right reason and fewer Claude turns go to installing.
- Existing repos whose profile has an install command get a setup step after upgrading. A failure there is only a warning.
- Limit: an edit Claude makes inside a path the install created, and the repo doesn't ignore (generated code, a vendored tree), is not committed. An earlier attempt to detect such edits by modification time also committed build caches and bytecode and was dropped. Instead, the files Claude's own file tools wrote there (read from the run's stream) are listed under "Not committed" in the report and the detail pane, so the user can commit them by hand or make the repo ignore or track the folder. Files written by commands Claude ran are not seen.
- A repo without a lockfile gets none from the first install. After Claude changes a dependency, the reinstall's lockfile is part of the change, even a new one.
- If the install replaces a file the user had edited and openCODE can't put it back (a folder is there now), the run stops and says where the user's version was saved.
