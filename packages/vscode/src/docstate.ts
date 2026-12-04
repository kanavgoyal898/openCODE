import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

/**
 * Stable modification times for `opencode:` documents: VS Code refuses a save when a file's mtime
 * moved since it was read, so a document's mtime only advances when its content changes.
 */
export class DocVersions {
  private readonly versions = new Map<string, { hash: string; mtime: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** mtime for `key` with this content (unchanged content keeps its mtime). */
  track(key: string, text: string): number {
    const hash = createHash('sha256').update(text).digest('hex');
    const known = this.versions.get(key);
    if (known?.hash === hash) return known.mtime;
    const mtime = Math.max(this.now(), (known?.mtime ?? 0) + 1);
    this.versions.set(key, { hash, mtime });
    return mtime;
  }
}

/** `opencode.home` setting → path (undefined = the default), expanding a leading `~`. */
export function expandHome(value: string | undefined, home: string = homedir()): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (v === '~') return home;
  return v.startsWith('~/') ? home + v.slice(1) : v;
}
