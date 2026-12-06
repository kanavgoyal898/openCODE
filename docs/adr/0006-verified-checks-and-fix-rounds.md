# 6. openCODE verifies implementations itself, and check output may reach fix rounds

- Status: accepted
- Date: 2026-12-07

## Context

An implementation used to end with Claude's own report of its tests, which openCODE trusted. A contributor needs the real result. When a check fails, the useful next step is to let Claude fix it, which means giving an implementation run (one with write tools) the failing output. [ADR 0004](0004-implementation-runs-follow-the-approved-plan.md) says the implementation prompt carries only the approved plan, the repo profile and the maintainer notes.

## Decision

- After an implementation, **openCODE runs the repo's lint and test commands itself** in the worktree, with the same credential-free environment, and records real exit codes and the end of the output. The commands come from a repo setting or the profile. Clients show them and pin them with `checksHash`; the daemon refuses if they changed before the run. Claude's self-report is kept only as a note.
- When a check fails, openCODE **resumes the same session** with the failing output and asks for a fix within the approved plan, without weakening tests. Then it re-commits (one commit in total) and re-checks, up to `implement.fixRounds` (default 2), all within the one `budget.implementRunUsd` cap. A failed round is undone and never discards the implementation.
- **Check output is accepted as input to a fix round.** It comes from running the repository's own code, the same trust level as the repository files the run already reads with its tools. It is fenced as data, and a closing tag inside it is neutralised. Issue, comment and review text still never reach a run with write tools.

## Consequences

- The user sees what actually happened, and most simple failures are fixed before they review the change.
- A repository can try to inject instructions through its test output, as it already can through its files. The run's tool denials, its missing credentials and the user's review of the diff before anything is pushed (ADR 0004) still apply.
- Fix rounds cost money inside the same cap; `implement.fixRounds: 0` turns them off, and the confirmations only mention fixing when it is on.
