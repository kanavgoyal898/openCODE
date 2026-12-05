/**
 * Pure tree model for the openCODE sidebar (no `vscode` import; rendered by tree.ts).
 * `contextValue`s drive the context menus declared in package.json.
 */

export interface WireRepo {
  id: number;
  owner: string;
  name: string;
  settings: { paused?: boolean; lazy?: boolean };
  lastPolledAt: string | null;
}
export interface WireItem {
  id: number;
  repoId: number;
  number: number;
  kind: 'issue' | 'pr';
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

/** Per-status counts plus how many open items are unseen. */
export interface ItemCounts {
  byStatus: Partial<Record<string, number>>;
  unseen: number;
  /** Open on GitHub: the number GitHub's tab shows. */
  open?: number;
}

/** `items.counts` for a repo (`byKind` is missing from daemons before 1.3). */
export interface RepoCounts extends ItemCounts {
  byKind?: Record<ItemKind, ItemCounts>;
}

export type Node =
  | { type: 'repo'; repo: WireRepo; counts?: RepoCounts }
  /**
   * "Issues" or "Pull requests" under a repo, like GitHub's two tabs. In filter mode `matches`
   * holds the already-filtered items to show.
   */
  | {
      type: 'kind';
      repo: WireRepo;
      kind: ItemKind;
      counts?: ItemCounts;
      /** Filter mode: the matching items (and their triage) to list. */
      matches?: WireItem[];
      triage?: Record<number, TriageSummary>;
    }
  | { type: 'group'; repo: WireRepo; kind: ItemKind; group: GroupKey; count?: number }
  | { type: 'item'; repo: WireRepo; item: WireItem; triage?: TriageSummary }
  /** `key` must be unique in the tree (VS Code rejects duplicate ids). */
  | { type: 'message'; key: string; text: string; command?: string };

export type GroupKey = 'backlog' | 'closed';

/** Statuses shown directly under a repo: things that need a look. */
export const ACTIVE_STATUSES = ['new', 'triaged', 'analyzed', 'approved', 'implementing'] as const;
export const GROUPS: Record<GroupKey, { label: string; statuses: string[]; hint: string }> = {
  backlog: {
    label: 'Backlog',
    statuses: ['backlog'],
    hint: 'Open when the repo was added; analyse on demand',
  },
  closed: { label: 'Done & ignored', statuses: ['done', 'ignored'], hint: 'Finished or dismissed items' },
};

export interface NodeView {
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  /** Markdown hover card (untrusted text is escaped); preferred over `tooltip` when set. */
  tooltipMarkdown?: string;
  /** Codicon id. */
  icon?: string;
  /** Theme color id for the icon, e.g. `charts.orange`. */
  iconColor?: string;
  contextValue?: string;
  collapsible: 'none' | 'collapsed' | 'expanded';
  /** Command run on click. */
  command?: { id: string; args: unknown[] };
}

const KIND_LABEL: Record<ItemKind, string> = { issue: 'Issues', pr: 'Pull requests' };
const KIND_ICON: Record<ItemKind, string> = { issue: 'issues', pr: 'git-pull-request' };

/** Status icons where the status matters more than the kind; otherwise the kind's icon. */
const STATUS_ICON: Partial<Record<string, string>> = {
  implementing: 'tools',
  approved: 'check',
  done: 'pass',
  ignored: 'circle-slash',
};
const STATUS_COLOR: Partial<Record<string, string>> = {
  new: 'charts.orange',
  triaged: 'charts.yellow',
  analyzed: 'charts.blue',
  approved: 'charts.green',
  implementing: 'charts.purple',
  done: 'testing.iconPassed',
  ignored: 'disabledForeground',
};

/** Escape text for a MarkdownString (issue titles, labels and Claude output are untrusted). */
export function escapeMarkdown(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>~$&]/g, '\\$&').replace(/\n/g, ' ');
}

/** `2h`, `3d`, `5mo`: compact age for tree descriptions. */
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

