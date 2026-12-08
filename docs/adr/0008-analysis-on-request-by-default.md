# 8. Analysis runs on request by default

- Status: accepted (changes the default from ADR 0003's automatic triage and plan)
- Date: 2026-12-09

## Context

After the first poll, every new or updated open item was triaged with Haiku automatically, and relevant ones got a Sonnet plan unless the repo was `lazy`. The first such run also built the repo profile. On active repositories that spends credits on items the contributor never looks at. Contributors usually pick a few items to work on; they need to _see_ new items quickly, not have each one analysed.

Polls also shared the daemon's Claude concurrency (`analysis.concurrency`, 2 by default), so two long implementation or reproduction runs could delay finding new items by up to 45 minutes.

## Decision

- A new setting, `analysis.auto` (`off` | `triage` | `plan`, per repo `settings.auto`), decides what runs on new or updated items without the user asking. **The default is `off`.**
- With `off`, a poll upserts items without the durable queue marker. The free rule filters still run (bots and excluded labels are marked `ignored` at no cost). New items that pass them are announced: an `item.new` event (the dashboard shows a message and rings the bell) or, with no dashboard open, an OS notification with their titles. Triage, plans, profiles and everything else run when the user asks (`t`, `p`, `opencode triage|plan`), exactly as before.
- `triage` and `plan` keep the earlier behaviour (`plan` was the old default). The old `lazy` setting stays as a deprecated alias: with `plan`, it stops after triage.
- Only **new** items are announced. Updated items (new comments, pushes, reopened) are not: alerting on each would fire on every comment. They are still re-imported, so the list shows their new content and last-activity time; marking them unseen is left for later.
- Items queued before the setting changed are not processed while it is `off`; their marker is cleared. The mode is read again when a queued background job starts, so turning `auto` off also stops work still waiting in the queue. A user's request has its own queue key, so it never receives a queued background job's triage-only result.
- The job queue gets lanes. Polls run in an `io` lane with its own limit (4), so they never wait for a Claude slot. Per-group exclusivity is unchanged.

## Consequences

- Watching a repo costs nothing until the user asks for an analysis. New items are still visible within one poll interval, even while long Claude runs are in progress.
- Items arrive without a triage tag, so the list can't sort or dim by relevance until the user triages. `analysis.auto triage` restores that, at Haiku cost.
- This changes the default for existing installs: an upgrade stops automatic analysis until `analysis.auto` is set. It is marked as a breaking change in the release notes.
- `repos.update` accepts the new `settings.auto` key; daemon parameter schemas are strict, so `PROTOCOL_VERSION` is bumped.
