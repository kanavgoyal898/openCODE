# 18. Automatic processing keeps plans the user shaped

- Status: accepted
- Date: 2026-12-15

## Context

ADR 0017 lets the user steer one run with one-off instructions, and `refine` reshapes a plan with the user's own request. Automatic processing (`processItem`, `analysis.auto`) never carries either: once an item changes on GitHub, it triages and plans again with a plain run. That new plan became the current one, so the plan the user had steered or refined was silently replaced, and implement would follow a plan without the user's direction. Plans the user edited were already held (AGENTS.md section 6, rule 4).

ADR 0017 records two rejected attempts: holding every steered result stopped an item that had changed from ever being triaged again, and the hold was lost after a refinement.

## Decision

`processItem` keeps the current plan, as it does an edited one, when the latest plan or refinement:

- was edited by the user, or
- is a refinement, or
- was made with the user's one-off instructions (`PlanProvenance.instructions`).

It then returns `action: 'triaged'` with `planHeld` saying which (for example "your refined plan is kept; re-plan or refine to update it"), and spends nothing on a plan. Triage still runs, plain, whenever the item changed, so an item is never stuck without a triage (the first rejected attempt). A refinement is held as itself, so refining a steered plan keeps the hold (the second).

A steered triage is not held: triage is cheap, and a plain one is what the filters and alerts rely on.

## Consequences

- A plan the user shaped is never replaced without them. To update it they re-plan (`p`, `opencode plan`) or refine (`r`, `opencode refine`); a plain plan made that way is replanned automatically again. A re-plan of an item that hasn't changed is answered from the cache and leaves the shaped plan current (ADR 0017: an older answer never becomes current again), and says so; undoing a refinement (`Z`, `opencode plan --undo`) or reverting an edit (`Y`, `opencode plan --revert`) goes back to the plan before it.
- An item whose plan is held does not get a fresh plan after new comments or pushes. `opencode process`, the `item.analyzed` event (`planHeld`), the dashboard alert and the OS notification say the plan was kept. The dashboard's detail pane says when the item changed on GitHub after its plan read it (`items.get`'s `planOutdated`): each plan and refinement records `seen`, what it read of the item fields its cache key reads (title, body, labels, state, head, and the comment count) as the stored row had them before the run and as the run read them live, and the daemon compares it with the item now. Comments the user posted from openCODE after the run read the thread are not a change. A refinement keeps the text its base plan read, because its prompt does not carry a changed title or description. GitHub's update time is not used: it also moves for assignees, milestones and the user's own posts. Comments are compared by count: the poller stores no count of a PR's reviews and review comments, so a new review does not show it, nor does a comment edited in place, or a new one after a deletion that leaves the count as it was (later changes, which need the poller to store more).
- For an unchanged item, `processItem` now answers `triaged` with `planHeld` where it answered `planned` with the cached plan. Nothing is spent either way.
