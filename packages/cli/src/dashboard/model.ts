/**
 * Pure data model for the terminal dashboard: wire types, the item filter, and the rows of the
 * item list (active items, then the Backlog and Done & ignored groups, as on GitHub's tabs).
 */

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
    rows.push({ type: 'group', group: g, count: groupCount(o.counts, g), open: isOpen });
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
const QUIET_STATUSES = new Set(['new', 'backlog']);

/**
 * Short tags for an item row, so its state is readable without relying on color: the status
 * (past `new`), the triaged difficulty, and the comment count. Untrusted text is the caller's
 * to clean; these come from fixed enums, the triage schema and a number.
 */
export function rowMeta(item: WireItem, triage: TriageSummary | undefined): string[] {
  const tags: string[] = [];
  if (!QUIET_STATUSES.has(item.status)) tags.push(item.status);
  if (triage?.difficulty) tags.push(triage.difficulty.toLowerCase());
  if (item.commentsCount) tags.push(`${item.commentsCount}c`);
  return tags;
}

/**
 * The right-hand side of an item row: tags, then labels, then age. Tags and labels share at most
 * a third of the row (`width`), so the title stays readable even in a narrow pane. `labels` must
 * already be cleaned for the terminal.
 */
export function rowRight(
  item: WireItem,
  triage: TriageSummary | undefined,
  labels: string[],
  width: number,
  now = Date.now(),
): string {
  const room = Math.max(8, Math.floor(width / 3));
  const fit = (text: string, n: number) =>
    text.length > n ? (n > 1 ? `${text.slice(0, n - 1)}…` : '') : text;
  const tags = fit(rowMeta(item, triage).join(' '), room);
  return [tags, fit(labels.join(', '), room - tags.length - (tags ? 2 : 0)), shortAge(item.ghUpdatedAt, now)]
    .filter(Boolean)
    .join('  ');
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
