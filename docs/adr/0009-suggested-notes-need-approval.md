# 9. Claude's suggested notes are used only after the user accepts them

- Status: accepted
- Date: 2026-12-09

## Context

Each run starts from the repo profile and the user's notes. Whatever else Claude learns while working (a test quirk, a convention, which module really owns a feature) is lost, so the next run pays to rediscover it. Claude could write notes itself, but notes are injected into every later prompt for the repo, including implementation and reproduction runs, which have edit tools and must never carry raw issue text (ADR 0004, ADR 0007). Plan runs read third-party issue and comment text, so a note Claude wrote there could carry instructions planted in an issue into those approved runs.

## Decision

- Plan, refine, implement and reproduce outputs gain `suggestedNotes` (scope `repo` or `item`, text, and how Claude knows it), asking for lasting, verified facts not already in the profile or notes, and never instructions taken from issue text. They come out of runs the user already asked for, at no extra cost.
- openCODE stores them as notes with status `suggested`, source `claude` and a link to the run. At most 3 per run are kept, clipped to 400 characters, skipping duplicates of any existing note (including dismissed ones, so a dismissed suggestion never comes back), with at most 20 waiting per repo.
- **A suggestion is used only after the user accepts it**, optionally after editing its text. Until then it is in no prompt and no cache key. Dismissing keeps it (to block repeats) but never uses it. Both decisions are recorded in `events`. This is added to the safety rules (AGENTS.md §6.5).
- Runs record which profile revision and notes they were given (`memory`), so the user can see what a result was based on.
- `opencode memory <repo>` shows the profile, the notes in use and the suggestions waiting; `note accept [--edit]` and `note dismiss` act on them. Runs that suggested something say so.

## Consequences

- Insights carry over between runs, with the user as the gate, and accepted notes are visibly the user's decision.
- Suggestions are shown to the user, so their text is rendered through the same terminal-escape cleaning as other untrusted text.
- The backup format moves to version 4 (`status`, `source`, `analysisId` on notes); version-3 notes import as the user's own, active ones. `notes.list` gains a `status` param, so `PROTOCOL_VERSION` is bumped to 6.
- The plan and reproduce prompt versions are bumped, so cached plans and reproductions are recomputed once when next requested.
