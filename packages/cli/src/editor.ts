import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

/**
 * Edit text in the user's editor (`$VISUAL`, `$EDITOR`, else `vi`). The temp file is private
 * (0600 in a 0700 dir) and removed afterwards. `EDITOR` may include arguments (`code -w`).
 */
export async function editInEditor(text: string, fileName: string, env: NodeJS.ProcessEnv): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-edit-'));
  const file = join(dir, basename(fileName));
  writeFileSync(file, text, { mode: 0o600 });
  try {
    const [cmd, ...args] = (env.VISUAL || env.EDITOR || 'vi').trim().split(/\s+/);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(cmd!, [...args, file], { stdio: 'inherit' });
      child.on('error', reject);
      child.on('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`Editor exited with code ${code}`)),
      );
    });
    return readFileSync(file, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
