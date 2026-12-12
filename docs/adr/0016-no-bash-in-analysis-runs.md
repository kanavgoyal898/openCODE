# 16. Read-only analysis runs get no Bash

- Status: accepted
- Date: 2026-12-12
- Supersedes in part: [ADR 0003](0003-claude-cli-headless-draft-only.md) (the analysis tool list)

## Context

Analysis runs (profile, triage, plan, refine, and the self-review of an implementation) must be read-only (AGENTS.md section 6.2) and have no OS sandbox. They used to allow Claude's Bash tool for read-only git: `Bash(git log|diff|show|blame:*)`. A full-repo review found that these commands are not read-only within the worktree:

- `git diff`, `git log` and `git show --output=<file>` write a file anywhere the daemon user can write.
- `git diff /dev/null <path>` (git switches to no-index mode by itself for a path outside the work tree), `git diff --no-index` and `git blame --contents <path>` read any file on disk.

A prompt-injected issue could use these to overwrite a user file or read a credential into Claude's context. Deny rules were tried (#132). Claude Code matches Bash rules on the command text, not on how the program parses it, and its documentation says such rules are not a security boundary. Implicit no-index needs no flag, and shell quoting (`--out''put`) gets past a rule that names a flag.

## Decision

- Analysis runs get only `Read`, `Grep` and `Glob`, which `--restricted` confines to the worktree. `Bash` is not offered (`--tools`), and it is in the deny list as well.
- openCODE supplies the git context these runs used to fetch themselves. A PR plan gets the PR's diff against its merge base in a fenced, untrusted `<pr_diff>` block (cut at 60,000 characters), and every changed path in a `<pr_files>` block, next to the existing `<pr_diff_stat>`. The self-review already got the implementation's diff and now also gets the exact changed paths. When a diff is cut, or too large to build (over 4 MB), the prompt tells Claude to read the changed files, which are checked out in the working directory.
- The diff is a plain unified diff whatever the user's git config says (`--no-color --no-ext-diff --no-textconv`, standard `a/` `b/` prefixes). Paths come from `git diff --name-only -z`, so odd names aren't quoted or shortened. Triage doesn't get the diff, and it is built only when a plan will call Claude, so triage stays cheap and a cached plan costs nothing extra.
- A refinement of a PR plan is told when the PR's head moved since the version it refines (each version records the head it saw), and gets the current change: it can't run git to see a new push.
- In a change under review (a diff, its file names), invisible and text-direction characters are shown as visible `\u{...}` escapes rather than stripped like other fenced text, so a review can flag them (Trojan Source, a zero-width character in an identifier).
- The plan and self-review prompt versions are bumped, so no result from the old prompts is reused from the cache.

## Consequences

- An analysis run can read only files in its worktree and can write nothing, whatever the issue text says. The whole class is closed, not individual commands.
- Claude can no longer explore git history on its own (`git log -p` on a file, `git blame`). Plans that would have used commit history may be less informed. If that shows, openCODE can add more context to the prompt itself, such as the PR's commit subjects.
- A PR diff longer than the limit is cut. Claude then reads the changed files whole, without the line-level diff for the rest.
- Approved runs (implementation, reproduction) are unchanged: they keep Bash, in the OS sandbox (ADR 0014).
