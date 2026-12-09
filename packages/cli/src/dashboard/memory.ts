/**
 * The Memory view (`m`): what Claude is given for a repo (its profile and notes) and the notes
 * Claude suggested, which wait for the user (ADR 0009). Pure: App.tsx loads the data and acts.
 */
import { ago } from '../format.js';
import { line1, type Line } from './detail.js';

export interface MemoryNote {
  id: number;
  body: string;
  status: 'active' | 'suggested' | 'dismissed';
  source: 'user' | 'claude';
  itemId: number | null;
  /** The item it is on, or for a repo-wide suggestion the item whose run suggested it. */
  itemNumber: number | null;
  /** The stage of the run that suggested it. */
  fromStage: string | null;
}
export interface MemoryProfile {
  revision: number;
  commitSha: string;
  userEdited: boolean;
  profileMd: string;
  updatedAt?: string;
}
/** `memory.get`. */
export interface MemoryData {
  profile: MemoryProfile | null;
  notes: MemoryNote[];
}

/**
 * The notes the cursor moves over, in display order: suggestions first (they need a decision),
 * then the open item's notes, the repo-wide ones, and other items' notes. Dismissed ones are only
 * counted.
 */
export function memoryEntries(data: MemoryData, itemId: number | null): MemoryNote[] {
  const active = data.notes.filter((n) => n.status === 'active');
  return [
    ...data.notes.filter((n) => n.status === 'suggested'),
    ...(itemId === null ? [] : active.filter((n) => n.itemId === itemId)),
    ...active.filter((n) => n.itemId === null),
    ...active.filter((n) => n.itemId !== null && n.itemId !== itemId),
  ];
}

/** Where a note applies, e.g. `repo` or `#12`. */
const scope = (n: MemoryNote) => (n.itemId === null ? 'repo' : `#${n.itemNumber ?? '?'}`);

/**
 * The view's lines, and which line the selected entry starts on (to keep it on screen). Note
 * text is untrusted (Claude may have written it): every line goes through `line1`.
 */
export function memoryLines(
  data: MemoryData,
  o: { itemId: number | null; itemNumber: number | null; cursor: number; now?: number },
): { lines: Line[]; cursorLine: number } {
  const entries = memoryEntries(data, o.itemId);
  // The list can shrink under the cursor (a note accepted or deleted): highlight what keys act on.
  const cursor = Math.max(0, Math.min(o.cursor, entries.length - 1));
  const L: Line[] = [];
  let cursorLine = 0;
  const p = data.profile;
  L.push({ text: 'Profile', tone: 'heading' });
  L.push(
    p
      ? {
          text: `rev ${p.revision} at ${p.commitSha.slice(0, 7)}${p.userEdited ? ' · edited by you' : ''} · ${Math.ceil(p.profileMd.length / 1000)}k chars${p.updatedAt ? ` · ${ago(p.updatedAt, o.now)}` : ''}   E edit · R rebuild`,
        }
      : { text: 'None yet: built on the first plan, or press R to build it now.', tone: 'dim' },
  );

  let i = 0;
  const section = (title: string, list: MemoryNote[], hint: string, empty?: string) => {
    if (!list.length && !empty) return;
    L.push({ text: '' }, { text: `${title} (${list.length})`, tone: 'heading' }, { text: hint, tone: 'dim' });
    if (!list.length && empty) L.push({ text: empty, tone: 'dim' });
    for (const n of list) {
      const selected = i === cursor;
      if (selected) cursorLine = L.length;
      L.push({
        text: `${selected ? '›' : ' '} ${scope(n).padEnd(6)} ${line1(n.body)}`,
        ...(selected ? { tone: 'accent' as const } : {}),
      });
      if (n.status === 'suggested' && n.fromStage)
        L.push({
          text: `         from the ${n.fromStage} of ${n.itemNumber === null ? 'an item' : `#${n.itemNumber}`}`,
          tone: 'dim',
        });
      else if (n.source === 'claude')
        L.push({ text: '         suggested by Claude, accepted by you', tone: 'dim' });
      i++;
    }
  };
  const active = entries.filter((n) => n.status === 'active');
  section(
    'Suggested by Claude',
    entries.filter((n) => n.status === 'suggested'),
    'Not used until you accept them.   y accept · e edit, then accept · x dismiss',
    'None waiting.',
  );
  if (o.itemId !== null)
    section(
      `Notes for #${o.itemNumber ?? '?'}`,
      active.filter((n) => n.itemId === o.itemId),
      'Added to every prompt for this item.   e edit · d delete · A add',
    );
  section(
    'Repo notes',
    active.filter((n) => n.itemId === null),
    'Added to every prompt for this repo.   e edit · d delete · a add',
    'None yet: press a to add one.',
  );
  section(
    'Notes on other items',
    active.filter((n) => n.itemId !== null && n.itemId !== o.itemId),
    'e edit · d delete',
  );
  const dismissed = data.notes.filter((n) => n.status === 'dismissed').length;
  if (dismissed)
    L.push({ text: '' }, { text: `${dismissed} dismissed (never suggested again)`, tone: 'dim' });
  return { lines: L, cursorLine };
}
