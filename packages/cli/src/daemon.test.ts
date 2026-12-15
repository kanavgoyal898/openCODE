import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonControl, DaemonControlError } from './daemon.js';
import { describeError } from './errors.js';

describe('DaemonControl.start', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('says plainly that a daemon which never answers did not start, and where its output is', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc-start-'));
    dirs.push(home);
    // Runs but never opens the socket; it exits by itself so the test leaves no process behind.
    const bin = join(home, 'silent-daemon.mjs');
    writeFileSync(bin, 'setTimeout(() => {}, 2000);\n');
    const control = new DaemonControl({
      client: 'test/0',
      env: { ...process.env, OPENCODE_HOME: home },
      daemonBin: bin,
      startTimeoutMs: 300,
    });
    const err = await control.start().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DaemonControlError);
    const msg = describeError(err);
    expect(msg).toBe(`The daemon did not start within 0.3s; see ${control.outFile}`);
  });
});
