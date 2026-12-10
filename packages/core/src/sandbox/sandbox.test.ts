import { describe, expect, it } from 'vitest';
import { buildClaudeArgs } from '../claude/runner.js';
import { ConfigSchema, DEFAULT_ALLOWED_DOMAINS } from '../config.js';
import { sandboxAvailability } from './detect.js';
import { claudeSandboxSettings, sandboxEnv, sandboxPolicy, srtSettings } from './policy.js';

// The real layout: worktrees live inside openCODE's home.
const where = {
  worktree: '/home/u/.opencode/repos/o/r/wt/impl-issue-1',
  repoRoot: '/home/u/.opencode/repos/o/r',
  gitDir: '/home/u/.opencode/repos/o/r/mirror.git',
  tmpDir: '/tmp/oc-run',
  home: '/home/u',
  opencodeHome: '/home/u/.opencode',
};

describe('sandbox policy', () => {
  it("keeps the run's own repository usable, and everything else of openCODE's and the user's secrets out", () => {
    const p = sandboxPolicy({ allowedDomains: ['registry.npmjs.org', 'registry.npmjs.org'] }, where);
    expect(p.allowWrite).toEqual([
      '/home/u/.opencode/repos/o/r/wt/impl-issue-1',
      '/home/u/.opencode/repos/o/r/mirror.git/worktrees/impl-issue-1', // git index and HEAD
      '/home/u/.opencode/repos/o/r/mirror.git/objects',
      '/home/u/.opencode/repos/o/r/cache',
      '/tmp/oc-run',
    ]);
    expect(p.allowWrite).not.toContain('/home/u/.opencode/repos/o/r/mirror.git'); // refs stay read-only
    expect(p.denyRead).toEqual(
      expect.arrayContaining([
        '/home/u/.ssh',
        '/home/u/.config/gh',
        '/home/u/.claude/.credentials.json',
        '/home/u/.opencode',
      ]),
    );
    // The worktree is inside the denied home: this repository's folder is readable again.
    expect(p.allowRead).toEqual(['/home/u/.opencode/repos/o/r']);
    // The file tools can't carve out an exception, so they are denied openCODE's data files only.
    expect(p.denyFileTools).toEqual(
      expect.arrayContaining(['/home/u/.opencode/opencode.db', '/home/u/.opencode/config.json']),
    );
    expect(p.denyFileTools.some((d) => where.worktree.startsWith(d))).toBe(false);
    expect(p.allowedDomains).toEqual(['registry.npmjs.org']);
  });

  it("points package managers' caches at the repository's cache and the run's temp folder", () => {
    const env = sandboxEnv(sandboxPolicy({ allowedDomains: [] }, where));
    expect(env).toMatchObject({
      TMPDIR: '/tmp/oc-run',
      npm_config_cache: '/home/u/.opencode/repos/o/r/cache/npm',
      PIP_CACHE_DIR: '/home/u/.opencode/repos/o/r/cache/pip',
      GOMODCACHE: '/home/u/.opencode/repos/o/r/cache/go/mod',
      CARGO_HOME: '/home/u/.opencode/repos/o/r/cache/cargo',
    });
    expect(
      Object.values(env).every((v) => v.includes('/home/u/.opencode/repos/o/r/cache') || v === '/tmp/oc-run'),
    ).toBe(true);
  });

  it("renders Claude Code's settings: no unsandboxed fallback, and the same paths denied to the file tools", () => {
    const s = claudeSandboxSettings(sandboxPolicy({ allowedDomains: ['pypi.org'] }, where)) as {
      sandbox: Record<string, unknown> & {
        filesystem: { denyRead: string[] };
        network: { allowedDomains: string[] };
      };
      permissions: { deny: string[] };
    };
    expect(s.sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
    });
    expect(s.sandbox.network.allowedDomains).toEqual(['pypi.org']);
    expect(s.sandbox.filesystem.denyRead).toContain('/home/u/.ssh');
    expect(s.permissions.deny).toEqual(
      expect.arrayContaining(['Read(//home/u/.ssh/**)', 'Read(//home/u/.ssh)']),
    );
  });

  it("renders the same policy for openCODE's own commands", () => {
    const s = srtSettings(sandboxPolicy({ allowedDomains: ['crates.io'] }, where));
    expect(s).toMatchObject({
      network: { allowedDomains: ['crates.io'] },
      filesystem: {
        allowRead: ['/home/u/.opencode/repos/o/r'],
        denyRead: expect.arrayContaining(['/home/u/.opencode']),
      },
    });
  });

  it('is passed to Claude only for approved runs', () => {
    const sandbox = sandboxPolicy({ allowedDomains: [] }, where);
    const impl = buildClaudeArgs({ model: 'sonnet', mode: 'implement', sandbox });
    const i = impl.indexOf('--settings');
    expect(i).toBeGreaterThan(0);
    expect(JSON.parse(impl[i + 1]!)).toMatchObject({ sandbox: { enabled: true } });
    // Before the variadic tool flags, which would swallow it.
    expect(i).toBeLessThan(impl.indexOf('--tools'));
    expect(buildClaudeArgs({ model: 'haiku', sandbox })).not.toContain('--settings');
    expect(buildClaudeArgs({ model: 'sonnet', mode: 'implement' })).not.toContain('--settings');
  });
});

describe('sandbox availability', () => {
  it('uses Seatbelt on macOS, needs bubblewrap and socat on Linux, and refuses elsewhere', () => {
    expect(sandboxAvailability('darwin', (b) => b === '/usr/bin/sandbox-exec')).toEqual({ ok: true });
    expect(sandboxAvailability('linux', () => true)).toEqual({ ok: true });
    const linux = sandboxAvailability('linux', (b) => b === 'socat');
    expect(linux).toMatchObject({ ok: false, reason: 'bwrap not found' });
    expect(linux.ok === false && linux.fix).toContain('apt-get install bubblewrap socat');
    const win = sandboxAvailability('win32', () => true);
    expect(win.ok === false && win.fix).toContain('sandbox.enabled off');
  });
});

describe('sandbox config', () => {
  it('is on by default with the package registries, and accepts on and off', () => {
    const c = ConfigSchema.parse({});
    expect(c.sandbox).toEqual({ enabled: true, allowedDomains: [...DEFAULT_ALLOWED_DOMAINS] });
    expect(ConfigSchema.parse({ sandbox: { enabled: 'off' } }).sandbox.enabled).toBe(false);
    expect(ConfigSchema.parse({ sandbox: { enabled: 'on' } }).sandbox.enabled).toBe(true);
    expect(ConfigSchema.safeParse({ sandbox: { allowedDomains: ['https://x.org/path'] } }).success).toBe(
      false,
    );
    expect(
      ConfigSchema.parse({ sandbox: { allowedDomains: ['*.example.org'] } }).sandbox.allowedDomains,
    ).toEqual(['*.example.org']);
  });
});
