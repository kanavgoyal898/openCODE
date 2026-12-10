import { join } from 'node:path';

/**
 * What a sandboxed run may do (ADR 0014): write only in its worktree and a temp folder, never read
 * the user's credentials or openCODE's own data, and reach only package registries. One policy,
 * rendered for Claude Code's sandbox (`--settings`) and for openCODE's own commands.
 */
export interface SandboxPolicy {
  /** Absolute paths the run may write (the worktree and a temp folder). */
  allowWrite: string[];
  /** Absolute paths the run may never read. */
  denyRead: string[];
  /** Hosts the run may reach; everything else is refused. */
  allowedDomains: string[];
}

/** Under the home folder: credentials and tokens of common tools. */
const SECRET_HOME_PATHS = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.config/gh',
  '.config/gcloud',
  '.netrc',
  '.git-credentials',
  '.docker',
  '.kube',
  '.npmrc',
  '.pypirc',
  '.cargo/credentials.toml',
  '.gem/credentials',
  'Library/Keychains',
];

export function sandboxPolicy(
  config: { allowedDomains: readonly string[] },
  where: { worktree: string; tmpDir: string; home: string; opencodeHome: string },
): SandboxPolicy {
  return {
    allowWrite: [where.worktree, where.tmpDir],
    denyRead: [...SECRET_HOME_PATHS.map((p) => join(where.home, p)), where.opencodeHome],
    allowedDomains: [...new Set(config.allowedDomains)],
  };
}

/**
 * `claude --settings` for an approved run. The sandbox covers Bash and everything it starts;
 * the file tools (Read, Edit, Write) don't go through it, so the same paths are denied to them as
 * permission rules (`//` marks an absolute path there).
 */
export function claudeSandboxSettings(p: SandboxPolicy): Record<string, unknown> {
  return {
    sandbox: {
      enabled: true,
      // Refuse to run rather than run unsandboxed (openCODE checks availability first, too).
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: { allowWrite: p.allowWrite, denyRead: p.denyRead },
      network: { allowedDomains: p.allowedDomains },
    },
    permissions: {
      deny: p.denyRead.flatMap((d) => [`Read(/${d}/**)`, `Read(/${d})`]),
    },
  };
}

/** Settings for `@anthropic-ai/sandbox-runtime`, which runs openCODE's own commands (top-level keys). */
export function srtSettings(p: SandboxPolicy): Record<string, unknown> {
  return {
    network: { allowedDomains: p.allowedDomains, deniedDomains: [] },
    filesystem: { denyRead: p.denyRead, allowWrite: p.allowWrite, denyWrite: [] },
  };
}
