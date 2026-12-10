import { readdirSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

/** Package registries: what a sandboxed run may download dependencies from. */
export const DEFAULT_ALLOWED_DOMAINS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'rubygems.org',
  'repo.maven.apache.org',
  'repo1.maven.org',
  // Gradle: wrapper distributions, the plugin portal, and Google's Maven (Android).
  'services.gradle.org',
  'downloads.gradle.org',
  'plugins.gradle.org',
  'plugins-artifacts.gradle.org',
  'dl.google.com',
  'maven.google.com',
] as const;

/**
 * What a sandboxed run may do (ADR 0014): write only in its worktree (never its `.git`), a package
 * cache and a temp folder; never read the user's credentials, openCODE's data or other
 * repositories; and reach only package registries. One policy, rendered for Claude Code's sandbox
 * (`--settings`) and for openCODE's own commands.
 *
 * No git metadata is writable: openCODE runs git in the worktree afterwards, outside the sandbox,
 * so a run must not be able to redirect it (`.git`, the worktree's admin folder) or touch the
 * shared object store. Claude is told not to commit; `git status` and `git diff` still work.
 */
export interface SandboxPolicy {
  /** Absolute paths the run may write... */
  allowWrite: string[];
  /** ...except these, inside them (the worktree's `.git`). */
  denyWrite: string[];
  /** Absolute paths the run may never read... */
  denyRead: string[];
  /** ...except these, inside them (this repository's own folder). */
  allowRead: string[];
  /** Paths Claude's file tools may never read or change (they don't go through the OS sandbox). */
  denyFileTools: string[];
  /** Paths Claude's file tools may read but never change (the worktree's `.git`). */
  denyFileToolWrites: string[];
  /** Hosts the run may reach; everything else is refused. */
  allowedDomains: string[];
  /** Where package managers keep their caches (written to the run's environment). */
  cacheDir: string;
  /**
   * Where openCODE's own sandbox settings live: created fresh (mkdtemp, 0700) for each run, and
   * write-denied. Set by `prepareSandbox`.
   */
  settingsDir?: string;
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
  '.config/git/credentials',
  '.docker',
  '.kube',
  '.npmrc',
  '.yarnrc.yml', // npmAuthToken
  '.local/share/gem/credentials',
  '.m2/settings.xml',
  '.m2/settings-security.xml',
  '.gradle/gradle.properties',
  '.config/pip/pip.conf',
  '.pip/pip.conf',
  '.bundle/config',
  '.composer/auth.json',
  '.config/composer/auth.json',
  '.nuget/NuGet/NuGet.Config',
  '.vault-token',
  '.password-store',
  '.local/share/keyrings',
  '.oci',
  '.config/doctl',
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
  /** A temp folder for this run. */
  tmpDir: string;
  home: string;
  opencodeHome: string;
  /** Other repositories' folders (default: listed from `OPENCODE_HOME/repos`). */
  otherRepos?: string[];
  /** For tools' own config locations (XDG_CONFIG_HOME, GH_CONFIG_DIR, DOCKER_CONFIG, …). */
  env?: NodeJS.ProcessEnv;
}

/** Credentials where the environment moved them: the same tools, configured elsewhere. */
function secretEnvPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const out: string[] = [];
  const data = env.XDG_DATA_HOME?.trim();
  if (data) out.push(join(data, 'gem', 'credentials'), join(data, 'keyrings'));
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg)
    out.push(
      join(xdg, 'gh'),
      join(xdg, 'hub'),
      join(xdg, 'glab-cli'),
      join(xdg, 'gcloud'),
      join(xdg, 'git', 'credentials'),
      join(xdg, 'pip', 'pip.conf'),
      join(xdg, 'composer', 'auth.json'),
      join(xdg, 'doctl'),
    );
  for (const k of [
    'GH_CONFIG_DIR',
    'CLOUDSDK_CONFIG',
    'DOCKER_CONFIG',
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_CONFIG_FILE',
    'AZURE_CONFIG_DIR',
    'GNUPGHOME',
    'NPM_CONFIG_USERCONFIG',
    'npm_config_userconfig',
    'PIP_CONFIG_FILE',
    'BUNDLE_USER_CONFIG',
    'CLAUDE_CONFIG_DIR',
    'VAULT_CONFIG_PATH',
  ]) {
    const v = env[k]?.trim();
    if (v) out.push(v);
  }
  const cargo = env.CARGO_HOME?.trim();
  if (cargo) out.push(join(cargo, 'credentials'), join(cargo, 'credentials.toml'));
  const gradle = env.GRADLE_USER_HOME?.trim();
  if (gradle) out.push(join(gradle, 'gradle.properties'));
  // KUBECONFIG is a list of files.
  for (const f of (env.KUBECONFIG ?? '').split(delimiter)) if (f.trim()) out.push(f.trim());
  // Service units don't expand `~`; a relative value is relative to the daemon's folder.
  return out.map((p) => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : resolve(p)));
}

