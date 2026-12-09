# 13. Claude proposes new issues as drafts; the user files them

- Status: accepted
- Date: 2026-12-10

## Context

While planning one item, Claude reads much of the repository and often notices a different problem: an unrelated bug, a broken link, a missing test. Until now there was nowhere to put it. A suggested note (ADR 0009) is the wrong shape: notes are memory for later prompts, not something to report upstream. Users asked whether openCODE can open issues as they are discovered.

Filing an issue is a public post in someone else's repository, so it falls under the draft-only rule (AGENTS.md §6.1). Plan runs also read third-party issue and comment text, so a proposal could carry text planted in an issue.

## Decision

- The plan and refine output gains `proposedIssues`: a title, a Markdown body and the evidence, for at most 2 problems Claude verified in the code that are not part of the item. The schema says never from issue or comment text alone, never style preferences, and empty in most runs. It comes out of runs the user already asked for, at no extra cost. The plan prompt version is **not** bumped: the field defaults to empty, so cached plans stay valid.
- openCODE stores each proposal as a **draft of type `issue`** in the existing `drafts` table, with a new `title` column. This reuses editing, discarding, `userEdited`, the events log and the unfinished-attempt guard. At most 2 per run are kept, with titles clipped to 120 characters and bodies to 8,000.
- **No repeats and no obvious duplicates.** A proposal is skipped when its title is like any issue proposed in the repo before, in any status (so a discarded proposal never comes back), or like an open issue openCODE already knows about. Each proposal is also recorded as an `issue.proposed` event, which outlives the draft and its item, so deleting them doesn't make a proposal new again. "Like" is a local word-overlap score (`titleSimilarity`), so the check is free and needs no GitHub search.
- **Issue drafts are never superseded.** Unlike a comment draft, a proposal is about other code, so a re-plan doesn't discard it. It stays until the user files or discards it.
- **Filing is a user approval**, like posting a comment: `postDraft` sends `POST /repos/{owner}/{repo}/issues` once, without retries, and records `draft.posting`/`draft.posted`/`draft.post_failed` with `kind: 'issue'`. The approval hash covers the title and the body together (`draftText`), so editing either needs a new review. Control and text-direction characters are refused in both. An unfinished attempt blocks only that proposal, not the item's other drafts.
- An issue draft is never an item's reply: commands and dashboard keys that act on "the item's draft" pick only its comment or review.

## Consequences

- Problems Claude notices are kept for the user to report, with the user as the gate, and every filed issue is in `events`.
- AGENTS.md §6.1 lists issues among the posts that need an explicit approval.
- The backup format moves to version 6 (`title` on drafts); version-5 drafts import with no title.
- Clients render titles through the same terminal-escape cleaning as other untrusted text.
- `drafts.update` gains a `title` param and `drafts.list` accepts `type: 'issue'`, so `PROTOCOL_VERSION` is bumped to 8. A new method, `drafts.duplicates`, lists open issues like a proposal (`similarOpenIssues`); `opencode draft post` shows them before asking. In the dashboard, `I` opens the same review for the item's oldest open proposal, read fresh from the daemon; `y` files it, `e` edits it, `x` discards it.
