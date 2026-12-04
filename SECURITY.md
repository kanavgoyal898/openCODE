# Security Policy

## Supported versions

openCODE is pre-1.0. Only the latest release on `main` receives security fixes.

## Reporting a vulnerability

**Do not open a public issue.** Report it privately through GitHub's
[private vulnerability reporting](https://github.com/kanavgoyal898/openCODE/security/advisories/new).

Please include the affected version or commit, steps to reproduce, and the impact. You'll get an acknowledgement within 7 days, and we'll coordinate a fix and disclosure timeline with you.

## Scope notes

openCODE handles GitHub tokens (obtained at runtime from `gh auth token` / `GITHUB_TOKEN`, never persisted) and runs the Claude Code CLI against cloned repositories. Particularly relevant classes of issue:

- token leakage (logs, DB, exported files)
- an analysis run escaping read-only tool restrictions
- prompt injection from issue/PR content causing an unapproved GitHub action or file write
- unauthenticated access to the local daemon socket
