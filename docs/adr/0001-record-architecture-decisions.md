# 1. Record architecture decisions

- Status: accepted
- Date: 2026-12-04

## Context

Humans and AI agents will both work on this repo across many sessions. Decisions need to survive in the repo itself, not only in chat history.

## Decision

Record significant decisions as lightweight ADRs in `docs/adr/NNNN-kebab-title.md`, using this template: **Status, Date, Context, Decision, Consequences**. A superseding ADR links back to the one it replaces, and the old ADR's status changes to `superseded by NNNN`.

## Consequences

Agents read `docs/adr/` together with AGENTS.md before making design changes. The cost is small extra writing per decision.
