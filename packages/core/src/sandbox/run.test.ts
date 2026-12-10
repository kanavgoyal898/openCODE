import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../config.js';
import { hostExecutor } from '../pipeline/checks.js';
import { sandboxPolicy } from './policy.js';
import {
  assertSandboxReady,
  prepareSandbox,
  sandboxExecutor,
  sandboxRuntimeCli,
  SandboxUnavailableError,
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

describe('sandboxExecutor', () => {
  it('runs `srt --settings <private file> -c <command>` with the cache environment', async () => {
    // A stand-in for the runtime's CLI that echoes what it was given.
    const fake = join(base, 'fake-srt.mjs');
    writeFileSync(
      fake,
      'console.log(JSON.stringify({ argv: process.argv.slice(2), cache: process.env.npm_config_cache }))',
    );
    chmodSync(fake, 0o644);
    const p = policy();
    const r = await sandboxExecutor(p, fake)('npm test', {
      cwd: base,
      env: { PATH: process.env.PATH },
      timeoutMs: 30_000,
    });
    expect(r.exitCode).toBe(0);
    const seen = JSON.parse(r.output) as { argv: string[]; cache: string };
    expect(seen.argv).toEqual(['--settings', join(p.tmpDir, 'sandbox-settings.json'), '-c', 'npm test']);
    expect(seen.cache).toBe(join(p.cacheDir, 'npm'));
    const file = join(p.tmpDir, 'sandbox-settings.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      network: { allowedDomains: ['registry.npmjs.org'] },
      filesystem: { denyWrite: [join(p.allowWrite[0]!, '.git')] },
    });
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
