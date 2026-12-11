import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../config.js';
import { prepareSandbox, probeSandbox, runFolderParent } from './run.js';

const base = mkdtempSync(join(tmpdir(), 'opencode-sbreal-'));

describe('runFolderParent', () => {
  it("keeps a short temp folder, and uses /tmp when the runtime's sockets wouldn't fit", () => {
    expect(runFolderParent('/tmp')).toBe('/tmp');
    expect(runFolderParent('/private/var/folders/02/wns0kgrd5ysgsd70vh6b_jfr0000gn/T')).toBe('/tmp');
  });
});

// The runtime puts its unix sockets in the run's temp folder, and a socket path can't be longer
// than about 104 bytes (macOS). A long TMPDIR (macOS's per-user one is 57 bytes) must not break
// every sandboxed command.
const canSandbox = (await probeSandbox()).ok;

describe.runIf(canSandbox)('prepareSandbox in the real sandbox', () => {
  it('runs commands when TMPDIR is long', async () => {
    const repoRoot = join(base, 'repos/o/long');
    const worktree = join(repoRoot, 'wt/impl-issue-3');
    mkdirSync(worktree, { recursive: true });
    const longTmp = join(base, 'a-temp-folder-whose-path-is-long-enough-to-overflow-a-socket-path');
    mkdirSync(longTmp);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = longTmp;
    let sb: ReturnType<typeof prepareSandbox> | undefined;
    try {
      sb = prepareSandbox({ config: defaultConfig() }, true, { worktree, repoRoot });
      const r = await sb.exec('echo ran', {
        cwd: worktree,
        env: { ...process.env, ...sb.env },
        timeoutMs: 60_000,
      });
      expect(r.output).toContain('ran');
      expect(r.exitCode).toBe(0);
    } finally {
      process.env.TMPDIR = previous;
      sb?.cleanup();
    }
  });
});
