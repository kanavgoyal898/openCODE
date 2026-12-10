import { join } from 'node:path';

/**
 * What a sandboxed run may do (ADR 0014): write only in its worktree, its git metadata, a package
 * cache and a temp folder; never read the user's credentials, openCODE's data or other
 * repositories; and reach only package registries. One policy, rendered for Claude Code's sandbox
 * (`--settings`) and for openCODE's own commands.
 */
export interface SandboxPolicy {
  /** Absolute paths the run may write. */
  allowWrite: string[];
  /** Absolute paths the run may never read... */
  denyRead: string[];
  /** ...except these, inside them (this repository's own folder). */
  allowRead: string[];
  /** Files Claude's file tools may never read (they don't go through the OS sandbox). */
  denyFileTools: string[];
  /** Hosts the run may reach; everything else is refused. */
  allowedDomains: string[];
  /** Where package managers keep their caches (written to the run's environment). */
  cacheDir: string;
  tmpDir: string;
}

/** Under the home folder: credentials and tokens of common tools, Claude Code's own included. */
export const SECRET_HOME_PATHS = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.config/gh',
  '.config/hub',
  '.config/glab-cli',
  '.config/gcloud',
  '.netrc',
  '.git-credentials',
  '.docker',
  '.kube',
  '.npmrc',
  '.pypirc',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.gem/credentials',
  '.terraform.d/credentials.tfrc.json',
  '.claude/.credentials.json',
  '.claude.json',
  'Library/Keychains',
];

/** openCODE's own data, which no run needs (the database, config, socket, logs, rendered output). */
const OPENCODE_DATA = [
  'opencode.db',
  'opencode.db-wal',
  'opencode.db-shm',
  'config.json',
  'opencode.sock',
  'logs',
  'out',
  'claude-usage.json',
];

export interface SandboxPlace {
  /** The run's worktree: `<repos>/<owner>/<name>/wt/<label>`. */
  worktree: string;
  /** This repository's folder, `<repos>/<owner>/<name>` (the bare mirror and its worktrees). */
  repoRoot: string;
  /** The bare mirror's git dir, `<repoRoot>/mirror.git`. */
  gitDir: string;
  /** A temp folder for this run. */
  tmpDir: string;
  home: string;
  opencodeHome: string;
}

export function sandboxPolicy(
  config: { allowedDomains: readonly string[] },
  at: SandboxPlace,
): SandboxPolicy {
  const label = at.worktree.split(/[\\/]/).pop()!;
  const cacheDir = join(at.repoRoot, 'cache');
  return {
    allowWrite: [
      at.worktree,
      // git in a linked worktree writes its index and HEAD here, and new objects to the store.
      // Refs stay read-only: openCODE commits the work itself, and other branches stay untouched.
      join(at.gitDir, 'worktrees', label),
      join(at.gitDir, 'objects'),
      cacheDir,
      at.tmpDir,
    ],
    denyRead: [...SECRET_HOME_PATHS.map((p) => join(at.home, p)), at.opencodeHome],
    allowRead: [at.repoRoot],
    denyFileTools: [
      ...SECRET_HOME_PATHS.map((p) => join(at.home, p)),
      ...OPENCODE_DATA.map((p) => join(at.opencodeHome, p)),
    ],
    allowedDomains: [...new Set(config.allowedDomains)],
    cacheDir,
    tmpDir: at.tmpDir,
  };
}

/**
 * Package managers write caches under the home folder, which a sandboxed run can't: point them at
 * this repository's cache (kept between runs, so installs are fast) and the run's temp folder.
 */
export function sandboxEnv(p: SandboxPolicy): Record<string, string> {
  const c = (sub: string) => join(p.cacheDir, sub);
  return {
    TMPDIR: p.tmpDir,
    XDG_CACHE_HOME: c('xdg'),
    npm_config_cache: c('npm'),
    YARN_CACHE_FOLDER: c('yarn'),
    PNPM_STORE_DIR: c('pnpm'),
    PIP_CACHE_DIR: c('pip'),
    UV_CACHE_DIR: c('uv'),
    GOMODCACHE: c('go/mod'),
    GOCACHE: c('go/build'),
    CARGO_HOME: c('cargo'),
    GRADLE_USER_HOME: c('gradle'),
    MAVEN_OPTS: `-Dmaven.repo.local=${c('m2')}`,
    BUNDLE_USER_HOME: c('bundle'),
    GEM_HOME: c('gem'),
  };
}

/**
 * `claude --settings` for an approved run. The sandbox covers Bash and everything it starts;
 * the file tools (Read, Edit, Write) don't go through it, so openCODE's data and the credentials are
 * denied to them as permission rules (`//` marks an absolute path there); `--restricted` already
 * keeps them in the worktree.
 */
export function claudeSandboxSettings(p: SandboxPolicy): Record<string, unknown> {
  return {
    sandbox: {
      enabled: true,
      // Refuse to run rather than run unsandboxed (openCODE checks availability first, too).
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: { allowWrite: p.allowWrite, denyRead: p.denyRead, allowRead: p.allowRead },
      network: { allowedDomains: p.allowedDomains },
    },
    permissions: {
      deny: p.denyFileTools.flatMap((d) => [`Read(/${d}/**)`, `Read(/${d})`]),
    },
  };
}

/** Settings for `@anthropic-ai/sandbox-runtime`, which runs openCODE's own commands (top-level keys). */
export function srtSettings(p: SandboxPolicy): Record<string, unknown> {
  return {
    network: { allowedDomains: p.allowedDomains, deniedDomains: [] },
    filesystem: { denyRead: p.denyRead, allowRead: p.allowRead, allowWrite: p.allowWrite, denyWrite: [] },
  };
}
