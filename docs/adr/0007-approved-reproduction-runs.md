# 7. Reproductions are approved runs that follow the plan, in a throwaway worktree

- Status: accepted (extends [ADR 0004](0004-implementation-runs-follow-the-approved-plan.md) and the safety rule in AGENTS.md §6.2)
- Date: 2026-12-08

## Context

A plan is static analysis: Claude reads the code and writes a likely root cause, which nothing checks. A plan can therefore target the wrong cause, and the contributor finds out only after an implementation. Confirming a bug means running the repository's code, which analysis runs may not do: they start automatically, on third-party text, with read-only tools (AGENTS.md §6.2, ADR 0003).

## Decision

- **Reproduction is a separate, approved run** (`opencode reproduce`, `reproduce.run`), not part of planning. Plans stay read-only and automatic. It is offered only for an open issue that has a plan.
- The run gets **the same protections as an implementation** (ADR 0004): the prompt carries only the approved plan (the user's edit wins), the repo profile, the maintainer notes and the known test command, **never the raw issue title, body or comments**. It runs with `mode: 'implement'` tools under `--restricted`, with publishing and network tools denied and `implementRunEnv`, so it can't authenticate to GitHub.
- It runs in a **detached** worktree `wt/repro-<kind>-<n>` (no branch), which is **always removed** afterwards. The test or script Claude wrote is kept in the record as a diff against the base (up to 30 KB).
- Claude is told to write the smallest failing test, using the repo's own framework, and **not to fix the bug**. It reports whether it reproduced the problem, the single command that shows it, and the **failure signal**: the exact text in the output that appears only because of the problem, such as the error message.
- **openCODE checks the claim** (as in ADR 0006): it runs that command itself in the worktree, with the same credential-free environment and a 15-minute timeout, and stores the real exit code and the end of the output. A failing exit code alone proves little, because a fresh worktree without its dependencies fails too. So the verdict is `confirmed` only when Claude claims a reproduction, the command ran and failed (non-zero, not a timeout, not 126/127 "cannot execute" or "not found"), **and** its output contains the failure signal. Otherwise it is `unconfirmed`, with the reason recorded, or `not-reproduced` when Claude couldn't reproduce it. The diff is taken before openCODE's own run, so build output that run writes can't crowd out the test.
- The result is a `reproduce` analysis. It is cached on the plan, the base commit, the model, the notes, the profile and the test command (`REPRODUCE_PROMPT_VERSION`), so asking again about the same plan and code is free; `--force` runs it again. It is capped at `budget.perRunUsd` within the daily budget, and its spend is recorded as soon as Claude returns, failed runs included. The item's status doesn't change.

## Consequences

- A contributor can confirm a bug, for a small capped cost, before paying for an implementation, and sees the real failing output rather than Claude's account of it.
- Injected text in an issue can still only shape the plan, which the user reads before approving the run.
- As with implementations, the tool denials are defence in depth, **not a sandbox**. The repository's own code runs on the user's machine, as the user, with network access through other programs. The confirmation says so.
- The command openCODE re-runs is written by Claude during the run. It runs with the same trust as Claude's own Bash in that run, so it adds no new exposure.
- Plans and refinements get the latest reproduction as fenced data (`renderReproductionForPrompt`): openCODE's verdict and exit code, plus the output and test, which come from repo code. These are read-only analysis runs, which already read the repository, so this adds no new exposure. A stored plan records which reproduction it was given (`reproductionId`), so clients can tell a plan written after a reproduction from one it is stale against.
- An implementation of an issue whose **latest** reproduction is `confirmed` gets that test's diff and command. The test was written by an earlier approved run from the plan, never from issue text, so it has the same trust as repository files. Claude is told to keep the test at the same path and make it pass without weakening it. openCODE runs the command as a `reproduction` check after the change, in fix rounds and in re-checks. The PR's Verification section then states both of openCODE's own results: `failed before the change (exit N on <base>)` and `passes now` (or `still failed`). The command is shown in the implement and check confirmations, but isn't part of the repo's pinned `checksHash`.
