import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../config.js';
import { hostExecutor } from '../pipeline/checks.js';
import { claudeSandboxSettings, sandboxPolicy } from './policy.js';
import {
  assertSandboxReady,
  prepareSandbox,
  sandboxExecutor,
  sandboxRuntimeCli,
  SandboxUnavailableError,
  probeSandbox,
} from './run.js';

const base = mkdtempSync(join(tmpdir(), 'opencode-sbrun-'));
const policy = () =>
  sandboxPolicy(
    { allowedDomains: ['registry.npmjs.org'] },
    {
      worktree: join(base, 'repos/o/r/wt/impl-issue-1'),
      repoRoot: join(base, 'repos/o/r'),
      tmpDir: mkdtempSync(join(base, 'run-')),
      home: join(base, 'home'),
      opencodeHome: base,
    },
  );
const withSettings = () => ({ ...policy(), settingsDir: mkdtempSync(join(base, 'srt-')) });

describe('sandboxExecutor', () => {
  // A stand-in for the runtime's CLI: records its argv, runs the script, and (like srt) exits 0
  // when the script's shell was killed by a signal.
  const fake = join(base, 'fake-srt.mjs');
  writeFileSync(
    fake,
    `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.FAKE_ARGV, JSON.stringify({ argv: process.argv.slice(2), cache: process.env.npm_config_cache }));
const r = spawnSync('sh', ['-c', process.argv[5]], { stdio: 'inherit' });
process.exit(r.signal ? 0 : r.status);`,
  );
  chmodSync(fake, 0o644);
  const runIt = async (command: string) => {
    const p = withSettings();
    const argvFile = join(base, `argv-${Math.random()}`);
    const r = await sandboxExecutor(p, fake)(command, {
      cwd: base,
      env: { PATH: process.env.PATH, FAKE_ARGV: argvFile },
      timeoutMs: 30_000,
    });
    return { p, r, seen: JSON.parse(readFileSync(argvFile, 'utf8')) as { argv: string[]; cache: string } };
  };

  it("runs `srt --settings <file> -c <command>` with the settings out of the command's reach", async () => {
    const { p, r, seen } = await runIt('echo hi');
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('hi');
    const file = join(p.settingsDir!, 'sandbox-settings.json');
    expect(seen.argv.slice(0, 3)).toEqual(['--settings', file, '-c']);
    expect(seen.argv[3]).toContain('"$OPENCODE_COMMAND"'); // the command itself goes in the environment
    expect(seen.cache).toBe(join(p.cacheDir, 'npm'));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const rendered = JSON.parse(readFileSync(file, 'utf8')) as {
      network: unknown;
      filesystem: { allowWrite: string[]; denyWrite: string[] };
    };
    expect(rendered).toMatchObject({ network: { allowedDomains: ['registry.npmjs.org'] } });
    expect(rendered.filesystem.denyWrite).toContain(p.settingsDir!);
    expect(rendered.filesystem.allowWrite.some((w) => file.startsWith(w + '/'))).toBe(false);
  });

  it("reports the command's real status: never a pass when it was killed", async () => {
    expect((await runIt('exit 3')).r.exitCode).toBe(3);
    expect((await runIt('true')).r.exitCode).toBe(0);
    expect((await runIt('sh -c "kill -TERM \\$\\$"')).r.exitCode).toBe(143);
    // A command that execs, or sets its own EXIT trap, still reports its status.
    expect((await runIt('exec true')).r.exitCode).toBe(0);
    expect((await runIt("trap 'echo bye' EXIT; exit 0")).r.exitCode).toBe(0);
    // The wrapper itself killed: srt says 0, openCODE says it didn't finish.
    expect((await runIt('kill -TERM $PPID')).r.exitCode).toBeNull();
  });

  it('finds the pinned runtime', () => {
    expect(sandboxRuntimeCli()).toMatch(/sandbox-runtime[\\/]dist[\\/]cli\.js$/);
  });
});

describe('assertSandboxReady and prepareSandbox', () => {
  it('refuses with the reason and the fix, skips the probe when off, and uses the host when off', async () => {
    const config = defaultConfig();
    await expect(
      assertSandboxReady({
        config,
        sandboxCheck: async () => ({ ok: false, reason: 'no bwrap', fix: 'install it' }),
      }),
    ).rejects.toThrow(SandboxUnavailableError);
    expect(await assertSandboxReady({ config, sandboxCheck: async () => ({ ok: true }) })).toBe(true);
    const probe = vi.fn(async () => ({ ok: true as const }));
    const off = { ...config, sandbox: { ...config.sandbox, enabled: false } };
    expect(await assertSandboxReady({ config: off, sandboxCheck: probe })).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    const sb = prepareSandbox({ config: off }, false, { worktree: base, repoRoot: base });
    expect(sb.policy).toBeUndefined();
    expect(sb.exec).toBe(hostExecutor);
    expect(sb.env).toEqual({});
  });
});

describe('prepareSandbox', () => {
  it("keeps the runtime's settings out of reach of Claude's run too", () => {
    const repoRoot = join(base, 'repos/o/p');
    const worktree = join(repoRoot, 'wt/impl-issue-2');
    mkdirSync(worktree, { recursive: true });
    const sb = prepareSandbox({ config: defaultConfig(), sandboxExec: () => hostExecutor }, true, {
      worktree,
      repoRoot,
    });
    try {
      const dir = sb.policy!.settingsDir!;
      expect(sb.policy!.denyWrite).toContain(dir);
      const claude = claudeSandboxSettings(sb.policy!) as {
        sandbox: { filesystem: { denyWrite: string[] } };
        permissions: { deny: string[] };
      };
      expect(claude.sandbox.filesystem.denyWrite).toContain(dir);
      expect(claude.permissions.deny).toContain(`Write(/${dir})`);
    } finally {
      sb.cleanup();
    }
  });
});

describe('probeSandbox', () => {
  it('starts the runtime once: a failure says why, a success is remembered', async () => {
    const failing = join(base, 'fail-srt.mjs');
    writeFileSync(failing, "console.error('bwrap: setting up uid map: Permission denied'); process.exit(1);");
    const r = await probeSandbox(failing);
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('uid map: Permission denied') });
    const fine = join(base, 'ok-srt.mjs');
    writeFileSync(fine, "if (process.argv.at(-1) !== 'true') process.exit(2);");
    expect(await probeSandbox(fine)).toEqual({ ok: true });
    expect(await probeSandbox(failing)).toEqual({ ok: true }); // remembered
  });
});
