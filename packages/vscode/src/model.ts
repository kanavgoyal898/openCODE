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
}

export type Node =
  | { type: 'repo'; repo: WireRepo }
  | { type: 'group'; repo: WireRepo; group: GroupKey }
  | { type: 'item'; repo: WireRepo; item: WireItem }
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
  /** Codicon id. */
  icon?: string;
  contextValue?: string;
  collapsible: 'none' | 'collapsed' | 'expanded';
  /** Command run on click. */
  command?: { id: string; args: unknown[] };
}

const STATUS_ICON: Record<string, string> = {
  new: 'circle-filled',
  triaged: 'search',
  analyzed: 'lightbulb',
  approved: 'check',
  implementing: 'tools',
  done: 'pass',
  ignored: 'circle-slash',
  backlog: 'archive',
};

export function view(node: Node): NodeView {
  switch (node.type) {
    case 'repo': {
      const r = node.repo;
      const flags = [r.settings.paused ? 'paused' : '', r.settings.lazy ? 'lazy' : '']
        .filter(Boolean)
        .join(', ');
      return {
        id: `repo:${r.id}`,
        label: `${r.owner}/${r.name}`,
        description: flags || undefined,
        tooltip: `${r.owner}/${r.name}${r.lastPolledAt ? `\nLast polled ${new Date(r.lastPolledAt).toLocaleString()}` : ''}`,
        icon: r.settings.paused ? 'debug-pause' : 'repo',
        contextValue: r.settings.paused ? 'repo.paused' : 'repo',
        collapsible: 'expanded',
      };
    }
    case 'group': {
      const g = GROUPS[node.group];
      return {
        id: `group:${node.repo.id}:${node.group}`,
        label: g.label,
        tooltip: g.hint,
        icon: node.group === 'backlog' ? 'archive' : 'history',
        contextValue: `group.${node.group}`,
        collapsible: 'collapsed',
      };
    }
    case 'item': {
      const i = node.item;
      const ref = `${node.repo.owner}/${node.repo.name}#${i.number}`;
      return {
        id: `item:${i.id}`,
        label: `${i.seen ? '' : '● '}#${i.number} ${i.title}`,
        description: `${i.kind === 'pr' ? 'PR · ' : ''}${i.status}${i.starred ? ' ★' : ''}`,
        tooltip: `${ref}\n${i.title}\n${i.kind === 'pr' ? 'Pull request' : 'Issue'} by ${i.author ?? 'unknown'} · ${i.state}${i.labels.length ? `\nLabels: ${i.labels.join(', ')}` : ''}`,
        icon:
          i.kind === 'pr' && i.status === 'new'
            ? 'git-pull-request'
            : (STATUS_ICON[i.status] ?? 'circle-outline'),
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

/** Items directly under a repo node, then its (collapsed) groups. */
export function repoChildren(repo: WireRepo, active: WireItem[]): Node[] {
  return [
    ...active.map((item): Node => ({ type: 'item', repo, item })),
    { type: 'group', repo, group: 'backlog' },
    { type: 'group', repo, group: 'closed' },
  ];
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
