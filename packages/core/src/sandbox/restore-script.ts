import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The file name the script is written under; how tests (and logs) recognise its runs. */
export const RESTORE_SCRIPT_NAME = 'opencode-setup-restore.cjs';
/** The script reports on a line of its own starting with this. */
export const RESULT_MARK = 'OPENCODE_RESULT ';

/**
 * Snapshots and restores worktree files around a setup step (ADR 0015). It runs through the same
 * executor as the setup, so with the sandbox on the OS limits what it can write to the worktree,
 * the repo's cache and the run's temp folder: a symlink the repository's code planted can't send
 * a write anywhere else, however it races. It never follows a symlink itself either.
 *
 * Plain CommonJS with no imports beyond node's own, so any node can run it as it is.
 */
const SOURCE = String.raw`'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [op, manifestFile] = process.argv.slice(2);
const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const safe = (p) =>
  typeof p === 'string' && p !== '' && !path.isAbsolute(p) && !p.split('/').includes('..');
const lst = (p) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};
// Create the folders above a path, never through a symlink or a file in a folder's place.
const folders = (rel) => {
  let cur = '.';
  for (const part of rel.split('/').slice(0, -1)) {
    cur += '/' + part;
    const st = lst(cur);
    if (!st) fs.mkdirSync(cur);
    else if (!st.isDirectory()) throw new Error('not a folder: ' + cur);
  }
};
// Put a new file at rel: whatever is there (a file or a link, never a folder) is removed first.
const place = (rel, write) => {
  folders(rel);
  const st = lst(rel);
  if (st && st.isDirectory()) throw new Error('a folder is there');
  if (st) fs.unlinkSync(rel);
  write(rel);
};
const result = {};
if (op === 'snapshot') {
  // The user's files as they are now, copied where only this script and its sandbox write.
  // Only regular files: a deleted path or a symlink has nothing of the user's to copy.
  const dir = fs.mkdtempSync(path.join(m.stage, 'snap-'));
  const copied = [];
  m.paths.forEach((p, i) => {
    const st = safe(p) ? lst(p) : null;
    if (st && st.isFile()) {
      fs.copyFileSync(p, path.join(dir, String(i)));
      copied.push(i);
    }
  });
  result.snap = dir;
  result.copied = copied;
} else if (op === 'restore') {
  const lost = [];
  const unrestored = [];
  for (const e of m.entries) {
    try {
      if (!safe(e.path)) throw new Error('unsafe path');
      if (e.kind === 'delete') {
        const st = lst(e.path);
        if (st && !st.isDirectory()) fs.unlinkSync(e.path);
        continue;
      }
      if (e.kind === 'user') {
        const src = path.join(m.snap, String(e.i));
        const st = lst(e.path);
        if (st && st.isFile() && fs.readFileSync(e.path).equals(fs.readFileSync(src))) continue;
        place(e.path, (p) => fs.copyFileSync(src, p));
        continue;
      }
      // kind 'head': the committed version, exported by openCODE (a file or a symlink).
      const src = lst(e.file);
      if (!src) throw new Error('not in HEAD');
      if (src.isSymbolicLink()) place(e.path, (p) => fs.symlinkSync(fs.readlinkSync(e.file), p));
      else
        place(e.path, (p) => {
          fs.copyFileSync(e.file, p);
          fs.chmodSync(p, src.mode & 0o111 ? 0o755 : 0o644);
        });
    } catch {
      if (e.kind === 'user') lost.push(e);
      else if (e.kind === 'head') unrestored.push(e.path);
    }
  }
  // Lost edits are kept where the user can find them, in openCODE's cache for this repo.
  if (lost.length) {
    fs.mkdirSync(m.saveRoot, { recursive: true });
    const dir = fs.mkdtempSync(path.join(m.saveRoot, 'edits-'));
    for (const e of lost) {
      try {
        fs.copyFileSync(path.join(m.snap, String(e.i)), path.join(dir, encodeURIComponent(e.path)));
      } catch {}
    }
    result.saved = dir;
  }
  result.lost = lost.map((e) => e.path);
  result.unrestored = unrestored;
}
process.stdout.write('\n${RESULT_MARK}' + JSON.stringify(result) + '\n');
`;

/** A private folder (only openCODE writes it) holding the script; manifests go beside it. */
export function writeRestoreScript(): { dir: string; script: string } {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-setup-'));
  const script = join(dir, RESTORE_SCRIPT_NAME);
  writeFileSync(script, SOURCE, { mode: 0o600 });
  return { dir, script };
}

/** Single-quoted for `sh`. */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The shell command that runs the script with `op` on a manifest file. */
export function restoreCommand(script: string, op: 'snapshot' | 'restore', manifest: string): string {
  return `${q(process.execPath)} ${q(script)} ${op} ${q(manifest)}`;
}

/** Whether a command is one of the script's runs (for test executors that route it). */
export const isRestoreScript = (command: string) => command.includes(RESTORE_SCRIPT_NAME);

/** The script's result from its output, or null when it didn't report (it failed). */
export function restoreResult(output: string): Record<string, unknown> | null {
  const at = output.lastIndexOf(RESULT_MARK);
  if (at < 0) return null;
  try {
    const parsed: unknown = JSON.parse(output.slice(at + RESULT_MARK.length).split('\n')[0]!);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
