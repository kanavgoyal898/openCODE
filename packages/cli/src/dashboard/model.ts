/**
 * Pure data model for the terminal dashboard: wire types, the item filter, and the rows of the
 * item list (active items, then the Backlog and Done & ignored groups, as on GitHub's tabs).
 */

import { width } from '../format.js';

export interface WireRepo {
  id: number;
  owner: string;
  name: string;
  settings: { paused?: boolean; lazy?: boolean; auto?: 'off' | 'triage' | 'plan' };
  lastPolledAt: string | null;
}
export interface WireItem {
  id: number;
  repoId: number;
  number: number;
  kind: ItemKind;
  title: string;
  state: string;
  status: string;
  starred: boolean;
  seen: boolean;
  htmlUrl: string | null;
  author: string | null;
  labels: string[];
  /** Last activity on GitHub. */
  ghUpdatedAt?: string | null;
  // Sent by every daemon (full rows); optional so test fixtures and older shapes still fit.
  body?: string;
  commentsCount?: number;
  isDraft?: boolean;
  headSha?: string | null;
  /** Set while the item waits in the daemon's analysis queue. */
  queuedAt?: string | null;
}

/** Latest triage result for an item (`items.triage`). */
export interface TriageSummary {
  relevant: boolean;
  category: string;
  difficulty: string;
  summary: string;
  reason: string;
}

export type ItemKind = 'issue' | 'pr';
export const KINDS: readonly ItemKind[] = ['issue', 'pr'];
export const KIND_LABEL: Record<ItemKind, string> = { issue: 'Issues', pr: 'Pull requests' };

/** Per-status counts plus how many open items are unseen. */
export interface ItemCounts {
  byStatus: Partial<Record<string, number>>;
  unseen: number;
  /** Open on GitHub: the number GitHub's tab shows. */
  open?: number;
}

/** `items.counts` for a repo. */
export interface RepoCounts extends ItemCounts {
  byKind?: Record<ItemKind, ItemCounts>;
  /** Claude's suggested notes waiting for review (absent from older daemons). */
  suggestedNotes?: number;
}

export type GroupKey = 'backlog' | 'closed';

/** Statuses listed first in a tab: things that need a look. */
export const ACTIVE_STATUSES = ['new', 'triaged', 'analyzed', 'approved', 'implementing'] as const;
export const GROUPS: Record<GroupKey, { label: string; statuses: string[] }> = {
  backlog: { label: 'Backlog', statuses: ['backlog'] },
  closed: { label: 'Done & ignored', statuses: ['done', 'ignored'] },
};

export const isActive = (status: string) => (ACTIVE_STATUSES as readonly string[]).includes(status);
/** Open work you haven't looked at (same definition as the daemon's `unseen` count). */
export const isUnseen = (i: WireItem) => !i.seen && isActive(i.status);

