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
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
// Read in chunks: a file of any size (readFileSync stops at 2 GiB).
const sha = (file) => {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
};
// Lists in the result are capped, in entries and in bytes as JSON writes them (a non-ASCII or
// control character takes up to 6): it travels in the command's output, of which openCODE
// keeps the last 16 KB. Two lists of 4 KB leave room to spare.
const MAX_LISTED = 50;
const MAX_LISTED_BYTES = 4000;
const listed = (paths) => {
  const out = [];
  let bytes = 0;
  for (const p of paths) {
    const size = Buffer.byteLength(JSON.stringify(p));
    if (out.length === MAX_LISTED || bytes + size > MAX_LISTED_BYTES) break;
    out.push(p);
    bytes += size;
  }
  return out;
};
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
// Whether every folder above rel is a real folder: never a symlink, which would send a read or
// a delete somewhere else.
const realFolders = (rel) => {
  let cur = '.';
  for (const part of rel.split('/').slice(0, -1)) {
    cur += '/' + part;
    const st = lst(cur);
    if (!st || !st.isDirectory()) return false;
  }
  return true;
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
  // The user's files as they are now. openCODE moves the copies out of the sandbox's reach before
  // the setup runs.
  // Only regular files: a deleted path or a symlink has nothing of the user's to copy.
  const dir = fs.mkdtempSync(path.join(m.stage, 'snap-'));
  // The copies' hashes go in a file beside them, and only that file's digest in the result (a short
  // line, whatever the number of files). openCODE reads the file before the setup runs and checks
  // it against the digest; the restore then trusts a copy only if it still has its hash.
  const copied = {};
  m.paths.forEach((p, i) => {
    // Never through a linked folder: what is behind it isn't the user's worktree file.
    const st = safe(p) && realFolders(p) ? lst(p) : null;
    if (!st || !st.isFile()) return;
    // A file it can't read (no permission) is left out, as a deletion is: never written back.
    try {
      const to = path.join(dir, String(i));
      fs.copyFileSync(p, to);
      copied[i] = sha(to);
    } catch {}
  });
  fs.writeFileSync(path.join(dir, 'hashes.json'), JSON.stringify(copied));
  result.snap = dir;
  result.digest = sha(path.join(dir, 'hashes.json'));
} else if (op === 'restore') {
  const lost = [];
  const unrestored = [];
  for (const e of m.entries) {
    try {
      if (!safe(e.path)) throw new Error('unsafe path');
      if (e.kind === 'delete') {
        if (!realFolders(e.path)) continue; // no such file in the worktree
        const st = lst(e.path);
        if (st && !st.isDirectory()) fs.unlinkSync(e.path);
        continue;
      }
      if (e.kind === 'user') {
        const st = lst(e.path);
        // As the user left it. Behind a link it isn't: place() then refuses, and the copy is saved.
        if (realFolders(e.path) && st && st.isFile() && sha(e.path) === e.sha) continue;
        const src = path.join(m.snap, String(e.i));
        if (!e.sha || !lst(src) || sha(src) !== e.sha) {
          e.untrusted = true; // the copy was changed or removed since: never written back
          throw new Error('copy changed');
        }
        place(e.path, (p) => fs.copyFileSync(src, p));
        continue;
      }
      // kind 'head': the committed version, exported by openCODE (a file or a symlink).
      const src = lst(e.file);
      if (!src) throw new Error('not in HEAD');
      // A submodule: its pointer moved, which no copy can undo (git's own checkout didn't either).
      if (src.isDirectory()) continue;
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
  // Lost edits are saved in the stage, in a folder openCODE named, so it finds them even if
  // this result is lost; openCODE moves them out of the sandbox's reach.
  // A folder already there isn't this script's (its name was readable): saved is then false, and
  // the result still reports every path.
  if (lost.some((e) => !e.untrusted)) {
    const dir = m.saveTo;
    try {
      fs.mkdirSync(dir);
      result.saved = true;
    } catch {
      result.saved = false;
    }
    for (const e of result.saved ? lost : []) {
      if (e.untrusted) continue;
      try {
        fs.copyFileSync(path.join(m.snap, String(e.i)), path.join(dir, encodeURIComponent(e.path)));
      } catch {
        result.saved = false; // not all there: openCODE keeps the snapshot's copies instead
      }
    }
  }
  result.lost = listed(lost.map((e) => e.path));
  result.lostCount = lost.length;
  result.untrustedCount = lost.filter((e) => e.untrusted).length;
  result.unrestored = listed(unrestored);
  result.unrestoredCount = unrestored.length;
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

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a command is exactly what `restoreCommand` builds: this Node, the script in a folder
 * `writeRestoreScript` made under the system temp folder (not one a repository's command could
 * name), and an op. Quoted as `restoreCommand` quotes; the temp folder is read now, as it is there.
 */
export function isOwnRestoreCommand(command: string): boolean {
  const folder = q(join(tmpdir(), 'opencode-setup-')).slice(0, -1); // open quote, no close
  const manifest = `'(?:[^']|'\\\\'')*'`; // one quoted word, as q writes it
  return new RegExp(
    `^${escapeRe(q(process.execPath))} ${escapeRe(folder)}[A-Za-z0-9]+/${escapeRe(RESTORE_SCRIPT_NAME)}' (snapshot|restore) ${manifest}$`,
  ).test(command);
}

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