/**
 * Every other repository's folder under `OPENCODE_HOME/repos`: other owners whole, and this
 * owner's other repositories. Bash can't read them (all of `OPENCODE_HOME` is denied but this
 * repository); this keeps Claude's file tools out too.
 */
export function otherRepoRoots(opencodeHome: string, repoRoot: string): string[] {
  const repos = join(opencodeHome, 'repos');
  const ownerDir = dirname(repoRoot);
  const list = (d: string) => {
    try {
      return readdirSync(d).map((n) => join(d, n));
    } catch {
      return [];
    }
  };
  return [...list(repos).filter((d) => d !== ownerDir), ...list(ownerDir).filter((d) => d !== repoRoot)];
}

export function sandboxPolicy(
  config: { allowedDomains: readonly string[] },
  at: SandboxPlace,
): SandboxPolicy {
  const cacheDir = join(at.repoRoot, 'cache');
  const secrets = [
    ...new Set([...SECRET_HOME_PATHS.map((p) => join(at.home, p)), ...secretEnvPaths(at.env ?? {}, at.home)]),
  ];
  const dotGit = join(at.worktree, '.git');
  return {
    allowWrite: [at.worktree, cacheDir, at.tmpDir],
    denyWrite: [dotGit],
    denyRead: [...secrets, at.opencodeHome],
    allowRead: [at.repoRoot],
    denyFileTools: [
      ...secrets,
      ...OPENCODE_DATA.map((p) => join(at.opencodeHome, p)),
      ...(at.otherRepos ?? otherRepoRoots(at.opencodeHome, at.repoRoot)),
    ],
    // Bash can't write any git metadata (above); neither can the file tools.
    denyFileToolWrites: [dotGit, join(at.repoRoot, 'mirror.git')],
    allowedDomains: [...new Set(config.allowedDomains)],
    cacheDir,
    tmpDir: at.tmpDir,
  };
}

/**
 * Package managers write caches under the home folder, which a sandboxed run can't: point them at
 * this repository's cache (kept between runs, so installs are fast) and the run's temp folder.
 */
export function sandboxEnv(p: SandboxPolicy, base: NodeJS.ProcessEnv = {}): Record<string, string> {
  const c = (sub: string) => join(p.cacheDir, sub);
  return {
    TMPDIR: p.tmpDir,
    XDG_CACHE_HOME: c('xdg'),
    npm_config_cache: c('npm'),
    YARN_CACHE_FOLDER: c('yarn'),
    PNPM_STORE_DIR: c('pnpm'),
    npm_config_store_dir: c('pnpm'), // what pnpm reads, as its store-dir setting
    PIP_CACHE_DIR: c('pip'),
    UV_CACHE_DIR: c('uv'),
    GOMODCACHE: c('go/mod'),
    GOCACHE: c('go/build'),
    CARGO_HOME: c('cargo'),
    GRADLE_USER_HOME: c('gradle'),
    // Added to the user's own options, never replacing them.
    MAVEN_OPTS: [base.MAVEN_OPTS?.trim(), `-Dmaven.repo.local=${c('m2')}`].filter(Boolean).join(' '),
    BUNDLE_USER_HOME: c('bundle'),
    GEM_HOME: c('gem'),
  };
}

/**
 * `claude --settings` for an approved run. The sandbox covers Bash and everything it starts;
 * the file tools (Read, Edit, Write) don't go through it, so the credentials and openCODE's data are
 * denied to them as permission rules, and the worktree's `.git` can't be changed with them either.
 * `--restricted` already keeps them in the worktree.
 */
export function claudeSandboxSettings(p: SandboxPolicy): Record<string, unknown> {
  return {
    sandbox: {
      enabled: true,
      // Refuse to run rather than run unsandboxed (openCODE checks availability first, too).
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        allowWrite: p.allowWrite,
        denyWrite: p.denyWrite,
        denyRead: p.denyRead,
        allowRead: p.allowRead,
      },
      network: { allowedDomains: p.allowedDomains },
    },
    permissions: {
      deny: [
        ...p.denyFileTools.flatMap((d) => fileRules(['Read', 'Edit', 'Write'], d)),
        ...p.denyFileToolWrites.flatMap((d) => fileRules(['Edit', 'Write'], d)),
      ],
    },
  };
}

/** Permission rules for a path and everything under it (`//` marks an absolute path). */
const fileRules = (tools: string[], path: string) =>
  tools.flatMap((t) => [`${t}(/${path})`, `${t}(/${path}/**)`]);

/** Settings for `@anthropic-ai/sandbox-runtime`, which runs openCODE's own commands (top-level keys). */
export function srtSettings(p: SandboxPolicy): Record<string, unknown> {
  return {
    network: { allowedDomains: p.allowedDomains, deniedDomains: [] },
    filesystem: {
      denyRead: p.denyRead,
      allowRead: p.allowRead,
      allowWrite: p.allowWrite,
      denyWrite: p.denyWrite,
    },
  };
}
