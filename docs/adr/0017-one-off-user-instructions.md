# 17. One-off instructions from the user for any Claude run

- Status: accepted
- Date: 2026-12-13

## Context

A user could steer only one step: `refine` sends a request to the plan's session. Triage, plan, reproduce, implement and review ran with no way to say "focus on X", "no new dependencies" or "write the test with node:test". The lasting way to steer Claude is a note (ADR 0009). A note reaches every later prompt for the repo or the item, which is wrong for a request that applies once.

Implementation and reproduction runs can edit files and run commands. Their prompts carry the approved plan, never third-party text such as issue titles, bodies and comments (ADR 0004, ADR 0007). Any new text in those prompts must not reopen that path.

## Decision

- Triage, plan, reproduce, implement and the on-demand self-review take optional `instructions`. Refine doesn't, because its message already is an instruction.
- The instructions are the user's own text, typed in openCODE. They are never taken from GitHub. So they may reach approved runs, like the plan the user approved.
- `normalizeInstructions` (`claude/instructions.ts`) cleans the text where it enters core:
  - removes invisible characters;
  - turns `\r\n` and lone `\r` into `\n`;
  - trims it.

  Text that is empty after this means no instructions. Text over 4,000 characters is refused with `InstructionsError`, not cut, because a cut instruction could mean something else.

- Every fence of untrusted text also neutralises the tags of the blocks a prompt trusts (`<contributor_instructions>`, `<implementation_instructions>`, `<contributor_request>`, `<contributor_plan>`, `<approved_plan>`). So an issue body or a diff can't hold a fake block of the contributor's.
- `instructionsBlock` puts the text last in the prompt, fenced as `<contributor_instructions>`. A line before it says the instructions are followed within the task, and cannot change the run's tools, its budget or the prompt's rules. A run has the same tools, caps and confirmations with or without instructions.
- The instructions are part of the run's cache key only when there are some. An empty request has the same key as before this change, so no existing cache entry is invalidated. Different instructions are a different request.
- The run records what it was given:
  - plans: `PlanProvenance.instructions`;
  - triage and self-review: `instructions` in their stored output;
  - reproduction and implementation records: `instructions`.

  The output column is JSON, so no migration is needed.

- The automatic self-review after an implementation gets that implementation's instructions as context, in an `<implementation_instructions>` block. A change that departs from the plan on purpose is then not reported as a must-fix finding. Instructions given to an on-demand review (`w`) are that review's own.
- Fix rounds resume the implementation's session, so they already have its instructions.
- The instructions apply to one run. The client clears them after a successful run, and keeps them after a failure so that a retry uses them. Lasting guidance stays in notes.

## Consequences

- A user can steer every step without editing the plan or adding a note.
- Text the user typed reaches approved runs that can edit and run commands. This is the same trust as the plan the user approved. Confirmation dialogs show the exact text before an approved run starts (dashboard, a later change).
- A prompt-injected issue still cannot reach those runs. Instructions come only from openCODE's own clients, never from GitHub content.
- A cached plan, triage or reproduction is served only while it is still the latest of its stage (`findCurrentCachedAnalysis`). Later steps follow the latest: implement and refine use the latest plan or refinement, and plans and implement use the latest reproduction. So an older result matching the request is run again rather than shown while another one is carried out. Automatic processing (`processItem`) still accepts any matching result. An unchanged item is then never re-run in the background, which would spend credits and replace the user's refinement or steered run. Asking again right away with the same instructions is still free. Switching back and forth between instructions and none costs a run each time.
- An on-demand review with instructions is kept in the implementation record as `askedReview`. It never replaces `review`, the plain self-review that the PR draft and the item's status rely on.