export function view(node: Node, now = Date.now()): NodeView {
  switch (node.type) {
    case 'repo': {
      const r = node.repo;
      const c = node.counts;
      const active = c ? ACTIVE_STATUSES.reduce((n, st) => n + (c.byStatus[st] ?? 0), 0) : undefined;
      const parts = [
        r.settings.paused ? 'paused' : '',
        r.settings.lazy ? 'lazy' : '',
        c?.unseen ? `${c.unseen} new` : '',
        active !== undefined && active !== c?.unseen ? `${active} active` : '',
        r.lastPolledAt ? `polled ${shortAge(r.lastPolledAt, now)}` : '',
      ].filter(Boolean);
      return {
        id: `repo:${r.id}`,
        label: `${r.owner}/${r.name}`,
        description: parts.join(' · ') || undefined,
        tooltip: `${r.owner}/${r.name}${r.lastPolledAt ? `\nLast polled ${new Date(r.lastPolledAt).toLocaleString()}` : ''}`,
        icon: r.settings.paused ? 'debug-pause' : 'repo',
        iconColor: c?.unseen ? 'charts.orange' : undefined,
        contextValue: r.settings.paused ? 'repo.paused' : 'repo',
        collapsible: 'expanded',
      };
    }
    case 'kind': {
      const c = node.counts;
      const open = c?.open;
      const description = node.matches
        ? `${node.matches.length} match${node.matches.length === 1 ? '' : 'es'}`
        : [open !== undefined ? `${open} open` : '', c?.unseen ? `${c.unseen} new` : '']
            .filter(Boolean)
            .join(' · ');
      return {
        id: `kind:${node.repo.id}:${node.kind}`,
        label: KIND_LABEL[node.kind],
        description: description || undefined,
        tooltip: `${KIND_LABEL[node.kind]} in ${node.repo.owner}/${node.repo.name}`,
        icon: KIND_ICON[node.kind],
        iconColor: c?.unseen ? 'charts.orange' : undefined,
        contextValue: `kind.${node.kind}`,
        collapsible: 'expanded',
      };
    }
    case 'group': {
      const g = GROUPS[node.group];
      return {
        id: `group:${node.repo.id}:${node.kind}:${node.group}`,
        label: g.label,
        description: node.count !== undefined ? String(node.count) : undefined,
        tooltip: g.hint,
        icon: node.group === 'backlog' ? 'archive' : 'history',
        contextValue: `group.${node.kind}.${node.group}`,
        collapsible: 'collapsed',
      };
    }
    case 'item': {
      const i = node.item;
      const t = node.triage;
      const ref = `${node.repo.owner}/${node.repo.name}#${i.number}`;
      const irrelevant = t && !t.relevant;
      const unseen = !i.seen && (ACTIVE_STATUSES as readonly string[]).includes(i.status);
      // Tags are the item's GitHub labels, as on GitHub's lists; status and triage live in the
      // icon colour, the hover card and the detail panel.
      const age = shortAge(i.ghUpdatedAt, now);
      const byline = [i.author ? `by ${i.author}` : '', age].filter(Boolean).join(' ');
      const description = [i.starred ? '★' : '', ...i.labels, byline].filter(Boolean).join(' · ');
      const kindName = i.kind === 'pr' ? 'Pull request' : 'Issue';
      const md = [
        `**#${i.number} ${escapeMarkdown(i.title)}**`,
        `$(${i.kind === 'pr' ? 'git-pull-request' : 'issues'}) ${kindName} by ${escapeMarkdown(i.author ?? 'unknown')} · ${escapeMarkdown(i.state)}` +
          (i.ghUpdatedAt ? ` · updated ${shortAge(i.ghUpdatedAt, now)} ago` : ''),
        i.labels.length ? `$(tag) ${i.labels.map(escapeMarkdown).join(' · ')}` : '',
        t
          ? `---\n\n**Triage:** ${t.relevant ? 'relevant' : 'not relevant'} · ${escapeMarkdown(t.category)} · ${escapeMarkdown(t.difficulty)}` +
            (t.summary ? `\n\n${escapeMarkdown(t.summary)}` : '') +
            (t.reason ? `\n\n_${escapeMarkdown(t.reason)}_` : '')
          : '',
        `---\n\nStatus: **${escapeMarkdown(i.status)}**${i.starred ? ' · ★ starred' : ''} · click for details`,
      ]
        .filter(Boolean)
        .join('\n\n');
      return {
        id: `item:${i.id}`,
        label: `#${i.number} ${i.title}`,
        description: description || undefined,
        tooltip: `${ref}\n${i.title}\n${kindName} by ${i.author ?? 'unknown'} · ${i.state}${i.labels.length ? `\nLabels: ${i.labels.join(', ')}` : ''}`,
        tooltipMarkdown: md,
        icon: STATUS_ICON[i.status] ?? (i.kind === 'pr' ? 'git-pull-request' : 'issues'),
        iconColor: irrelevant
          ? 'disabledForeground'
          : unseen
            ? 'charts.orange'
            : i.status === 'new'
              ? undefined
              : STATUS_COLOR[i.status],
        contextValue: `item.${i.kind}.${i.status}${i.starred ? '.starred' : ''}`,
        collapsible: 'none',
        command: { id: 'opencode.openItem', args: [node] },
      };
    }
    case 'message':
      return {
        id: `message:${node.key}`,
        label: node.text,
        icon: 'info',
        collapsible: 'none',
        command: node.command ? { id: node.command, args: [] } : undefined,
      };
  }
}

