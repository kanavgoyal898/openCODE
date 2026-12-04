# CLAUDE.md

All project instructions live in **AGENTS.md**, the single source of truth shared with other agents:

@AGENTS.md

## Claude Code–specific notes

- Use **plan mode** before any change that touches more than one package or alters the DB schema, RPC surface or safety rules (AGENTS.md §6).
- Use the `gh` CLI for all GitHub operations (PRs, issues, checks, rulesets). After pushing, watch CI with `gh pr checks --watch`.
- Before committing, run `npm run check` and review `git diff --staged`.
- When you change a convention, edit AGENTS.md, not this file, so every agent sees the change.
- The installed `claude` CLI supports `-p`, `--output-format json|stream-json`, `--json-schema`, `--resume <id>`, `--allowedTools`, `--append-system-prompt`, `--model`, `--permission-mode` and `--max-budget-usd`. Prefer `--json-schema` over parsing free text. Re-check `claude --help` when upgrading.
