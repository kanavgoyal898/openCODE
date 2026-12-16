/**
 * What the dashboard reads from the daemon. Every call is one the `opencode` commands already
 * make; the dashboard adds no RPC methods.
 */
import type { WireClaudeLimits } from '../format.js';
import { RpcError, RpcErrorCode } from '@opencode/core/rpc';
import {
  ACTIVE_STATUSES,
  GROUPS,
  type GroupKey,
  type ItemKind,
  type RepoCounts,
  type TriageSummary,
  type WireItem,
  type WireRepo,
} from './model.js';

/** The slice of `RpcClient` the dashboard uses (tests pass a fake). */
export interface Conn {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  onNotification(fn: (method: string, params: unknown) => void): () => void;
  onClose(fn: (err?: Error) => void): () => void;
  close(): void;
}
export type Call = Conn['call'];

export interface DaemonStatus {
  version: string;
  queue: { running: number; pending: number };
  budget: { spentUsd: number; limitUsd: number | null };
  /** Absent from daemons older than the usage bars. */
  claudeLimits?: WireClaudeLimits | null;
}

export interface Overview {
  repos: WireRepo[];
  counts: Record<number, RepoCounts>;
  status: DaemonStatus | null;
}

export interface WireAnalysis {
  id: number;
  stage: string;
  model: string;
  costUsd: number;
  output: unknown;
  outputMd: string | null;
  userEdited?: boolean;
  /** Earlier texts, oldest first (absent from older daemons). */
  versions?: { outputMd: string | null; userEdited: boolean }[];
  createdAt: string;
}
export interface WireDraft {
  id: number;
  itemId: number;
  type: string;
  /** Issue drafts only. */
  title?: string | null;
  body: string;
  status: string;
  userEdited?: boolean;
  githubUrl?: string | null;
  postedAt?: string | null;
  updatedAt?: string;
}
export interface WireNote {
  id: number;
  body: string;
}
export interface Implementation {
  branch: string;
  worktree: string;
  commitSha: string | null;
  summary?: string;
  tests?: { passed: boolean | null } | null;
  /** The checks openCODE ran itself (absent on older records). */
  checks?: {
    kind: string;
    command: string;
    exitCode: number | null;
    timedOut: boolean;
    outputTail: string;
  }[];
  /** Files Claude wrote under paths the setup step keeps out of commits; absent on older records. */
  uncommittedWrites?: string[];
  /** Files Claude changed through commands couldn't be checked; absent on older records. */
  writesUnchecked?: boolean;
  /** The latest setup step (installing dependencies); absent on older records. */
  setup?: {
    kind: string;
    command: string;
    exitCode: number | null;
    timedOut: boolean;
    outputTail: string;
  } | null;
  fixRounds?: { round: number; costUsd: number; reason?: 'checks' | 'review' }[];
  fixStopped?: string | null;
  review?: {
    analysisId: number;
    verdict: 'ready' | 'needs-changes';
    mustFix: number;
    fixedInRound: number | null;
    stale?: boolean;
  } | null;
  reviewNote?: string | null;
  /** The user's one-off instructions the implementation ran with (ADR 0017). */
  instructions?: string;
  /** The latest review the user ran with instructions (`w` after `+`), kept apart from `review`. */
  askedReview?: {
    analysisId: number;
    instructions: string;
    verdict: 'ready' | 'needs-changes';
    mustFix: number;
  };
}

export interface Detail {
  item: WireItem;
  repo: WireRepo;
  analyses: WireAnalysis[];
  drafts: WireDraft[];
  notes: WireNote[];
  impl: Implementation | null;
  /** Every Claude run for the item, failed ones included (absent from older daemons). */
  spentUsd?: number;
  /** The item changed on GitHub after its current plan read it (absent from older daemons). */
  planOutdated?: boolean;
  /** Claude's suggested notes for the repo waiting for review (absent from older daemons). */
  suggestedNotes?: number;
}

/** One entry of an item's GitHub conversation (`items.thread`). */
export interface WireComment {
  key: string;
  kind: 'comment' | 'review' | 'review_comment';
  author: string | null;
  authorIsBot: boolean;
  /** OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE… */
  association: string | null;
  body: string;
  createdAt: string;
  path?: string;
  line?: number | null;
  /** Reviews: APPROVED, CHANGES_REQUESTED, COMMENTED. */
  reviewState?: string;
}

/** What the detail pane knows about the item's conversation. */
export type ThreadView =
  | { state: 'loading' }
  | { state: 'ok'; comments: WireComment[] }
  /** The daemon predates `items.thread`. */
  | { state: 'unsupported' }
  | { state: 'error'; message: string };

/** How many comments the dashboard asks for. */
export const THREAD_MAX = 40;

/** The item's conversation, or null when the daemon is too old to have `items.thread`. */
export const loadThread = (call: Call, itemId: number): Promise<WireComment[] | null> =>
  call<WireComment[]>('items.thread', { id: itemId, max: THREAD_MAX }).catch(optional(null));