/** A repo's two tabs, as on GitHub: Issues, then Pull requests. */
export function repoChildren(repo: WireRepo, counts?: RepoCounts): Node[] {
  return (['issue', 'pr'] as const).map((kind): Node => ({
    type: 'kind',
    repo,
    kind,
    counts: counts?.byKind?.[kind],
  }));
}

/** In filter mode: one tab per kind that has matches (empty kinds are hidden). */
export function filteredRepoChildren(
  repo: WireRepo,
  matches: WireItem[],
  triage: Record<number, TriageSummary> = {},
): Node[] {
  return (['issue', 'pr'] as const).flatMap((kind): Node[] => {
    const mine = matches.filter((i) => i.kind === kind);
    return mine.length ? [{ type: 'kind', repo, kind, matches: mine, triage }] : [];
  });
}

/** A tab's active items, then its (collapsed) Backlog and Done & ignored groups. */
export function kindChildren(
  repo: WireRepo,
  kind: ItemKind,
  active: WireItem[],
  extra: { triage?: Record<number, TriageSummary>; counts?: ItemCounts } = {},
): Node[] {
  const count = (g: GroupKey) =>
    extra.counts ? GROUPS[g].statuses.reduce((n, st) => n + (extra.counts!.byStatus[st] ?? 0), 0) : undefined;
  return [
    ...active.map((item): Node => ({ type: 'item', repo, item, triage: extra.triage?.[item.id] })),
    { type: 'group', repo, kind, group: 'backlog', count: count('backlog') },
    { type: 'group', repo, kind, group: 'closed', count: count('closed') },
  ];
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
  'Text, #number, is:unseen|starred|relevant|irrelevant|issue|pr|open|closed, label:, status:, difficulty:, category:, author:';

/**
 * Parse a sidebar filter such as `is:unseen label:"good first issue" crash`.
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
        // Same definition as the badge and counts: open work you haven't looked at.
        return !item.seen && (ACTIVE_STATUSES as readonly string[]).includes(item.status);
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

/** Status bar text, e.g. `3 new · $0.42`. */
export function statusText(counts: { unseen: number }, spentUsd: number | null): string {
  const parts = [counts.unseen ? `${counts.unseen} new` : 'up to date'];
  if (spentUsd !== null) parts.push(`$${spentUsd.toFixed(2)}`);
  return parts.join(' · ');
}

/** The sidebar's only node while the daemon is not connected (rendered without calling it). */
export function offlineNode(state: 'connecting' | 'disconnected'): Node {
  return state === 'connecting'
    ? { type: 'message', key: 'connecting', text: 'Connecting to the openCODE daemon…' }
    : {
        type: 'message',
        key: 'offline',
        text: 'openCODE daemon offline. Click to connect.',
        command: 'opencode.refresh',
      };
}