/** `2h`, `3d`, `5mo`: compact age. */
export function shortAge(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const s = (now - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'now';
  for (const [n, u] of [
    [31536000, 'y'],
    [2592000, 'mo'],
    [86400, 'd'],
    [3600, 'h'],
    [60, 'm'],
  ] as const) {
    if (s >= n) return `${Math.floor(s / n)}${u}`;
  }
  return '';
}

/** How many items of a kind sit in a group, from `items.counts`. */
export function groupCount(counts: ItemCounts | undefined, g: GroupKey): number | undefined {
  return counts ? GROUPS[g].statuses.reduce((n, st) => n + (counts.byStatus[st] ?? 0), 0) : undefined;
}

export type Row =
  | { type: 'item'; item: WireItem }
  | { type: 'group'; group: GroupKey; count?: number; open: boolean }
  | { type: 'empty'; text: string };

/**
 * The item list for one tab: active items, then each group's header and (when expanded) its
 * items. With a filter, only the matching items are listed, without groups.
 */
export function buildRows(o: {
  kind: ItemKind;
  active: WireItem[];
  groups: Partial<Record<GroupKey, WireItem[]>>;
  open: ReadonlySet<GroupKey>;
  counts?: ItemCounts;
  filtered?: WireItem[];
}): Row[] {
  const mine = (items: WireItem[]) => items.filter((i) => i.kind === o.kind);
  if (o.filtered) {
    const m = mine(o.filtered);
    return m.length
      ? m.map((item) => ({ type: 'item', item }))
      : [{ type: 'empty', text: 'No matches. Press / to change the filter, or Esc to clear it.' }];
  }
  const rows: Row[] = mine(o.active).map((item) => ({ type: 'item', item }));
  if (!rows.length) rows.push({ type: 'empty', text: 'Nothing needs a look right now.' });
  for (const g of ['backlog', 'closed'] as const) {
    const isOpen = o.open.has(g);
    const count = groupCount(o.counts, g);
    // An empty group is noise; one whose size isn't known yet still shows.
    if (count === 0 && !isOpen) continue;
    rows.push({ type: 'group', group: g, count, open: isOpen });
    if (isOpen) {
      const items = o.groups[g];
      if (!items) rows.push({ type: 'empty', text: 'Loading…' });
      else if (!mine(items).length) rows.push({ type: 'empty', text: 'None.' });
      else rows.push(...mine(items).map((item): Row => ({ type: 'item', item })));
    }
  }
  return rows;
}

// ---------------------------------------------------------------- filter

export interface ItemFilter {
  text: string[];
  is: string[];
  labels: string[];
  statuses: string[];
  difficulties: string[];
  categories: string[];
  authors: string[];
  numbers: number[];
}

/** Filter keys and the values `is:` accepts (shown in the filter prompt). */
export const FILTER_HELP =
  'text, #number, is:unseen|starred|relevant|irrelevant|open|closed, label:, status:, difficulty:, category:, author:';

/**
 * Parse a filter such as `is:unseen label:"good first issue" crash`.
 * Every term must match (AND); matching is case-insensitive.
 */
export function parseFilter(query: string): ItemFilter {
  const f: ItemFilter = {
    text: [],
    is: [],
    labels: [],
    statuses: [],
    difficulties: [],
    categories: [],
    authors: [],
    numbers: [],
  };
  const KEYS: Record<string, keyof Omit<ItemFilter, 'text' | 'numbers'>> = {
    is: 'is',
    label: 'labels',
    status: 'statuses',
    difficulty: 'difficulties',
    diff: 'difficulties',
    category: 'categories',
    cat: 'categories',
    author: 'authors',
    kind: 'is',
  };
  for (const m of query.matchAll(/(?:([a-z]+):)?(?:"([^"]*)"|(\S+))/gi)) {
    const key = m[1]?.toLowerCase();
    const value = (m[2] ?? m[3] ?? '').toLowerCase();
    if (!value) continue;
    const field = key ? KEYS[key] : undefined;
    if (field) f[field].push(value);
    else if (!key && /^#\d+$/.test(value)) f.numbers.push(Number(value.slice(1)));
    else f.text.push(key ? `${key}:${value}` : value);
  }
  return f;
}

export function isEmptyFilter(f: ItemFilter): boolean {
  return Object.values(f).every((v) => v.length === 0);
}

export function matchesFilter(item: WireItem, triage: TriageSummary | undefined, f: ItemFilter): boolean {
  const labels = item.labels.map((l) => l.toLowerCase());
  const is = (v: string): boolean => {
    switch (v) {
      case 'unseen':
      case 'new':
        return isUnseen(item);
      case 'starred':
        return item.starred;
      case 'relevant':
        return triage?.relevant === true;
      case 'irrelevant':
        return triage?.relevant === false;
      case 'issue':
        return item.kind === 'issue';
      case 'pr':
        return item.kind === 'pr';
      case 'open':
      case 'closed':
        return item.state === v;
      default:
        return item.status === v;
    }
  };
  const haystack = [
    item.title,
    item.author ?? '',
    ...item.labels,
    triage?.category ?? '',
    triage?.summary ?? '',
  ]
    .join('\n')
    .toLowerCase();
  return (
    f.is.every(is) &&
    f.labels.every((l) => labels.some((x) => x.includes(l))) &&
    f.statuses.every((st) => item.status === st) &&
    f.difficulties.every((d) => triage?.difficulty.toLowerCase() === d) &&
    f.categories.every((c) => triage?.category.toLowerCase() === c) &&
    f.authors.every((a) => (item.author ?? '').toLowerCase() === a) &&
    f.numbers.every((n) => item.number === n) &&
    f.text.every((t) => haystack.includes(t))
  );
}

// ---------------------------------------------------------------- row and pane context

/** Statuses that say nothing beyond the item's place in the list, so rows don't repeat them. */
/** How far openCODE has got with an item, as one glyph in the row (the help screen has the legend). */
export const PROGRESS: Record<string, { mark: string; label: string; color?: string }> = {
  backlog: { mark: '·', label: 'nothing done yet' },
  new: { mark: '·', label: 'nothing done yet' },
  triaged: { mark: '○', label: 'triaged', color: 'yellow' },
  analyzed: { mark: '◐', label: 'planned', color: 'blue' },
  approved: { mark: '◐', label: 'planned', color: 'blue' },
  implementing: { mark: '◆', label: 'implemented in a local worktree', color: 'magenta' },
  done: { mark: '✓', label: 'done', color: 'green' },
  ignored: { mark: '–', label: 'ignored' },
};
export const QUEUED = { mark: '⋯', label: 'waiting in the analysis queue', color: 'cyan' };

/** The progress glyph for a row: queued wins, since it is about to change. */
export const progressOf = (item: WireItem) =>
  item.queuedAt ? QUEUED : (PROGRESS[item.status] ?? { mark: ' ', label: '' });

/**
 * An item row's text, cut into fixed columns so rows line up: the number right-aligned to
 * `numWidth`, the title cut or padded to fill the row, the age right-aligned. `width` is the whole
 * row; the first 4 columns hold the unseen, star and progress marks. The title must be clean.
 */
export function rowText(
  item: WireItem,
  title: string,
  cols: number,
  numWidth: number,
  now = Date.now(),
): { num: string; title: string[]; age: string } {
  const num = `#${item.number}`.padStart(numWidth + 1);
  const age = shortAge(item.ghUpdatedAt, now).padStart(4);
  // Marks (4), ' num ' and ' title ' (2 spaces each), then the age.
  const room = Math.max(1, cols - 4 - (num.length + 2) - 2 - age.length);
  return { num, title: wrapTitle(title, room), age };
}

/**
 * A title in at most two lines of exactly `cols` columns: it breaks at the last space that fits
 * (or mid-word if there is none), and only the second line is cut with "…".
 */
export function wrapTitle(title: string, cols: number): string[] {
  if (width(title) <= cols) return [fitTo(title, cols)];
  let first = '';
  let lastSpace = -1;
  for (const { segment } of graphemes.segment(title)) {
    if (width(first + segment) > cols) break;
    if (segment === ' ') lastSpace = first.length;
    first += segment;
  }
  if (lastSpace > 0) first = first.slice(0, lastSpace);
  const rest = title.slice(first.length).trimStart();
  return [fitTo(first.trimEnd(), cols), fitTo(rest, cols)];
}

/**
 * Which rows of a list with these heights (in lines) fit `height` lines with row `index` fully in
 * view: about half the room above it, then what fits below, then more above if the end is near.
 */
export function windowByHeight(
  heights: readonly number[],
  index: number,
  height: number,
): { start: number; end: number } {
  if (!heights.length) return { start: 0, end: 0 };
  const i = Math.max(0, Math.min(index, heights.length - 1));
  const h = Math.max(1, height);
  let start = i;
  let end = i + 1;
  let used = heights[i]!;
  const above = Math.floor((h - used) / 2);
  let usedAbove = 0;
  while (start > 0 && usedAbove + heights[start - 1]! <= above) {
    usedAbove += heights[--start]!;
    used += heights[start]!;
  }
  while (end < heights.length && used + heights[end]! <= h) used += heights[end++]!;
  while (start > 0 && used + heights[start - 1]! <= h) used += heights[--start]!;
  return { start, end };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** `text` cut (with …) or padded with spaces to exactly `cols` terminal columns. */
export function fitTo(text: string, cols: number): string {
  if (width(text) <= cols) return text + ' '.repeat(cols - width(text));
  let out = '';
  for (const { segment } of graphemes.segment(text)) {
    if (width(out + segment) > cols - 1) break;
    out += segment;
  }
  return out + '…' + ' '.repeat(Math.max(0, cols - 1 - width(out)));
}

/** A row of the Repositories pane: an owner with several repos, or a repo. */
export type RepoRow =
  | { type: 'owner'; owner: string; count: number; open: boolean }
  | { type: 'repo'; repo: WireRepo; depth: 0 | 1 };

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

/**
 * The Repositories pane as a tree: an owner with two or more repos is a row of its own (collapsed
 * unless open) with its repos indented under it; an owner with one repo is a single row. Owners and
 * repos are sorted by name, ignoring case.
 */
export function repoTree(repos: readonly WireRepo[], collapsed: ReadonlySet<string>): RepoRow[] {
  const owners = new Map<string, WireRepo[]>();
  for (const r of repos) {
    const key = r.owner.toLowerCase();
    owners.set(key, [...(owners.get(key) ?? []), r]);
  }
  const rows: RepoRow[] = [];
  for (const [key, list] of [...owners].sort(([a], [b]) => byName(a, b))) {
    const sorted = [...list].sort((a, b) => byName(a.name, b.name));
    if (sorted.length === 1) {
      rows.push({ type: 'repo', repo: sorted[0]!, depth: 0 });
      continue;
    }
    const open = !collapsed.has(key);
    rows.push({ type: 'owner', owner: sorted[0]!.owner, count: sorted.length, open });
    if (open) rows.push(...sorted.map((repo): RepoRow => ({ type: 'repo', repo, depth: 1 })));
  }
  return rows;
}

/** Where a repo is in the tree: its own row, or its owner's row while that is collapsed. */
export function repoRowIndex(rows: readonly RepoRow[], repo: WireRepo): number {
  const own = rows.findIndex((r) => r.type === 'repo' && r.repo.id === repo.id);
  if (own >= 0) return own;
  return rows.findIndex((r) => r.type === 'owner' && r.owner.toLowerCase() === repo.owner.toLowerCase());
}

/** The item pane's title context for a repo: when it was last polled, and lazy/paused. */
export function repoMeta(repo: WireRepo, now = Date.now()): string[] {
  const out: string[] = [];
  const age = shortAge(repo.lastPolledAt, now);
  out.push(!age ? 'not polled yet' : age === 'now' ? 'polled just now' : `polled ${age} ago`);
  // Only a repo's own setting is known here; the config's default (`off`) shows nothing.
  if (repo.settings.auto && repo.settings.auto !== 'off') out.push(`auto ${repo.settings.auto}`);
  if (repo.settings.lazy) out.push('lazy');
  if (repo.settings.paused) out.push('paused');
  return out;
}
