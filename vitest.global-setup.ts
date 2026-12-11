import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Tests (and the code they drive) make many temp folders and don't remove
// them. Point TMPDIR at one folder per run, which the workers inherit, and
// delete it at the end. It goes under /tmp, not macOS's long per-user TMPDIR:
// unix socket paths are limited to 104 bytes there, and the sandbox runtime
// puts its sockets two folders down (oct-*/opencode-run-*/srt-mux-*.sock).
export default function setup(): () => void {
  const previous = process.env.TMPDIR;
  const root = mkdtempSync(join(existsSync('/tmp') ? '/tmp' : tmpdir(), 'oct-'));
  process.env.TMPDIR = root;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, { recursive: true, force: true });
  };
}
