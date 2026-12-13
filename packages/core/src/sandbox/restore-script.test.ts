import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isOwnRestoreCommand, RESTORE_SCRIPT_NAME, restoreCommand } from './restore-script.js';

const saved = process.env.TMPDIR;
afterEach(() => {
  if (saved === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved;
});

describe('isOwnRestoreCommand', () => {
  it("matches exactly openCODE's own runs, read against the temp folder of now", () => {
    // Set after the module loaded, with a quote in it: still openCODE's own command.
    process.env.TMPDIR = "/tmp/o'c";
    const script = join(tmpdir(), 'opencode-setup-Ab12cd', RESTORE_SCRIPT_NAME);
    expect(isOwnRestoreCommand(restoreCommand(script, 'restore', join(tmpdir(), "m'x.json")))).toBe(true);
    expect(isOwnRestoreCommand(restoreCommand(script, 'snapshot', '/w/m.json'))).toBe(true);
    // The script anywhere else, or a command that only names it, is not.
    const elsewhere = join('/repo', 'opencode-setup-Ab12cd', RESTORE_SCRIPT_NAME);
    expect(isOwnRestoreCommand(restoreCommand(elsewhere, 'restore', '/w/m.json'))).toBe(false);
    expect(isOwnRestoreCommand(`${restoreCommand(script, 'restore', '/w/m.json')}; npm test`)).toBe(false);
    expect(isOwnRestoreCommand(`node x.js # ${RESTORE_SCRIPT_NAME}`)).toBe(false);
  });
});
