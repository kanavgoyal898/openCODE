import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildClaudeArgs } from '../claude/runner.js';
import { sandboxAvailability } from './detect.js';
import { claudeSandboxSettings, otherRepoRoots, sandboxEnv, sandboxPolicy, srtSettings } from './policy.js';

// The real layout: worktrees live inside openCODE's home.
const where = {
  worktree: '/home/u/.opencode/repos/o/r/wt/impl-issue-1',
  repoRoot: '/home/u/.opencode/repos/o/r',
  tmpDir: '/tmp/oc-run',
  home: '/home/u',
  opencodeHome: '/home/u/.opencode',
};

describe('other repositories', () => {
  it("are denied to Claude's file tools, never this repository's own folder", () => {
    const home = mkdtempSync(join(tmpdir(), 'opencode-repos-'));
    for (const d of ['o/r/wt', 'o/other', 'x/y']) mkdirSync(join(home, 'repos', d), { recursive: true });
    const own = join(home, 'repos/o/r');
    expect(otherRepoRoots(home, own).sort()).toEqual([join(home, 'repos/o/other'), join(home, 'repos/x')]);
    const p = sandboxPolicy(
      { allowedDomains: [] },
      { worktree: join(own, 'wt/impl-issue-1'), repoRoot: own, tmpDir: '/t', home: '/h', opencodeHome: home },
    );
    expect(p.denyFileTools).toEqual(
      expect.arrayContaining([join(home, 'repos/o/other'), join(home, 'repos/x')]),
    );
    expect(p.denyFileTools.some((d) => own.startsWith(d))).toBe(false);
  });
});

describe('sandboxPolicy secrets moved by the environment', () => {
  it("denies the credentials where XDG and the tools' own variables put them", () => {
    const p = sandboxPolicy(
      { allowedDomains: [] },
      {
        worktree: '/h/.opencode/repos/o/r/wt/x',
        repoRoot: '/h/.opencode/repos/o/r',
        tmpDir: '/t',
        home: '/h',
        opencodeHome: '/h/.opencode',
        env: {
          XDG_CONFIG_HOME: '/h/.xdg',
          XDG_DATA_HOME: '/h/.xdgdata',
          GH_CONFIG_DIR: '/h/ghc',
          DOCKER_CONFIG: '/h/dk',
          KUBECONFIG: '/h/k1:/h/k2',
          CLOUDSDK_CONFIG: '~/gc',
          GNUPGHOME: 'rel/gpg',
        },
      },
    );
    for (const d of [
      '/h/.xdg/gh',
      '/h/.xdg/git/credentials',
      '/h/ghc',
      '/h/dk',
      '/h/k1',
      '/h/k2',
      '/h/.config/git/credentials',
      '/h/.yarnrc.yml',
      '/h/.m2/settings.xml',
      '/h/.xdgdata/gem/credentials',
    ]) {
      expect(p.denyRead).toContain(d);
      expect(p.denyFileTools).toContain(d);
    }
    // `~` is expanded, and a relative value is taken from the daemon's folder.
    expect(p.denyRead).toContain('/h/gc');
    expect(p.denyRead).toContain(join(process.cwd(), 'rel/gpg'));
  });
});

describe('sandbox policy', () => {
  it("keeps the run's own repository usable, and everything else of openCODE's and the user's secrets out", () => {
    const p = sandboxPolicy({ allowedDomains: ['registry.npmjs.org', 'registry.npmjs.org'] }, where);
    expect(p.allowWrite).toEqual([
      '/home/u/.opencode/repos/o/r/wt/impl-issue-1',
      '/home/u/.opencode/repos/o/r/cache',
      '/tmp/oc-run',
    ]);
    // No git metadata: openCODE runs git there afterwards, outside the sandbox.
    expect(p.denyWrite).toEqual(['/home/u/.opencode/repos/o/r/wt/impl-issue-1/.git']);
    expect(p.denyFileToolWrites).toEqual([
      '/home/u/.opencode/repos/o/r/wt/impl-issue-1/.git',
      '/home/u/.opencode/repos/o/r/mirror.git',
    ]);
    expect(p.allowWrite.some((w) => w.includes('mirror.git'))).toBe(false);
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
      npm_config_store_dir: '/home/u/.opencode/repos/o/r/cache/pnpm',
    });
    expect(
      Object.values(env).every((v) => v.includes('/home/u/.opencode/repos/o/r/cache') || v === '/tmp/oc-run'),
    ).toBe(true);
  });

  it("adds to the user's MAVEN_OPTS instead of replacing them", () => {
    const env = sandboxEnv(sandboxPolicy({ allowedDomains: [] }, where), { MAVEN_OPTS: '-Xmx2g' });
    expect(env.MAVEN_OPTS).toBe('-Xmx2g -Dmaven.repo.local=/home/u/.opencode/repos/o/r/cache/m2');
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
  it('uses Seatbelt on macOS, needs bubblewrap, socat and ripgrep on Linux, and refuses elsewhere', () => {
    expect(sandboxAvailability('darwin', (b) => b === '/usr/bin/sandbox-exec')).toEqual({ ok: true });
    expect(sandboxAvailability('linux', () => true)).toEqual({ ok: true });
    const linux = sandboxAvailability('linux', (b) => b === 'socat');
    expect(linux).toMatchObject({ ok: false, reason: 'bwrap, rg not found' });
    expect(linux.ok === false && linux.fix).toContain('apt-get install bubblewrap socat ripgrep');
    const win = sandboxAvailability('win32', () => true);
    expect(win.ok === false && win.fix).toContain('sandbox.enabled off');
  });
});
