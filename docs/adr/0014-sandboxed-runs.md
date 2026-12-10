# 14. Approved runs execute in an OS sandbox

- Status: accepted (extends [ADR 0004](0004-implementation-runs-follow-the-approved-plan.md), [ADR 0006](0006-verified-checks-and-fix-rounds.md) and [ADR 0007](0007-approved-reproduction-runs.md))
- Date: 2026-12-10

## Context

Implementation and reproduction runs, and openCODE's own runs of a repository's checks, execute that repository's code as the user, on the user's machine. Until now two things protected the user: a credential-free environment (`implementRunEnv`: no GitHub token, git credential helper, ssh agent or gh login), and tool denials such as `Bash(curl:*)`. The denials match command prefixes and are easy to get around, so ADR 0007 called them "defence in depth, not a sandbox". A malicious test or install script, or a plan followed badly, could read `~/.ssh` or `~/.aws`, write anywhere in the home folder, and send data to any host.

## Decision

- **Approved runs are sandboxed by default** (`sandbox.enabled`, default on). The sandbox is the OS's own: Seatbelt on macOS, bubblewrap with socat and ripgrep on Linux.
  - Claude's Bash (and everything it starts) runs under Claude Code's sandbox, passed per run as `claude -p --settings`, with no unsandboxed fallback (`failIfUnavailable`, `allowUnsandboxedCommands: false`).
  - openCODE's own commands (checks, re-running a reproduction's command, the setup step) run under the same policy through `@anthropic-ai/sandbox-runtime`.
- **One policy** (`sandboxPolicy`), rendered for both:
  - **writes** only in the run's worktree, a per-repository package cache (`<repo>/cache`, which the run's environment points npm, pip, Go, Cargo, Gradle, Maven and gems at) and a temp folder;
  - **no git metadata**: the worktree's `.git`, its admin folder and the mirror's objects and refs are read-only, so a run can't redirect the git openCODE runs there afterwards or poison the shared mirror. Claude is told not to commit, and `git status` and `git diff` still work;
  - **reads** denied to the user's credentials (Claude Code's own included: `~/.ssh`, `~/.aws`, `~/.azure`, `~/.gnupg`, `~/.config/gh`, `~/.config/gcloud`, `~/.netrc`, `~/.git-credentials`, `~/.docker`, `~/.kube`, `~/.npmrc`, `~/.pypirc`, cargo and gem credentials, the macOS keychains) and to openCODE's own data (`OPENCODE_HOME`), except this repository's folder, where the worktree and its mirror live;
  - **network** only to package registries (`sandbox.allowedDomains`, default npm, Yarn, PyPI, crates.io, the Go proxy, RubyGems and Maven Central), so dependencies can install but nothing else is reachable, GitHub included.
- Claude's file tools (Read, Edit, Write) don't go through the OS sandbox. The credentials, openCODE's data files and every other repository's folder are denied to all three as permission rules, the worktree's `.git` to Edit and Write, and `--restricted` already confines them to the worktree.
- **openCODE's own git never trusts a worktree.** Before running git in one, it checks that `.git` is a plain file pointing at an admin folder of that repository's mirror whose own pointer leads back; a tampered worktree is refused, and recreated for the next run. git there runs with hooks and fsmonitor turned off.
- The default domains include Gradle's distribution and plugin hosts and Google's Maven. A Gradle wrapper whose distribution redirects elsewhere (for example to GitHub) needs that host added to `sandbox.allowedDomains`.
- The package cache is per repository and kept between runs, so one run can leave files there that a later run of the same repository uses. That gives nothing new: every later run executes that same repository's code under the same sandbox, and nothing is shared across repositories.
- Registry and publishing credential files are denied too (`.npmrc`, `.yarnrc.yml`, `.pypirc`, pip, Maven and Gradle settings, gem, bundler, Composer and NuGet credentials), because the registries are reachable. A build that needs one of them (a private registry's token) fails in the sandbox: put the token in the repository's own config, or turn the sandbox off for it.
- openCODE's own git never commits a nested repository a run created (its `.git` is removed, repeatedly for one inside another, and its files committed as ordinary files), never moves a tracked submodule's pointer (a run can't legitimately: submodules aren't checked out in its worktree), never runs inside a submodule, and removes nested repositories when it resets a worktree. A tampered worktree is deleted rather than handed to `git worktree remove`.
- Credentials are also denied where the environment moved them (`XDG_CONFIG_HOME`, `GH_CONFIG_DIR`, `CLOUDSDK_CONFIG`, `DOCKER_CONFIG`, `KUBECONFIG`, the AWS and npm config variables, `GNUPGHOME`), as read by the daemon when the run starts (`~` expanded, relative values taken from the daemon's folder).
- Sandboxed runs need Claude Code 2.1.341 or later, the version these settings were checked on: an older CLI could ignore settings it doesn't know, so the runner checks the version before every sandboxed run.
- **A machine that can't sandbox refuses the run**, before any Claude spend, with the fix (Linux: install bubblewrap, socat and ripgrep). Running without the sandbox takes an explicit `opencode config set sandbox.enabled off`, and the confirmation then says the repository's code runs as the user.
- Analysis runs are unchanged: they have no writes and no Bash beyond `git log` and `git diff` (ADR 0003).

Checked on macOS with Claude Code 2.1.341 and sandbox-runtime 0.0.83 before deciding: Bash and the Read tool could not read a denied path, `~/.config/gh` was hidden, writes in the home folder and to `.git` failed, the worktree, cache and temp folder were writable, `npm install` worked through the cache, `git status` and `git diff` worked, another repository's folder and openCODE's database were unreadable, a registry answered and any other host was refused by the sandbox's proxy.

## Consequences

- `@anthropic-ai/sandbox-runtime` is pinned (0.0.83). Every published version depends on zod 3, which has a memory-exhaustion advisory for oversized constrained collections (GHSA-mrhx-c7xc-m3w5), so `npm audit` reports it. It isn't reachable here: the runtime validates only the settings file openCODE writes, never repository or GitHub input. Upgrade once a version ships zod 4.
- A malicious repository can no longer read the user's credentials, write outside its worktree, or send data anywhere but a package registry from an approved run. The credential-free environment and the tool denials stay, as further layers.
- Package registries are reachable, so a run could still publish to one if it had a registry token. Registry token files (`~/.npmrc`, `~/.pypirc`, cargo and gem credentials) are therefore unreadable, and tokens in environment variables are the user's to keep out of the daemon's environment.
- Linux users need bubblewrap, socat and ripgrep. Windows has no sandbox (use WSL2) and needs `sandbox.enabled off`.
- `@anthropic-ai/sandbox-runtime` is a beta and its settings format may change: it is pinned, and the release smoke test covers it.
- Repositories whose builds need other hosts (a private registry, downloads during the build) need those hosts added to `sandbox.allowedDomains`.
- Containers (Docker, Podman) would isolate more, the kernel aside, but need an image per toolchain and are slower. They stay a possible later mode, not part of this decision.