/** `repos.details`: what GitHub says about a repository (read-only, cached by the daemon). */
export interface WireRepoDetails {
  description: string | null;
  stars: number;
  forks: number;
  watchers: number;
  openIssues: number;
  language: string | null;
  license: string | null;
  topics: string[];
  archived: boolean;
  pushedAt: string | null;
  htmlUrl: string;
  contributors: number | null;
}

/** Null from an older daemon without the method. */
export const loadRepoDetails = (call: Call, repoId: number): Promise<WireRepoDetails | null> =>
  call<WireRepoDetails>('repos.details', { id: repoId }).catch(optional(null));

/** `items.links`: an issue or PR linked to the one shown (read-only GitHub data). */
export interface WireLinkedItem {
  repo: string;
  number: number;
  kind: 'issue' | 'pr';
  title: string;
  state: 'open' | 'closed';
  merged: boolean;
  url: string;
  /** From the shown item's side: it closes the other, mentions it, or is mentioned there. */
  relation: 'closes' | 'mentions' | 'mentioned-in';
}

export type LinksView =
  | { state: 'loading' }
  | { state: 'ok'; links: WireLinkedItem[] }
  /** The daemon predates `items.links`. */
  | { state: 'unsupported' }
  | { state: 'error'; message: string };

/** Null from an older daemon without the method. */
export const loadLinks = (call: Call, itemId: number): Promise<WireLinkedItem[] | null> =>
  call<WireLinkedItem[]>('items.links', { id: itemId }).catch(optional(null));

const PAGE = 500;
/** Enough for any list a person scrolls through; filters search this many per repo. */
const MAX_ITEMS = 5000;

/** Only an older daemon without the method means "nothing"; anything else is a real error. */
const optional =
  <T>(fallback: T) =>
  (err: unknown): T => {
    if (err instanceof RpcError && err.code === RpcErrorCode.MethodNotFound) return fallback;
    throw err;
  };

export async function loadOverview(call: Call): Promise<Overview> {
  const [repos, status] = await Promise.all([
    call<WireRepo[]>('repos.list'),
    call<DaemonStatus>('status').catch(() => null),
  ]);
  const counts: Record<number, RepoCounts> = {};
  await Promise.all(
    repos.map(async (r) => {
      counts[r.id] = await call<RepoCounts>('items.counts', { repoId: r.id });
    }),
  );
  return { repos, counts, status };
}

/** Items of a repo with the given statuses (all statuses when omitted), newest activity first. */
export async function loadItems(
  call: Call,
  repoId: number,
  o: { statuses?: readonly string[]; kind?: ItemKind } = {},
): Promise<WireItem[]> {
  const out: WireItem[] = [];
  for (let offset = 0; offset < MAX_ITEMS; offset += PAGE) {
    const page = await call<WireItem[]>('items.list', {
      repoId,
      ...(o.statuses ? { status: [...o.statuses] } : {}),
      ...(o.kind ? { kind: o.kind } : {}),
      limit: PAGE,
      offset,
    });
    out.push(...page);
    if (page.length < PAGE) break;
  }
  return out;
}

/**
 * The top list and the open groups, read by the daemon in one transaction (`items.lists`), each
 * up to MAX_ITEMS: an item moving between them (Backlog to the top after a plan) is then never in
 * neither, nor in both.
 */
export async function loadLists(
  call: Call,
  repoId: number,
  kind: ItemKind,
  open: readonly GroupKey[],
): Promise<{ active: WireItem[]; groups: Partial<Record<GroupKey, WireItem[]>> }> {
  const [active, ...groups] =
    (await call<WireItem[][]>('items.lists', {
      repoId,
      lists: [{ status: [...ACTIVE_STATUSES] }, ...open.map((g) => ({ status: GROUPS[g].statuses, kind }))],
      limit: MAX_ITEMS,
    }).catch(
      // An older daemon (until restarted): list by list, as before, with the gap this closes.
      optional(null),
    )) ??
    (await Promise.all([
      loadItems(call, repoId, { statuses: ACTIVE_STATUSES }),
      ...open.map((g) => loadItems(call, repoId, { statuses: GROUPS[g].statuses, kind })),
    ]));
  return { active: active!, groups: Object.fromEntries(open.map((g, i) => [g, groups[i]!])) };
}

/** Latest triage per item, for the list's markers and the filter. */
export async function loadTriage(call: Call, itemIds: number[]): Promise<Record<number, TriageSummary>> {
  const out: Record<number, TriageSummary> = {};
  for (let i = 0; i < itemIds.length; i += 1000) {
    const part = await call<Record<number, TriageSummary>>('items.triage', {
      itemIds: itemIds.slice(i, i + 1000),
    }).catch(optional({}));
    Object.assign(out, part);
  }
  return out;
}

export async function loadDetail(call: Call, itemId: number): Promise<Detail> {
  const [d, impl] = await Promise.all([
    call<Omit<Detail, 'impl'>>('items.get', { id: itemId }),
    call<{ record: Implementation } | null>('implement.get', { itemId }).catch(optional(null)),
  ]);
  return { ...d, impl: impl?.record ?? null };
}

/** Daemon events that mean the lists or the selected item may be stale. */
export const REFRESH_EVENTS = new Set([
  'item.changed',
  'item.analyzed',
  'item.new',
  'repo.polled',
  'repo.changed',
  'queue.changed',
]);
