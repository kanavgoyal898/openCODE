# 4. Implementation runs follow the approved plan, in a local worktree, and never publish

- Status: accepted (amended by [ADR 0006](0006-verified-checks-and-fix-rounds.md): check output may reach fix rounds)
- Date: 2026-12-05

## Context

Implementation is the one Claude run that can change code and execute commands, including the target repository's own build and test scripts. The plan it carries out was derived from third-party issue and comment text, which may contain prompt injection. The user approves a plan, not arbitrary instructions, and publishing anything (push, PR) is outward-facing.

## Decision

- An implementation runs only on an explicit user action (`opencode implement`, VS Code **Implement…**), and only for an item that has a plan. The user's edited plan is authoritative.
- The prompt carries **only the approved plan**, the repo profile and the maintainer notes. The raw issue title, body and comments are never included, so third-party text doesn't reach a run that has write tools.
- The run happens in a dedicated worktree on `opencode/<kind>-<n>`. Its base is the default branch for issues and the PR head for PRs. It gets `Read, Grep, Glob, Edit, Write, Bash` under `--restricted`, which confines it to the worktree and ignores the repo's settings. `git push`, `git remote`, `git config`, `gh`, `curl`, `wget`, `ssh`, `scp`, `WebFetch` and `WebSearch` are denied, GitHub can't be reached with the user's credentials either. The run's environment drops GitHub tokens, global and system git config (credential helpers such as osxkeychain), gh's stored login (`GH_CONFIG_DIR` is set to an empty directory), the ssh agent and askpass helpers (`GIT_SSH_COMMAND=false`). The prefix-based tool denials alone could be bypassed.
- openCODE commits the result **locally** with `--no-verify`, without hooks or commit signing, and records the run as an `implement` analysis. It also creates a `pr` draft for the description. Pushing and opening the PR are a separate approval (step 7c).
- A failed run removes its worktree and branch, and with them any implementation it replaced, so no stale record survives. Spend is recorded as soon as Claude returns. `cache clear` never deletes implementation records.
- A second run needs an explicit restart (a leftover worktree or branch counts), because implementation is expensive. The run has its own budget cap (`budget.implementRunUsd`, default $3) inside the daily limit.

## Consequences

- An injected instruction in an issue can at most shape the plan, which the user reads and approves before anything runs.
- The tool denials are defence in depth, **not a sandbox**: broad Bash can still reach the network through other programs, such as package managers. The confirmation says that the repo's own scripts will run on the user's machine.
- The local commit can be reviewed (`opencode changes --diff`, VS Code **Show Diff** or **Open Worktree**) and discarded without touching GitHub.
