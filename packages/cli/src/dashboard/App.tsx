import {
  checksHash,
  failedCheckKinds,
  draftBodyHash,
  MAX_INSTRUCTIONS_CHARS,
  cleanInstructions,
  draftText,
  normalizeDraftText,
  RpcError,
  RpcErrorCode,
} from '@opencode/core/rpc';
import { Box, Text, useApp, useInput, useWindowSize, type Key } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { describeError } from '../errors.js';
import { issueEditText, parseIssueEdit } from '../issue-draft.js';
import { UsageError } from '../refs.js';
import {
  limitLines,
  limitsCompact,
  revertMessage,
  sandboxNote,
  showDiff,
  spendOf,
  usd,
  type WireClaudeLimits,
} from '../format.js';
import {
  loadDetail,
  loadItems,
  loadLists,
  loadOverview,
  loadRepoDetails,
  loadLinks,
  loadThread,
  loadTriage,
  REFRESH_EVENTS,
  type Conn,
  type Detail,
  type Implementation,
  type Overview,
  type ThreadView,
  type LinksView,
  type WireDraft,
} from './data.js';
import {
  clean,
  detailLines,
  implementStopped,
  line1,
  postableDraft,
  prDraft,
  proposedIssues,
  reproductionOf,
  reproductionVerdictText,
  workable,
  wrapLines,
  type Line,
  type LineTone,
} from './detail.js';
import {
  buildRows,
  FILTER_HELP,
  isEmptyFilter,
  isUnseen,
  KIND_LABEL,
  KINDS,
  matchesFilter,
  parseFilter,
  repoMeta,
  repoRowIndex,
  repoTree,
  progressOf,
  rowText,
  windowByHeight,
  type GroupKey,
  type Row,
  type TriageSummary,
  type WireItem,
  type WireRepo,
} from './model.js';
import { fitHints, footerHints, HELP_ROWS } from './keys.js';
import { paneLayout } from './layout.js';
import { repoPanelLines, type RepoDetailsView } from './repo-panel.js';
import { memoryEntries, memoryLines, type MemoryData, type MemoryNote } from './memory.js';
import type { MouseListener } from './mouse.js';
import {
  busyLine,
  busyPhase,
  initialState,
  reducer,
  type Action,
  type Confirm,
  type MemoryMode,
  type Mode,
  type Pane,
  type PromptKind,
} from './state.js';

export interface DashboardProps {
  connect: () => Promise<Conn>;
  /** Open a URL in the browser. */
  openUrl: (url: string) => Promise<void>;
  /** Edit text in `$EDITOR` (the dashboard hands the terminal over meanwhile). */
  edit: (text: string, fileName: string) => Promise<string>;
  version: string;
  /** Ring the terminal bell (new analysis results). */
  bell?: () => void;
  /** Delay before marking the shown item as seen. */
  seenAfterMs?: number;
  /** How long the cursor rests on an item before its comments are fetched from GitHub. */
  threadAfterMs?: number;
  /** First reconnect delay; doubles up to 30 s. */
  reconnectMs?: number;
  /** Subscribe to mouse events (dragging the repos pane's edge); returns the unsubscribe. */
  mouse?: (listener: MouseListener) => () => void;
}

type ConnState = 'connecting' | 'connected' | 'disconnected';

/** Wide terminals show repos, items and the detail side by side. */

const TONE: Record<LineTone, { color?: string; bold?: boolean; dimColor?: boolean }> = {
  title: { bold: true },
  heading: { bold: true, color: 'cyan' },
  dim: { dimColor: true },
  accent: { color: 'blue' },
  success: { color: 'green' },
  warn: { color: 'yellow' },
  danger: { color: 'red' },
  code: { color: 'cyan' },
  label: { color: 'magenta' },
};

const PROMPT: Record<PromptKind, { title: string; hint: string }> = {
  filter: { title: 'Filter', hint: FILTER_HELP },
  refine: { title: 'How should the plan change?', hint: 'e.g. keep it smaller; no new dependencies' },
  note: { title: 'New note', hint: 'a fact Claude should know, e.g. tests need NODE_ENV=test' },
  addRepo: { title: 'Watch a repo', hint: 'owner/name' },
};

/** A prompt's label: a question stands as it is, anything else gets a colon. */
const promptLabel = (title: string) => (title.endsWith('?') ? title : `${title}:`);

export function Dashboard(props: DashboardProps) {
  const { exit, suspendTerminal } = useApp();
  const { columns, rows: termRows } = useWindowSize();
  const [ui, setUi] = useState(initialState);
  /**
   * The state after every action sent so far. `ui` catches up on the next render; until it does,
   * keys wait in `typeAhead` (see `useInput` below), so none is handled against a stale screen.
   */
  const latest = useRef(ui);
  const typeAhead = useRef<[string, Key][]>([]);
  const dispatch = useCallback((a: Action) => {
    const next = reducer(latest.current, a);
    if (next === latest.current) return;
    // A confirmation is answered only with keys pressed once it is on screen: anything typed
    // ahead (a "y" right after "a", a paste) is dropped, never replayed into the dialog.
    // That holds for a confirmation opened from another one (x on "File this issue?" asks to discard).
    if (next.mode.type === 'confirm' && next.mode !== latest.current.mode) typeAhead.current = [];
    latest.current = next;
    setUi(next);
  }, []);
  /** False from handling a key until the render after it: keys can change more than `ui`. */
  const rendered = useRef(true);
  const [, forceRender] = useState(0);
  const [conn, setConn] = useState<Conn | null>(null);
  const [connState, setConnState] = useState<ConnState>('connecting');
  /** The repos pane's width once the user has resized it ([ ] or a mouse drag); saved in config. */
  const [reposWidth, setReposWidth] = useState<number>();
  /** The width config holds (null: unknown), so an unchanged one isn't saved again. */
  const savedReposWidth = useRef<number | 'auto' | null>(null);
  /** The width the user chose in this session, saved or not. */
  const chosenReposWidth = useRef<number | undefined>(undefined);
  const reposWidthRef = useRef(reposWidth);
  reposWidthRef.current = reposWidth;
  const saveReposWidth = (c: Conn | null | undefined, w: number) => {
    if (!c || w === savedReposWidth.current) return;
    savedReposWidth.current = w;
    // Saved at once, not after a pause, so quitting right after a resize can't lose it.
    c.call('config.update', { patch: { dashboard: { reposWidth: w } } }).catch((err: unknown) => {
      savedReposWidth.current = null;
      toast(describeError(err), 'error');
    });
  };
  const [connError, setConnError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [active, setActive] = useState<Record<number, WireItem[]>>({});
  const [groups, setGroups] = useState<Record<string, WireItem[]>>({});
  /** Matches for the filter `key` (`repoId:query`); older results never show for a newer query. */
  const [filtered, setFiltered] = useState<{ key: string; items: WireItem[] } | null>(null);
  const [triage, setTriage] = useState<Record<number, TriageSummary>>({});
  const [detail, setDetail] = useState<Detail | null>(null);
  /** The conversation of the item it names; a reply for an item no longer shown is ignored. */
  const [thread, setThread] = useState<{ itemId: number; view: ThreadView } | null>(null);
  const [links, setLinks] = useState<{ itemId: number; view: LinksView } | null>(null);
  const [repoDetails, setRepoDetails] = useState<{ repoId: number; view: RepoDetailsView } | null>(null);
  const [allComments, setAllComments] = useState(false);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  const toast = useCallback(
    (text: string, tone: 'info' | 'success' | 'error' = 'info') => dispatch({ type: 'toast', text, tone }),
    [],
  );

  // Relative times ("queued 3m ago", "polled 2m ago") redraw once a minute even when nothing changes.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setClock(Date.now()), 60_000);
    t.unref?.();
    return () => clearInterval(t);
  }, []);
  // While an action runs, its elapsed time in the status line counts every second. A clock of its
  // own, so the per-minute views (detail, memory) aren't rebuilt each second.
  const [busyClock, setBusyClock] = useState(() => Date.now());
  const running = Object.keys(ui.busy).length > 0;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setBusyClock(Date.now()), 1_000);
    t.unref?.();
    return () => clearInterval(t);
  }, [running]);

  // ------------------------------------------------------------ connection

  const propsRef = useRef(props);
  propsRef.current = props;
  useEffect(() => {
    let disposed = false;
    let current: Conn | null = null;
    let timer: NodeJS.Timeout | undefined;
    let refreshTimer: NodeJS.Timeout | undefined;
    let delay = props.reconnectMs ?? 1000;
    const attempt = async () => {
      setConnState('connecting');
      let c: Conn | undefined;
      try {
        c = await propsRef.current.connect();
        if (disposed) return c.close();
        c.onNotification((method, params) => {
          if (method === 'job.progress') {
            // Only for display, and not a reason to refresh: a phase changes nothing stored.
            const p = params as { itemId?: unknown; phase?: unknown; user?: unknown };
            if (typeof p.itemId === 'number' && typeof p.phase === 'string')
              dispatch({
                type: 'phase',
                itemId: p.itemId,
                phase: p.phase,
                ...(typeof p.user === 'boolean' ? { user: p.user } : {}),
              });
            return;
          }
          if (method === 'queue.changed') {
            const p = params as { userItems?: unknown };
            const items = Array.isArray(p.userItems) && p.userItems.every((i) => typeof i === 'number');
            dispatch({ type: 'queue', ...(items ? { userItems: p.userItems as number[] } : {}) });
          }
          if (!REFRESH_EVENTS.has(method)) return;
          if (method === 'item.new') {
            const p = params as { items?: { ref?: string; title?: string }[] };
            const items = p.items ?? [];
            const first = items[0];
            if (first) {
              dispatch({
                type: 'toast',
                text:
                  items.length === 1
                    ? `New: ${line1(first.ref ?? '')} ${line1(first.title ?? '')} (t triage · p plan)`
                    : `${items.length} new items, e.g. ${line1(first.ref ?? '')} ${line1(first.title ?? '')}`,
                tone: 'info',
              });
              propsRef.current.bell?.();
            }
          }
          if (method === 'item.analyzed') {
            const p = params as { ref?: string; title?: string; summary?: string; planHeld?: unknown };
            const held = typeof p.planHeld === 'string' ? ` (${line1(p.planHeld)})` : '';
            dispatch({
              type: 'toast',
              text: `Analysed ${p.ref ?? ''}: ${line1(p.summary ?? p.title ?? '')}${held}`,
              tone: 'info',
            });
            propsRef.current.bell?.();
          }
          // Events arrive in bursts (a poll touches many items): refresh once.
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(refresh, 250);
        });
        const mine = c;
        c.onClose(() => {
          if (disposed || current !== mine) return;
          current = null;
          setConn(null);
          setConnState('disconnected');
          dispatch({ type: 'disconnected' });
          schedule();
        });
        await c.call('subscribe');
        current = c;
        delay = propsRef.current.reconnectMs ?? 1000;
        setConn(c);
        setConnError(null);
        setConnState('connected');
        refresh();
        // The repos pane width saved by an earlier session (an older daemon has no such key). A
        // width the user chose in this session wins: it was never saved, or is newer than this.
        c.call<{ dashboard?: { reposWidth?: unknown } }>('config.get').then(
          (cfg) => {
            const w = cfg.dashboard?.reposWidth;
            savedReposWidth.current = typeof w === 'number' ? w : 'auto';
            const chosen = chosenReposWidth.current;
            if (chosen === undefined) setReposWidth(typeof w === 'number' ? w : undefined);
            else saveReposWidth(c, chosen);
          },
          () => {},
        );
      } catch (err) {
        // A socket that connected but failed to subscribe is never adopted: close it, or each
        // retry would leave another listener behind (duplicate refreshes, toasts and bells).
        if (c && current !== c) c.close();
        if (disposed) return;
        setConnError(describeError(err));
        setConnState('disconnected');
        schedule();
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void attempt(), delay);
      delay = Math.min(delay * 2, 30_000);
    };
    void attempt();
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(refreshTimer);
      current?.close();
    };
  }, [props.reconnectMs, refresh]);

  // ------------------------------------------------------------ data

  const repos = overview?.repos ?? [];
  const collapsedOwners = useMemo(() => new Set(ui.collapsedOwners), [ui.collapsedOwners]);
  const tree = useMemo(() => repoTree(repos, collapsedOwners), [repos, collapsedOwners]);
  // A repo added or removed elsewhere must not move the cursor to another repo (the next space
  // or R would act on it). The cursor's target is the repo or the owner's row it is on, so a
  // refresh or a fold keeps it there. Found while rendering the new tree, not in an effect after:
  // for that one render the old index held another row, whose lists began to load.
  const followingRepo = useRef<{ repoId: number } | { owner: string } | undefined>(undefined);
  const followedTree = useRef(tree);
  let repoIndex = ui.repoIndex;
  if (tree !== followedTree.current && followingRepo.current !== undefined) {
    const f = followingRepo.current;
    let index: number;
    if ('repoId' in f) {
      const r = repos.find((x) => x.id === f.repoId);
      index = r ? repoRowIndex(tree, r) : -1;
    } else {
      const o = f.owner.toLowerCase();
      index = tree.findIndex((t) => t.type === 'owner' && t.owner.toLowerCase() === o);
      // The owner may be down to one repo, now a row of its own.
      if (index < 0) index = tree.findIndex((t) => t.type === 'repo' && t.repo.owner.toLowerCase() === o);
    }
    if (index >= 0) repoIndex = index;
  }
  const repoRow = tree[Math.min(repoIndex, Math.max(0, tree.length - 1))];
  // On an owner's row the items pane keeps the repo the cursor was last on.
  const lastRepoId = useRef<number | undefined>(undefined);
  const ownerRepos = (owner: string) =>
    repos
      .filter((r) => r.owner.toLowerCase() === owner.toLowerCase())
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  // The last repo only if it is one of this owner's; otherwise the owner's first.
  const repo =
    repoRow?.type === 'repo'
      ? repoRow.repo
      : repoRow
        ? (ownerRepos(repoRow.owner).find((r) => r.id === lastRepoId.current) ?? ownerRepos(repoRow.owner)[0])
        : undefined;
  if (repoRow?.type === 'repo') lastRepoId.current = repoRow.repo.id;
  /** Repo keys (space, u, R, m) in the Repositories pane need the cursor on a repo, not an owner. */
  const repoUnderCursor = ui.pane !== 'repos' || repoRow?.type === 'repo';
  const repoId = repo?.id;
  const filter = useMemo(() => parseFilter(ui.filter), [ui.filter]);
  const filtering = !isEmptyFilter(filter);

  /** Run a load; connection errors are shown in the header, others as a toast. */
  const load = useCallback(
    (fn: (c: Conn) => Promise<void>) => {
      if (!conn) return;
      fn(conn).catch((err: unknown) => toast(describeError(err), 'error'));
    },
    [conn, toast],
  );

  useEffect(() => load(async (c) => setOverview(await loadOverview(c.call.bind(c)))), [load, tick]);

  const openGroups = ui.open[ui.kind];
  const listsRead = useRef(0);
  useEffect(() => {
    if (repoId === undefined) return;
    const read = ++listsRead.current;
    load(async (c) => {
      const call = c.call.bind(c);
      // One read for the top list and the open groups: two reads apart could miss an item that
      // moved between them (Backlog to the top after a plan), and the cursor lost it.
      const { active: items, groups: grouped } = await loadLists(call, repoId, ui.kind, openGroups);
      if (read !== listsRead.current) return; // a newer read is coming: this one is older
      setActive((a) => ({ ...a, [repoId]: items }));
      setGroups((cur) => ({
        ...cur,
        ...Object.fromEntries(Object.entries(grouped).map(([g, v]) => [`${repoId}:${ui.kind}:${g}`, v])),
      }));
      const t = await loadTriage(
        call,
        items.map((i) => i.id),
      );
      setTriage((cur) => ({ ...cur, ...t }));
    });
  }, [load, tick, repoId, ui.kind, openGroups]);

  const filterKey = `${repoId}:${ui.filter}`;
  useEffect(() => {
    if (repoId === undefined || !filtering) return setFiltered(null);
    load(async (c) => {
      const call = c.call.bind(c);
      const items = await loadItems(call, repoId);
      const t = await loadTriage(
        call,
        items.map((i) => i.id),
      );
      setTriage((cur) => ({ ...cur, ...t }));
      setFiltered({ key: filterKey, items: items.filter((i) => matchesFilter(i, t[i.id], filter)) });
    });
  }, [load, tick, repoId, filtering, filter, filterKey]);

  const rows: Row[] = useMemo(
    () =>
      !repo
        ? []
        : filtering && filtered?.key !== filterKey
          ? [{ type: 'empty', text: 'Searching…' }]
          : buildRows({
              kind: ui.kind,
              active: active[repo.id] ?? [],
              groups: Object.fromEntries(
                openGroups.map((g) => [g, groups[`${repo.id}:${ui.kind}:${g}`]]).filter(([, v]) => v),
              ),
              open: new Set(openGroups),
              counts: overview?.counts[repo.id]?.byKind?.[ui.kind],
              ...(filtering && filtered ? { filtered: filtered.items } : {}),
            }),
    [repo, ui.kind, active, groups, openGroups, overview, filtering, filtered, filterKey],
  );
  useEffect(
    () => dispatch({ type: 'clamp', repos: tree.length, rows: rows.length }),
    [tree.length, rows.length],
  );

  // When the list changes underneath (an item moved from Backlog to the top after planning, a
  // poll added items), keep the cursor on the same item. Found while rendering the new rows, not
  // in an effect after: for that one render the old index held another row, and the detail
  // emptied and loaded again.
  const following = useRef<number | undefined>(undefined);
  const followedRows = useRef(rows);
  let rowIndex = ui.rowIndex;
  if (rows !== followedRows.current && following.current !== undefined) {
    const index = rows.findIndex((r) => r.type === 'item' && r.item.id === following.current);
    if (index >= 0) rowIndex = index;
  }
  const row = rows[rowIndex];
  const selected = row?.type === 'item' ? row.item : undefined;
  const selectedId = selected?.id;
  useEffect(() => {
    followedRows.current = rows;
    if (rowIndex !== ui.rowIndex) dispatch({ type: 'select', index: rowIndex, max: rows.length });
  }, [rows]);
  useEffect(() => {
    following.current = selectedId;
  }, [selectedId]);
  // The repos' cursor (see followingRepo): the stored index catches up after the render.
  useEffect(() => {
    followedTree.current = tree;
    if (repoIndex !== ui.repoIndex) dispatch({ type: 'selectRepo', index: repoIndex, max: tree.length });
  }, [tree]);
  // Keyed on what the cursor is on (an owner's row or a repo), not on every new repo object.
  const followKey = repoRow?.type === 'owner' ? `o:${repoRow.owner}` : `r:${repoId}`;
  useEffect(() => {
    followingRepo.current =
      repoRow?.type === 'owner' ? { owner: repoRow.owner } : repoId === undefined ? undefined : { repoId };
  }, [followKey]);

  useEffect(() => {
    if (selectedId === undefined) return setDetail(null);
    const t = setTimeout(
      () => load(async (c) => setDetail(await loadDetail(c.call.bind(c), selectedId))),
      80,
    );
    return () => clearTimeout(t);
  }, [load, tick, selectedId]);

  // Looking at an item for a moment marks it seen, as opening it did in the old sidebar.
  const shownId = detail?.item.id === selectedId ? selectedId : undefined;
  const shownUnseen = detail ? !detail.item.seen : false;
  /** The item the user just marked unseen (U): not marked seen again while it stays selected. */
  const keptUnseen = useRef<number | undefined>(undefined);
  useEffect(() => {
    // Only another item resets it (the selection is briefly empty while the lists reload).
    if (selectedId !== undefined && keptUnseen.current !== selectedId) keptUnseen.current = undefined;
  }, [selectedId]);
  useEffect(() => {
    if (shownId === undefined || !shownUnseen || keptUnseen.current === shownId) return;
    const t = setTimeout(
      () =>
        // The daemon's item.changed event refreshes the lists.
        load(async (c) => {
          await c.call('items.update', { id: shownId, patch: { seen: true } });
        }),
      props.seenAfterMs ?? 1500,
    );
    return () => clearTimeout(t);
  }, [load, shownId, shownUnseen, props.seenAfterMs]);

  // Comments come from GitHub, so fetch them only once the cursor rests on an item (the daemon
  // caches them per GitHub update), and again when the item changes there.
  const wantsThread =
    shownId !== undefined && !!detail && (detail.item.kind === 'pr' || (detail.item.commentsCount ?? 0) > 0);
  const shownUpdatedAt = detail?.item.ghUpdatedAt;
  useEffect(() => setAllComments(false), [selectedId]);
  useEffect(() => {
    if (!wantsThread || !conn || shownId === undefined) return;
    const id = shownId;
    // Once the cursor moves on, a reply still in flight is dropped: it must not replace the
    // comments of the item shown now.
    let live = true;
    const t = setTimeout(() => {
      setThread((prev) => (prev?.itemId === id ? prev : { itemId: id, view: { state: 'loading' } }));
      loadThread(conn.call.bind(conn), id).then(
        (comments) => {
          if (live)
            setThread({ itemId: id, view: comments ? { state: 'ok', comments } : { state: 'unsupported' } });
        },
        (err: unknown) => {
          if (!live) return;
          // Keep comments already shown; a refresh that fails shouldn't blank them.
          setThread((prev) =>
            prev?.itemId === id && prev.view.state === 'ok'
              ? prev
              : { itemId: id, view: { state: 'error', message: describeError(err) } },
          );
        },
      );
    }, props.threadAfterMs ?? 600);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [conn, wantsThread, shownId, shownUpdatedAt, props.threadAfterMs]);
  // Linked issues and PRs: like the comments, fetched once the cursor rests on an item. Any item
  // can be mentioned elsewhere, so this doesn't wait for comments.
  const hasDetail = !!detail;
  useEffect(() => {
    if (!conn || shownId === undefined || !hasDetail) return;
    const id = shownId;
    let live = true;
    const t = setTimeout(() => {
      loadLinks(conn.call.bind(conn), id).then(
        (found) => {
          if (live)
            setLinks({ itemId: id, view: found ? { state: 'ok', links: found } : { state: 'unsupported' } });
        },
        (err: unknown) => {
          if (!live) return;
          setLinks((prev) =>
            prev?.itemId === id && prev.view.state === 'ok'
              ? prev
              : { itemId: id, view: { state: 'error', message: describeError(err) } },
          );
        },
      );
    }, props.threadAfterMs ?? 600);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [conn, shownId, hasDetail, shownUpdatedAt, props.threadAfterMs]);
  const linksView = links && links.itemId === shownId ? links.view : undefined;
  // The selected repo's details, fetched once the cursor rests on it (the daemon caches them).
  useEffect(() => {
    if (!conn || repoId === undefined) return;
    const id = repoId;
    let live = true;
    const t = setTimeout(() => {
      loadRepoDetails(conn.call.bind(conn), id).then(
        (details) => {
          if (live)
            setRepoDetails({
              repoId: id,
              view: details ? { state: 'ok', details } : { state: 'unsupported' },
            });
        },
        (err: unknown) => {
          if (live) setRepoDetails({ repoId: id, view: { state: 'error', message: describeError(err) } });
        },
      );
    }, props.threadAfterMs ?? 600);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [conn, repoId, props.threadAfterMs]);
  const repoDetailsView: RepoDetailsView =
    repoDetails && repoDetails.repoId === repoId ? repoDetails.view : { state: 'loading' };
  const threadView = useMemo<ThreadView | undefined>(
    () => (wantsThread ? (thread?.itemId === shownId ? thread.view : { state: 'loading' }) : undefined),
    [wantsThread, thread, shownId],
  );

  // Toasts fade after a while (errors stay a little longer).
  useEffect(() => {
    if (!ui.toast) return;
    const t = setTimeout(() => dispatch({ type: 'clearToast' }), ui.toast.tone === 'error' ? 8000 : 5000);
    return () => clearTimeout(t);
  }, [ui.toast]);

  // The Memory view's data, reloaded on every refresh while it is open.
  const memMode = ui.mode.type === 'memory' ? ui.mode : null;
  const memRepoId = memMode?.repoId;
  const [memory, setMemory] = useState<{ repoId: number; data: MemoryData } | null>(null);
  useEffect(() => {
    if (memRepoId === undefined) return;
    load(async (c) => {
      try {
        const data = await c.call<MemoryData>('memory.get', { repoId: memRepoId });
        setMemory({ repoId: memRepoId, data });
      } catch (err) {
        // An older daemon: close the view once, with the fix, instead of retrying every refresh.
        if (err instanceof RpcError && err.code === RpcErrorCode.MethodNotFound) {
          dispatch({ type: 'mode', mode: { type: 'normal' } });
          return toast('The daemon is older than this dashboard: run `opencode daemon restart`.', 'error');
        }
        throw err;
      }
    });
  }, [load, memRepoId, tick, toast]);
  const memData = memory && memory.repoId === memRepoId ? memory.data : null;
  const memNotes: MemoryNote[] = useMemo(
    () => (memData && memMode ? memoryEntries(memData, memMode.itemId) : []),
    [memData, memMode],
  );
  // Keys act on the clamped cursor: keep the stored one in range too (dialogs return to it).
  useEffect(() => {
    // Only while the Memory view is still what's on screen: a key handled before this effect ran
    // (a opens a prompt) must not be undone by writing back the mode this render saw.
    if (latest.current.mode !== memMode) return;
    if (memMode && memData && memNotes.length && memMode.cursor > memNotes.length - 1)
      dispatch({ type: 'mode', mode: { ...memMode, cursor: memNotes.length - 1 } });
  }, [memMode, memData, memNotes.length]);

  // ------------------------------------------------------------ layout

  const repoLabel = Math.max(
    0,
    ...tree.map((t) =>
      t.type === 'owner' ? t.owner.length + String(t.count).length + 5 : repoLabelText(t).length + 2,
    ),
  );
  const layout = paneLayout(columns, ui.pane, repoLabel, reposWidth);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  /**
   * Show the repos pane `raw` columns wide (undefined: fit the names); the layout keeps it within
   * bounds. `save` (three panes only) makes it the user's width, kept for next time.
   */
  const resizeRepos = (raw: number | undefined, save: boolean) => {
    if (!save || raw === undefined) return setReposWidth(raw);
    const w = paneLayout(columns, ui.pane, repoLabel, raw).repos;
    setReposWidth(w);
    chosenReposWidth.current = w;
    saveReposWidth(conn, w);
  };
  const resizeRef = useRef(resizeRepos);
  resizeRef.current = resizeRepos;
  /** A drag of the border between the repos and the items: the width before it, and now. */
  const drag = useRef<{ before: number | undefined; start: number; to: number } | null>(null);
  const { mouse } = props;
  useEffect(
    () =>
      mouse?.((e) => {
        const l = layoutRef.current;
        const d = drag.current;
        if (latest.current.mode.type !== 'normal' || l.show.length < 3) {
          // A dialog opened or the terminal narrowed mid-drag: the drag is cancelled.
          if (d) resizeRef.current(d.before, false);
          drag.current = null;
          return;
        }
        // The repos pane's right border is column `l.repos`, the items pane's left one the next.
        if (e.type === 'press') {
          const onEdge = e.button === 0 && (e.x === l.repos || e.x === l.repos + 1);
          drag.current = onEdge ? { before: reposWidthRef.current, start: l.repos, to: l.repos } : null;
        } else if (e.type === 'release') {
          // A click that didn't move the border keeps the width as it was (`auto` stays `auto`).
          if (d && d.to !== d.start) resizeRef.current(d.to, true);
          drag.current = null;
        } else if (d) {
          d.to = e.x;
          resizeRef.current(e.x, false);
        }
      }),
    [mouse],
  );
  const bodyHeight = Math.max(6, termRows - 3);
  /** Content rows inside a pane: the border takes 2, the title 1 and the space under it 1. */
  const innerHeight = bodyHeight - 4;
  const itemsWidth = layout.items;
  const detailWidth = layout.detail;
  const detailCols = detailWidth - 4;
  /** Always from the item's own repo, never the selected one: dialogs must name the real target. */
  const itemRef = (i: WireItem) => {
    const r = repos.find((x) => x.id === i.repoId);
    return r ? `${r.owner}/${r.name}#${i.number}` : `#${i.number}`;
  };
  /** What runs on the shown item, with what its job is doing now. */
  const runningHere = detail ? ui.busy[itemRef(detail.item)] : undefined;
  const phaseHere = runningHere && busyPhase(runningHere, ui);
  const lines: Line[] = useMemo(
    () =>
      detail && detail.item.id === selectedId
        ? wrapLines(
            detailLines(detail, Math.max(clock, Date.now()), {
              ...(threadView ? { thread: threadView } : {}),
              ...(linksView ? { links: linksView } : {}),
              ...(ui.staged[detail.item.id] ? { staged: ui.staged[detail.item.id] } : {}),
              ...(ui.lastRun[detail.item.id] ? { lastRun: ui.lastRun[detail.item.id] } : {}),
              ...(runningHere
                ? { running: { ...runningHere, ...(phaseHere ? { phase: phaseHere } : {}) } }
                : {}),
              allComments,
            }),
            detailCols,
          )
        : wrapLines(
            [
              {
                text: selected ? 'Loading…' : 'Select an item to see its triage, plan and drafts.',
                tone: 'dim',
              },
            ],
            detailCols,
          ),
    [
      detail,
      selectedId,
      selected,
      detailCols,
      clock,
      threadView,
      linksView,
      allComments,
      ui.staged,
      ui.lastRun,
      ui.busy,
      ui.phases,
      ui.activeItems,
      repos, // itemRef reads them: the busy slot is `owner/name#n` only once they are loaded
    ],
  );
  const viewLines: Line[] = useMemo(
    () =>
      ui.mode.type === 'view'
        ? wrapLines(
            ui.mode.lines.map((text) => ({ text })),
            columns - 4,
          )
        : [],
    [ui.mode, columns],
  );
  /** The Memory view, wrapped, with the selected note's first line (to keep it in view). */
  const memView = useMemo(() => {
    if (!memMode || !memData) return null;
    const v = memoryLines(memData, { ...memMode, now: Math.max(clock, Date.now()) });
    const out: Line[] = [];
    let cursorLine = 0;
    v.lines.forEach((l, i) => {
      if (i === v.cursorLine) cursorLine = out.length;
      out.push(...wrapLines([l], columns - 4));
    });
    return { lines: out, cursorLine };
  }, [memMode, memData, columns, clock]);
  const confirm = ui.mode.type === 'confirm' ? confirmContent(ui.mode.confirm) : null;
  const confirmLines: Line[] = confirm
    ? wrapLines(
        confirm.lines.map((text) => ({ text })),
        columns - 4,
      )
    : [];
  // The title names the target (repo, issue, branch): wrapped, never cut off.
  const confirmTitle: Line[] = confirm ? wrapLines([{ text: confirm.title }], columns - 4) : [];
  /** Rows for the dialog body: the frame (2), the title, a blank line and the key line. */
  const confirmRows = Math.max(1, bodyHeight - 4 - confirmTitle.length);
  const maxConfirmScroll = Math.max(0, confirmLines.length - confirmRows);
  const maxScroll = Math.max(0, lines.length - innerHeight);
  const maxDialogScroll = Math.max(
    0,
    (ui.mode.type === 'view' ? viewLines.length : ui.mode.type === 'help' ? HELP_ROWS.length : 0) -
      innerHeight,
  );
  const visiblePanes: readonly Pane[] = ['repos', 'items', 'detail'];

  // ------------------------------------------------------------ actions

  const busy = useRef(new Set<string>());
  /** Repos (`owner/name`) being removed: their items take no new action meanwhile. */
  const removing = useRef(new Set<string>());
  /**
   * Run a daemon action, report its outcome, then refresh. One at a time per item (`on.ref`), so a
   * second key on a busy item is refused (staged instructions reach one run only); other items and
   * actions that aren't about an item (one at a time among themselves) go on meanwhile.
   */
  const act = useCallback(
    /** `on.key`: a Claude run on the item; its failure is kept for the retry hint, with the key. */
    async (
      label: string,
      fn: (c: Conn) => Promise<string | void>,
      on?: { ref: string; itemId?: number; key?: string; stoppable?: boolean; slot?: string },
    ) => {
      if (!conn) return toast('Not connected to the daemon.', 'error');
      // `on.slot`: a quick action beside the item's long ones (a star while a plan runs).
      const slot = on?.slot ?? on?.ref ?? '';
      if (busy.current.has(slot))
        return toast(on ? `Still working on ${on.ref}.` : 'Still working on the last action.', 'error');
      const repoOf = on?.ref.includes('#') ? on.ref.slice(0, on.ref.indexOf('#')) : undefined;
      if (repoOf && removing.current.has(repoOf))
        return toast(`Removing ${repoOf}: wait for it to finish.`, 'error');
      const run = on?.itemId !== undefined && on.key ? { itemId: on.itemId, key: on.key } : undefined;
      busy.current.add(slot);
      // X can stop it: a daemon job (a Claude run, the checks), not a post or a quick update.
      const stoppable = Boolean(on?.key || on?.stoppable);
      // A daemon job on the item: its `job.progress` phases show in the busy line and the detail.
      const job = stoppable && on?.itemId !== undefined ? { itemId: on.itemId } : {};
      dispatch({ type: 'busy', slot, text: label, at: Date.now(), stoppable, ...job });
      // Shown once the slot is free: a result on screen means the item takes keys again.
      let outcome: [string, 'success' | 'error'] | null = null;
      try {
        const msg = await fn(conn);
        if (msg) outcome = [msg, 'success'];
        if (run) dispatch({ type: 'lastRun', itemId: run.itemId, failed: null });
      } catch (err) {
        const message = describeError(err);
        outcome = [message, 'error'];
        // Only a Claude run that started and failed or was stopped: a refusal before any run
        // (budget, a missing plan, an old daemon) is not helped by trying again.
        if (run && err instanceof RpcError && err.data?.type === 'ClaudeRunError') {
          const stopped = /^Stopped by you/.test(err.message);
          dispatch({ type: 'lastRun', itemId: run.itemId, failed: { stopped, message, key: run.key } });
        }
      } finally {
        busy.current.delete(slot);
        dispatch({ type: 'busy', slot, text: null });
        // Actions on several items finish in any order: each result says which item it is about.
        if (outcome) {
          const [text, tone] = outcome;
          dispatch({ type: 'toast', text: on ? withRef(text, on.ref) : text, tone, outcome: true });
        }
        refresh();
      }
    },
    [conn, toast, refresh],
  );
  /** The repo (`owner/name`) or an item of it with an action running, if any. */
  const busyIn = (repoRef: string) =>
    [...busy.current].find((slot) => slot === repoRef || slot.startsWith(`${repoRef}#`));
  /**
   * Open the dialog an action prepared, unless another dialog or prompt is open now (actions on
   * other items run meanwhile): never swap one under the user's y. Otherwise say how to see it.
   */
  const openPrepared = (confirm: Confirm & { ref: string }, key: string): string | void =>
    openWhenFree(
      { type: 'confirm', confirm },
      `Not opened while another dialog is open: select ${confirm.ref} and press ${key} again.`,
    );
  /**
   * Open a dialog or view once an action finishes, only when nothing is open now; otherwise
   * return `notOpened` for the toast.
   */
  const openWhenFree = (mode: Mode, notOpened: string): string | void => {
    // `latest`, not `ui`: a key or another action may have opened one since the last render.
    if (latest.current.mode.type !== 'normal') return notOpened;
    dispatch({ type: 'mode', mode });
  };
  const cost = (r: { cached?: boolean; costUsd: number }) => (r.cached ? 'from cache, $0' : usd(r.costUsd));
  /** After a run: Claude's new suggested notes wait in the Memory view. */
  const suggestedToast = (r: { suggestions?: unknown[] }) => {
    const n = r.suggestions?.length ?? 0;
    return n ? ` ${n} suggested note${n === 1 ? '' : 's'} (m).` : '';
  };
  /** `+`: the user's instructions for a run, only when there are any (older daemons refuse the param). */
  const asked = (instructions: string | undefined) => (instructions ? { instructions } : {});
  const withYours = (instructions: string | undefined) => (instructions ? ' with your instructions' : '');
  /** A run used them: one-off, so they go (unless the user staged new ones meanwhile). */
  /**
   * An earlier answer that a newer result replaced doesn't use them up: the current result never
   * had them, so they stay for another try.
   */
  const usedStaged = (itemId: number, instructions: string | undefined, r: { supersededBy?: number }) => {
    if (instructions && !r.supersededBy)
      dispatch({ type: 'stage', itemId, text: null, ifText: instructions });
  };
  /** An earlier answer to the same request came from the cache, but a newer one is current. */
  const supersededToast = (r: { supersededBy?: number }, what: string, instructions: string | undefined) =>
    r.supersededBy
      ? ` That was an earlier ${what}: a newer one is current.${instructions ? ' Your instructions stay staged: change them (+) to run again.' : ''}`
      : '';
  const needItem = (): WireItem | undefined => {
    if (!selected) toast('Select an issue or pull request first.');
    return selected;
  };
  const needDetail = (): Detail | undefined => {
    const i = needItem();
    if (!i) return undefined;
    if (detail?.item.id !== i.id) toast('Still loading this item.');
    else return detail;
    return undefined;
  };

  const runConfirm = (c: Confirm, variant?: 'draft' | 'force') => {
    dispatch({ type: 'mode', mode: 'back' in c ? c.back : { type: 'normal' } });
    switch (c.type) {
      case 'post':
        return act(
          `Posting to ${c.ref}`,
          async (conn) => {
            try {
              // The hash pins the exact text shown in the dialog: if it changed, nothing is posted.
              const r = await conn.call<{ url: string }>('drafts.post', {
                id: c.draftId,
                bodyHash: draftBodyHash(c.body),
                force: c.force,
              });
              return `Posted to ${c.ref}: ${r.url}`;
            } catch (err) {
              if (err instanceof RpcError && err.data?.type === 'PostBlockedError' && !c.force) {
                const notOpened = openWhenFree(
                  {
                    type: 'view',
                    title: 'An earlier attempt to post may already be on GitHub',
                    lines: [
                      err.message,
                      '',
                      'Check the item on GitHub (g). If the comment is not there, run',
                      `  opencode draft post ${c.draftId} --force`,
                    ],
                  },
                  // The steps first: a long message is cut at the footer's width.
                  `It may already be on GitHub: check ${c.ref} (g). If it is not, run  opencode draft post ${c.draftId} --force  (${err.message})`,
                );
                if (notOpened) throw new UsageError(notOpened, { cause: err });
                return;
              }
              throw err;
            }
          },
          { ref: c.ref },
        );
      case 'fileIssue':
        return act(
          `Filing an issue in ${c.repo}`,
          async (conn) => {
            try {
              // The hash pins the title and body shown in the dialog: if either changed, nothing is filed.
              const r = await conn.call<{ url: string }>('drafts.post', {
                id: c.draftId,
                bodyHash: draftBodyHash(draftText({ type: 'issue', title: c.title, body: c.body })),
                force: false,
              });
              return `Filed in ${c.repo}: ${r.url}`;
            } catch (err) {
              if (err instanceof RpcError && err.data?.type === 'PostBlockedError') {
                const notOpened = openWhenFree(
                  {
                    type: 'view',
                    title: 'An earlier attempt to file this issue may have worked',
                    lines: [
                      err.message,
                      '',
                      `Check the issues of ${c.repo} on GitHub. If it is not there, run`,
                      `  opencode draft post ${c.draftId} --force`,
                    ],
                  },
                  `It may already be filed: check the issues of ${c.repo} on GitHub. If it is not, run  opencode draft post ${c.draftId} --force  (${err.message})`,
                );
                if (notOpened) throw new UsageError(notOpened, { cause: err });
                return;
              }
              throw err;
            }
          },
          { ref: c.ref },
        );
      case 'discardDraft':
        return act(
          'Discarding the draft',
          async (conn) => {
            await conn.call('drafts.discard', { id: c.draftId });
            return `Discarded draft #${c.draftId}. Nothing was posted.`;
          },
          { ref: c.ref },
        );
      case 'implement':
        return act(
          `Implementing ${c.ref} (this can take a while)`,
          async (conn) => {
            const r = await conn.call<{
              output: Implementation & { summary: string };
              costUsd: number;
              suggestions?: unknown[];
            }>('implement.run', {
              itemId: c.itemId,
              restart: c.restart,
              checksHash: c.checksHash,
              ...asked(c.instructions),
            });
            usedStaged(c.itemId, c.instructions, {});
            return (
              (r.output.commitSha
                ? `Implemented on ${r.output.branch} (${usd(r.costUsd)}).${
                    implementStopped(r.output)
                      ? ' Stopped by you: the checks, fix rounds and self-review after it did not run.'
                      : ''
                  } Press v to view the changes, o to open the PR.`
                : `No changes were made (${usd(r.costUsd)}): ${line1(r.output.summary)}`) + suggestedToast(r)
            );
          },
          { ref: c.ref, itemId: c.itemId, key: 'i' },
        );
      case 'reproduce':
        return act(
          `Reproducing ${c.ref} (this can take a few minutes)`,
          async (conn) => {
            const r = await conn.call<{
              record: unknown;
              cached: boolean;
              costUsd: number;
              suggestions?: unknown[];
              supersededBy?: number;
            }>('reproduce.run', {
              itemId: c.itemId,
              force: variant === 'force',
              checksHash: c.checksHash,
              ...asked(c.instructions),
            });
            usedStaged(c.itemId, c.instructions, r);
            const verdict = reproductionVerdictText(r.record);
            return verdict
              ? `${verdict} (${cost(r)}).${supersededToast(r, 'reproduction', c.instructions)} See the detail pane.${suggestedToast(r)}`
              : `Done (${cost(r)}), but this dashboard can't read the result. Update openCODE.`;
          },
          { ref: c.ref, itemId: c.itemId, key: 'b' },
        );
      case 'runChecks':
        return act(
          'Running the checks',
          async (conn) => {
            const { checks } = await conn.call<{ checks: { kind: string; exitCode: number | null }[] }>(
              'implement.check',
              { itemId: c.itemId, checksHash: c.checksHash },
            );
            const failed = failedCheckKinds(checks);
            if (failed.length)
              throw new UsageError(`Checks failed: ${failed.join(', ')}. See the detail pane.`);
            const setupFailed = checks.some((k) => k.kind === 'setup' && k.exitCode !== 0);
            return `All checks passed (${checks
              .filter((k) => k.exitCode === 0)
              .map((k) => k.kind)
              .join(', ')})${setupFailed ? '; setup failed, so they ran without it' : ''}.`;
          },
          { ref: c.ref, itemId: c.itemId, stoppable: true },
        );
      case 'openPr':
        return act(
          `Opening a pull request for ${c.ref}`,
          async (conn) => {
            const r = await conn.call<{ url: string; reused: boolean; warning?: string }>('pr.open', {
              itemId: c.itemId,
              bodyHash: draftBodyHash(c.body),
              draft: variant === 'draft',
            });
            return `${r.reused ? 'Updated the open pull request' : 'Opened a pull request'}: ${r.url}${r.warning ? ` (${line1(r.warning)})` : ''}`;
          },
          { ref: c.ref },
        );
      case 'stopJob':
        // Not through act(): the run it stops is usually the action still in progress.
        if (!conn) return toast('Not connected to the daemon.', 'error');
        return void conn
          .call<{ stopped: number }>('jobs.cancel', { itemId: c.itemId })
          .then((r) =>
            toast(
              r.stopped
                ? `Stopping the work on ${c.ref}.`
                : `Nothing is running or queued for ${c.ref} (opening a PR or discarding can't be stopped).`,
            ),
          )
          .catch((err: unknown) => toast(describeError(err), 'error'));
      case 'removeRepo': {
        // Something started on one of its items while the dialog was open.
        const busyHere = busyIn(c.ref);
        if (busyHere)
          return toast(`Still working on ${busyHere}: wait for it, or stop it (X) first.`, 'error');
        // Its own slot waits for the repo's actions (poll, notes, profile); `removing` refuses
        // new actions on its items meanwhile. Marked only once act() runs it: a refused second
        // removal must not clear the mark of the one in progress.
        return act(
          `Removing ${c.ref}`,
          async (conn) => {
            removing.current.add(c.ref);
            try {
              await conn.call('repos.remove', { id: c.repoId, purge: false });
            } finally {
              removing.current.delete(c.ref);
            }
            return `Stopped watching ${c.ref}.`;
          },
          { ref: c.ref },
        );
      }
      case 'undoRefine':
        return act(
          'Undoing the refinement',
          async (conn) => {
            const r = await conn.call<{ current: { id: number; stage: string } }>('analyses.undoRefine', {
              id: c.analysisId,
            });
            return `Undone: ${r.current.stage} #${r.current.id} is the current plan again. Drafts are kept as they are.`;
          },
          { ref: c.ref },
        );
      case 'revertEdit':
        return act(
          'Reverting the edit',
          async (conn) => {
            const r = await conn.call<{ userEdited: boolean; versions?: unknown[] }>('analyses.revert', {
              id: c.analysisId,
              currentHash: c.currentHash,
            });
            return `Reverted: ${revertMessage(r, 'Y')}`;
          },
          { ref: c.ref },
        );
      case 'deleteNote':
        return act(
          'Deleting the note',
          async (conn) => {
            await conn.call('notes.delete', { id: c.noteId });
            return `Deleted note #${c.noteId}. It is no longer added to prompts.`;
          },
          { ref: c.back.repo },
        );
      case 'rebuildProfile':
        return act(
          `Rebuilding the profile of ${c.repo} (this can take a few minutes)`,
          async (conn) => {
            const r = await conn.call<{ decision: { action: string; reason?: string }; costUsd: number }>(
              'profile.rebuild',
              // Confirmed: rebuild now, even when the profile looks current (the dialog said so).
              { repoId: c.repoId, force: true },
            );
            return `Profile ${line1(r.decision.action)}${r.decision.reason ? `: ${line1(r.decision.reason)}` : ''} (${usd(r.costUsd)}).`;
          },
          { ref: c.repo },
        );
    }
  };

  // ------------------------------------------------------------ memory view

  const openMemory = () => {
    if (!repoUnderCursor)
      return toast("Select a repository: enter shows or hides this owner's repositories.");
    const r = ui.pane === 'repos' || !selected ? repo : repos.find((x) => x.id === selected.repoId);
    if (!r) return toast('Select a repo first.');
    const item = ui.pane === 'repos' ? undefined : selected;
    dispatch({
      type: 'mode',
      mode: {
        type: 'memory',
        repoId: r.id,
        repo: `${r.owner}/${r.name}`,
        itemId: item?.id ?? null,
        itemNumber: item?.number ?? null,
        cursor: 0,
      },
    });
  };
  /** Hand the terminal to $EDITOR; undefined when it failed or nothing changed. */
  const editInEditor = async (text: string, file: string): Promise<string | undefined> => {
    let out = text;
    try {
      await suspendTerminal(async () => {
        out = await props.edit(text, file);
      });
    } catch (err) {
      toast(describeError(err), 'error');
      return undefined;
    }
    if (out === text) {
      toast('No changes.');
      return undefined;
    }
    return out;
  };
  const onMemoryKey = (m: MemoryMode, input: string, key: Key) => {
    const note = memNotes[Math.min(m.cursor, memNotes.length - 1)];
    const move = (delta: number) =>
      dispatch({
        type: 'mode',
        mode: { ...m, cursor: Math.max(0, Math.min(m.cursor + delta, memNotes.length - 1)) },
      });
    if (key.escape || input === 'q' || input === 'm')
      return dispatch({ type: 'mode', mode: { type: 'normal' } });
    if (key.upArrow || input === 'k') return move(-1);
    if (key.downArrow || input === 'j') return move(1);
    if (key.pageUp) return move(-10);
    if (key.pageDown) return move(10);
    if (input === '?') return dispatch({ type: 'mode', mode: { type: 'help', back: m } });
    if (input === 'a' || input === 'A') {
      if (input === 'A' && m.itemId === null)
        return toast('Open the Memory view from an item to add a note for it.');
      if (refuseBusy(m.repo)) return;
      return dispatch({
        type: 'mode',
        mode: {
          type: 'prompt',
          prompt: 'note',
          value: '',
          note: { repoId: m.repoId, itemId: input === 'A' ? m.itemId : null, back: m },
        },
      });
    }
    if (input === 'E') {
      const p = memData?.profile;
      if (!p) return toast('No profile yet: press R to build it.');
      if (refuseBusy(m.repo)) return;
      return void (async () => {
        const md = await editInEditor(p.profileMd, `${m.repo.replace('/', '-')}-profile.md`);
        if (md === undefined) return;
        if (!md.trim()) return toast('The profile is empty; nothing saved.', 'error');
        await act(
          'Saving the profile',
          async (c) => {
            await c.call('profile.update', { repoId: m.repoId, profileMd: md });
            return 'Saved your profile. Automatic refreshes will not overwrite it.';
          },
          { ref: m.repo },
        );
      })();
    }
    if (input === 'R') {
      return void act(
        'Loading the budget',
        async (c) => {
          const cfg = await c.call<{ budget: { perRunUsd: number } }>('config.get');
          // Only if the same Memory view is still open (the user may have pressed esc meanwhile).
          const now = latest.current.mode;
          if (now.type !== 'memory' || now.repoId !== m.repoId)
            return `Not opened: open the Memory view of ${m.repo} and press R again.`;
          const mode: Mode = {
            type: 'confirm',
            confirm: {
              type: 'rebuildProfile',
              repoId: m.repoId,
              repo: m.repo,
              edited: memData?.profile?.userEdited ?? false,
              capUsd: cfg.budget.perRunUsd,
              back: m,
            },
          };
          dispatch({ type: 'mode', mode });
        },
        { ref: m.repo },
      );
    }
    if (!note)
      return input === 'y' || input === 'x' || input === 'e' || input === 'd'
        ? toast('No note selected.')
        : undefined;
    const suggested = note.status === 'suggested';
    if (input === 'y') {
      if (!suggested) return toast('Already in use. y accepts a suggested note.');
      return void act(
        'Accepting the note',
        async (c) => {
          await c.call('notes.accept', { id: note.id });
          return `Accepted note #${note.id}: it is used from the next run.`;
        },
        { ref: m.repo },
      );
    }
    if (input === 'x') {
      if (!suggested) return toast('x dismisses a suggested note; d deletes one in use.');
      return void act(
        'Dismissing the note',
        async (c) => {
          await c.call('notes.dismiss', { id: note.id });
          return `Dismissed note #${note.id}. It won't be suggested again.`;
        },
        { ref: m.repo },
      );
    }
    if (input === 'e') {
      if (refuseBusy(m.repo)) return;
      return void (async () => {
        const text = await editInEditor(`${note.body}\n`, `note-${note.id}.md`);
        const body = text?.trim();
        if (text === undefined) return;
        if (!body) return toast('The note is empty; nothing saved.', 'error');
        await act(
          suggested ? 'Accepting the note' : 'Saving the note',
          async (c) => {
            await c.call(suggested ? 'notes.accept' : 'notes.update', { id: note.id, body });
            return suggested
              ? `Accepted your version of note #${note.id}: it is used from the next run.`
              : `Saved note #${note.id}.`;
          },
          { ref: m.repo },
        );
      })();
    }
    if (input === 'd') {
      if (suggested) return toast('Press x to dismiss a suggestion (so it is not suggested again).');
      if (refuseBusy(m.repo)) return;
      return dispatch({
        type: 'mode',
        mode: {
          type: 'confirm',
          confirm: {
            type: 'deleteNote',
            noteId: note.id,
            body: note.body,
            where: note.itemId === null ? m.repo : `${m.repo}#${note.itemNumber ?? '?'}`,
            back: m,
          },
        },
      });
    }
  };

  const submitPrompt = (
    prompt: PromptKind,
    value: string,
    note?: { repoId: number; itemId: number | null; back: MemoryMode },
  ) => {
    dispatch({ type: 'mode', mode: note ? note.back : { type: 'normal' } });
    if (prompt === 'filter') return dispatch({ type: 'setFilter', filter: value });
    if (!value.trim()) return;
    if (prompt === 'note' && note) {
      return act(
        'Adding the note',
        async (c) => {
          const n = await c.call<{ id: number }>('notes.add', {
            repoId: note.repoId,
            itemId: note.itemId,
            body: value.trim(),
          });
          return `Added note #${n.id}. It goes into every prompt for this ${note.itemId === null ? 'repo' : 'item'}.`;
        },
        { ref: note.back.repo },
      );
    }
    if (prompt === 'addRepo') {
      const m = /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(value.trim());
      if (!m) return toast('Enter a repo as owner/name.', 'error');
      return act(`Adding ${m[1]}/${m[2]}`, async (c) => {
        await c.call('repos.add', { owner: m[1], name: m[2] });
        return `Watching ${m[1]}/${m[2]}. The first poll imports open items into the backlog.`;
      });
    }
    const i = selected;
    if (!i) return;
    return act(
      `Refining the plan for ${itemRef(i)}`,
      async (c) => {
        const r = await c.call<{ cached: boolean; costUsd: number; suggestions?: unknown[] }>(
          'analyze.refine',
          {
            itemId: i.id,
            message: value.trim(),
          },
        );
        return `Plan refined (${cost(r)}).${suggestedToast(r)}`;
      },
      { ref: itemRef(i), itemId: i.id, stoppable: true },
    );
  };

  /**
   * A busy item or repo (`owner/name`) takes no second action: refused before an editor or
   * prompt opens, so no edit is lost.
   */
  const refuseBusy = (ref: string) => {
    const repoOf = ref.includes('#') ? ref.slice(0, ref.indexOf('#')) : ref;
    if (removing.current.has(repoOf)) {
      toast(`Removing ${repoOf}: wait for it to finish.`, 'error');
      return true;
    }
    if (!busy.current.has(ref)) return false;
    toast(`Still working on ${ref}.`, 'error');
    return true;
  };
  /** Edit a proposed issue's title (first line) and body, then show the filing dialog again. */
  const editProposal = async (c: Extract<Confirm, { type: 'fileIssue' }>) => {
    if (refuseBusy(c.ref)) return;
    dispatch({ type: 'mode', mode: { type: 'normal' } });
    const before = issueEditText(c.title, c.body);
    let text = before;
    try {
      await suspendTerminal(async () => {
        text = await props.edit(before, `issue-${c.draftId}.md`);
      });
    } catch (err) {
      return toast(describeError(err), 'error');
    }
    // Compared after parsing (which turns a lone \r into a line break), as the CLI does: saving a
    // draft that still holds one is a change, even when the editor kept it.
    const next = parseIssueEdit(text);
    if (next.title === c.title && next.body === c.body) return toast('No changes.');
    if (!next.title || !next.body)
      return toast('A proposed issue needs a title (the first line) and a body; nothing saved.', 'error');
    await act(
      'Saving the proposed issue',
      async (conn) => {
        await conn.call('drafts.update', { id: c.draftId, body: next.body, title: next.title });
        // Look-alikes again: they depend on the title, which may have changed.
        const dups = await conn.call<{ number: number; title: string }[]>('drafts.duplicates', {
          id: c.draftId,
        });
        const duplicates = dups.map((i) => `#${i.number} ${line1(i.title)}`);
        // Back to the dialog with the saved text: that is what y files. It closed for the editor,
        // so it never covers a dialog opened meanwhile.
        const notOpened = openWhenFree(
          { type: 'confirm', confirm: { ...c, ...next, duplicates } },
          `Saved proposed issue #${c.draftId}. Press I on ${c.ref} to see it again: nothing is filed until you press y.`,
        );
        return notOpened ?? `Saved proposed issue #${c.draftId}. Nothing is filed until you press y.`;
      },
      { ref: c.ref },
    );
  };

  const editDraft = async () => {
    const d = needDetail();
    if (!d) return;
    const draft = postableDraft(d) ?? prDraft(d);
    if (!draft) return toast('No draft for this item. Press p to plan first.');
    if (refuseBusy(itemRef(d.item))) return;
    let body = draft.body;
    try {
      // Hand the terminal to the editor, then redraw.
      await suspendTerminal(async () => {
        body = await props.edit(draft.body, `draft-${draft.id}.md`);
      });
    } catch (err) {
      return toast(describeError(err), 'error');
    }
    if (normalizeDraftText(body) === draft.body) return toast('No changes.');
    if (!body.trim())
      return toast('The draft is empty; nothing saved. Press d to discard it instead.', 'error');
    await act(
      'Saving the draft',
      async (c) => {
        await c.call('drafts.update', { id: draft.id, body });
        return `Saved draft #${draft.id}. It stays on your machine until you post it.`;
      },
      { ref: itemRef(d.item) },
    );
  };

  /** `+`: write the instructions for the next Claude run on the item in $EDITOR (ADR 0017). */
  const stageInstructions = async () => {
    const i = needItem();
    if (!i) return;
    const before = ui.staged[i.id] ?? '';
    let text = before;
    try {
      await suspendTerminal(async () => {
        text = await props.edit(before, `instructions-${i.number}.md`);
      });
    } catch (err) {
      return toast(describeError(err), 'error');
    }
    // Exactly what the run will get: what the daemon strips can't be staged as instructions.
    const trimmed = cleanInstructions(text);
    if (trimmed.length > MAX_INSTRUCTIONS_CHARS)
      return toast(
        `The instructions are longer than ${MAX_INSTRUCTIONS_CHARS} characters (${trimmed.length}); nothing staged. Keep lasting guidance in a note (m).`,
        'error',
      );
    if (trimmed === before) return toast('No changes.');
    dispatch({ type: 'stage', itemId: i.id, text: trimmed || null });
    toast(
      trimmed
        ? `Staged for the next run on ${itemRef(i)} (t p b i w). They apply once, then clear.`
        : `Cleared your instructions for ${itemRef(i)}.`,
    );
  };

  const onNormalKey = (input: string, key: Key) => {
    const max = ui.pane === 'repos' ? tree.length : rows.length;
    if (input === 'q' || (key.ctrl && input === 'c')) return exit();
    if (key.upArrow || input === 'k')
      return dispatch({ type: 'move', delta: -1, max: ui.pane === 'detail' ? maxScroll : max });
    if (key.downArrow || input === 'j')
      return dispatch({ type: 'move', delta: 1, max: ui.pane === 'detail' ? maxScroll : max });
    if (key.pageUp)
      return dispatch({ type: 'move', delta: -10, max: ui.pane === 'detail' ? maxScroll : max });
    if (key.pageDown)
      return dispatch({ type: 'move', delta: 10, max: ui.pane === 'detail' ? maxScroll : max });
    if (key.home)
      return dispatch(
        ui.pane === 'detail' ? { type: 'scroll', to: 0, max: maxScroll } : { type: 'moveTo', index: 0, max },
      );
    if (key.end)
      return dispatch(
        ui.pane === 'detail'
          ? { type: 'scroll', to: maxScroll, max: maxScroll }
          : { type: 'moveTo', index: max - 1, max },
      );
    if (key.leftArrow || input === 'h')
      return dispatch({ type: 'cyclePane', delta: -1, panes: visiblePanes });
    if (key.rightArrow || input === 'l')
      return dispatch({ type: 'cyclePane', delta: 1, panes: visiblePanes });
    if (key.tab) return dispatch({ type: 'toggleKind' });
    if (input === '1' || input === '2') return dispatch({ type: 'setKind', kind: KINDS[Number(input) - 1]! });
    if (key.escape) {
      if (ui.pane === 'detail') return dispatch({ type: 'focus', pane: 'items' });
      if (ui.filter) return dispatch({ type: 'setFilter', filter: '' });
      return;
    }
    if (key.return) {
      if (ui.pane === 'repos' && repoRow?.type === 'owner')
        return dispatch({ type: 'toggleOwner', owner: repoRow.owner });
      if (ui.pane === 'repos') return dispatch({ type: 'focus', pane: 'items' });
      if (row?.type === 'group') return dispatch({ type: 'toggleGroup', group: row.group });
      if (row?.type === 'item') return dispatch({ type: 'focus', pane: 'detail' });
      return;
    }
    if (input === '?') return dispatch({ type: 'mode', mode: { type: 'help' } });
    if ((input === '[' || input === ']') && layout.show.length === 3)
      return resizeRepos(layout.repos + (input === '[' ? -REPOS_STEP : REPOS_STEP), true);
    if (input === 'm') return openMemory();
    if (input === '/')
      return dispatch({ type: 'mode', mode: { type: 'prompt', prompt: 'filter', value: ui.filter } });
    if (input === 'n')
      return dispatch({ type: 'mode', mode: { type: 'prompt', prompt: 'addRepo', value: '' } });
    if (input === 'c') {
      return void act('Loading spend', async (c) => {
        const r = await c.call<{
          today: number;
          last7Days: number;
          budget: { spentUsd: number; limitUsd: number | null };
          claudeLimits?: WireClaudeLimits | null;
        }>('cost.summary');
        return openWhenFree(
          {
            type: 'view',
            title: 'Claude spend',
            lines: [
              r.budget.limitUsd === null
                ? `Today         ${usd(r.today)} (no daily limit; each run is still capped)`
                : `Today         ${usd(r.today)} of ${usd(r.budget.limitUsd)} daily budget`,
              `Last 7 days   ${usd(r.last7Days)}`,
              '',
              ...limitLines(r.claudeLimits),
              '',
              'Cached analyses cost $0: openCODE only calls Claude again when an item changes.',
              'Change the budget with `opencode config set budget.dailyUsd <usd|off>`.',
            ],
          },
          'Not opened while another dialog is open: press c again.',
        );
      });
    }

    // Repo actions apply to the selected repo.
    if ((input === 'u' || input === ' ' || input === 'R') && repo && !repoUnderCursor)
      return toast("Select a repository: enter shows or hides this owner's repositories.");
    if (input === 'u' && repo) {
      return void act(
        `Polling ${repo.owner}/${repo.name}`,
        async (c) => {
          const r = await c.call<{ status: string; imported: number; queued: number }>('repos.poll', {
            id: repo.id,
          });
          return r.status === 'not-modified'
            ? `${repo.owner}/${repo.name}: no changes on GitHub.`
            : `${repo.owner}/${repo.name}: ${r.imported} new or updated, ${r.queued} queued for triage.`;
        },
        { ref: `${repo.owner}/${repo.name}` },
      );
    }
    if (input === ' ' && repo) {
      const paused = !repo.settings.paused;
      return void act(
        paused ? 'Pausing' : 'Resuming',
        async (c) => {
          await c.call('repos.update', {
            id: repo.id,
            patch: { settings: { paused: paused ? true : null } },
          });
          return `${paused ? 'Paused' : 'Resumed'} ${repo.owner}/${repo.name}.`;
        },
        { ref: `${repo.owner}/${repo.name}` },
      );
    }
    if (input === 'R' && repo) {
      const busyHere = busyIn(`${repo.owner}/${repo.name}`);
      if (busyHere) return toast(`Still working on ${busyHere}: wait for it, or stop it (X) first.`, 'error');
      return dispatch({
        type: 'mode',
        mode: {
          type: 'confirm',
          confirm: { type: 'removeRepo', repoId: repo.id, ref: `${repo.owner}/${repo.name}` },
        },
      });
    }

    // Item actions apply to the selected item.
    if (input === 'C') {
      if (!needItem()) return;
      if (threadView?.state !== 'ok' || !threadView.comments.length) return toast('No comments to show.');
      return setAllComments((v) => !v);
    }
    if (input === 'g') {
      const i = needItem();
      if (!i?.htmlUrl) return;
      return void props.openUrl(i.htmlUrl).catch((err: unknown) => toast(describeError(err), 'error'));
    }
    if (input === 't') {
      const i = needItem();
      if (!i) return;
      const instructions = ui.staged[i.id];
      return void act(
        `Triaging ${itemRef(i)}${withYours(instructions)}`,
        async (c) => {
          const r = await c.call<{
            output: TriageSummary;
            cached: boolean;
            costUsd: number;
            supersededBy?: number;
          }>('analyze.triage', { itemId: i.id, ...asked(instructions) });
          usedStaged(i.id, instructions, r);
          return `${itemRef(i)}: ${r.output.relevant ? '' : 'not relevant · '}${line1(r.output.category)}, ${line1(r.output.difficulty)} (${cost(r)}).${supersededToast(r, 'triage', instructions)}`;
        },
        { ref: itemRef(i), itemId: i.id, key: 't' },
      );
    }
    if (input === 'p' || input === 'P') {
      const i = needItem();
      if (!i) return;
      const tier = input === 'P' ? 'deep' : 'plan';
      const instructions = ui.staged[i.id];
      return void act(
        `Planning ${itemRef(i)}${tier === 'deep' ? ' with the deep model' : ''}${withYours(instructions)} (this can take a few minutes)`,
        async (c) => {
          const r = await c.call<{
            cached: boolean;
            costUsd: number;
            drafts: unknown[];
            suggestions?: unknown[];
            supersededBy?: number;
          }>('analyze.plan', {
            itemId: i.id,
            tier,
            ...asked(instructions),
          });
          usedStaged(i.id, instructions, r);
          return `Plan ready (${cost(r)}).${supersededToast(r, 'plan', instructions)}${suggestedToast(r)}${r.drafts.length ? ' A draft reply is waiting (a to review).' : ''}`;
        },
        { ref: itemRef(i), itemId: i.id, key: input },
      );
    }
    if (input === 'r') {
      const i = needItem();
      if (!i || refuseBusy(itemRef(i))) return; // before the prompt, so no typed text is lost
      return dispatch({ type: 'mode', mode: { type: 'prompt', prompt: 'refine', value: '' } });
    }
    if (input === 'e') return void editDraft();
    if (input === '+') return void stageInstructions();
    if (input === 'X') {
      const i = needItem();
      if (!i) return;
      return dispatch({
        type: 'mode',
        mode: { type: 'confirm', confirm: { type: 'stopJob', itemId: i.id, ref: itemRef(i) } },
      });
    }
    if (input === '-') {
      const i = needItem();
      if (!i) return;
      if (!ui.staged[i.id]) return toast('No instructions to clear (+ adds them).');
      dispatch({ type: 'stage', itemId: i.id, text: null });
      return toast(`Cleared your instructions for ${itemRef(i)}.`);
    }
    if (input === 'a') {
      const d = needDetail();
      if (!d) return;
      const draft = postableDraft(d);
      if (!draft) return toast('No draft to post. Press p to plan first.');
      if (refuseBusy(itemRef(d.item))) return;
      return dispatch({
        type: 'mode',
        mode: {
          type: 'confirm',
          confirm: {
            type: 'post',
            draftId: draft.id,
            ref: itemRef(d.item),
            what: draft.type === 'review' ? 'review' : 'comment',
            body: draft.body,
            force: false,
          },
        },
      });
    }
    if (input === 'I') {
      const d = needDetail();
      if (!d) return;
      if (!proposedIssues(d).length) return toast('No proposed issues for this item.');
      const repo = `${d.repo.owner}/${d.repo.name}`;
      return void act(
        'Checking for similar open issues',
        async (c) => {
          // Ask the daemon, not the cached detail: one may have just been filed or discarded.
          const open = (
            await c.call<WireDraft[]>('drafts.list', { itemId: d.item.id, type: 'issue', status: 'draft' })
          ).sort((a, b) => a.id - b.id);
          const first = open[0];
          if (!first) return 'No proposed issues left for this item.';
          // Look-alike open issues (local, free), so the dialog can show them.
          const dups = await c.call<{ number: number; title: string }[]>('drafts.duplicates', {
            id: first.id,
          });
          return openPrepared(
            {
              type: 'fileIssue',
              draftId: first.id,
              ref: itemRef(d.item),
              repo,
              title: first.title ?? '',
              body: first.body,
              duplicates: dups.map((i) => `#${i.number} ${line1(i.title)}`),
              index: 1,
              count: open.length,
            },
            'I',
          );
        },
        { ref: itemRef(d.item) },
      );
    }
    if (input === 'd') {
      const d = needDetail();
      if (!d) return;
      const draft = postableDraft(d) ?? prDraft(d);
      if (!draft) return toast('No draft to discard.');
      if (refuseBusy(itemRef(d.item))) return;
      return dispatch({
        type: 'mode',
        mode: { type: 'confirm', confirm: { type: 'discardDraft', draftId: draft.id, ref: itemRef(d.item) } },
      });
    }
    if (input === 'i') {
      const d = needDetail();
      if (!d) return;
      if (!workable(d)) return toast('Only open issues can be implemented.');
      const plan = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
      if (!plan?.outputMd?.trim()) return toast('Plan this issue first (p).');
      // The dialog says which checks will run afterwards, so fetch them first.
      return void act(
        'Preparing',
        async (c) => {
          // Exactly what the daemon will run afterwards, including a confirmed reproduction's test.
          const { commands: checks, fixRounds } = await c.call<{
            commands: { kind: string; command: string }[];
            fixRounds: number;
          }>('implement.checks', { itemId: d.item.id, purpose: 'implement' });
          const config = await c.call<{ sandbox: { enabled: boolean } }>('config.get');
          return openPrepared(
            {
              type: 'implement',
              itemId: d.item.id,
              ref: itemRef(d.item),
              branch: `opencode/${d.item.kind}-${d.item.number}`,
              repo: `${d.repo.owner}/${d.repo.name}`,
              restart: Boolean(d.impl),
              checks: checks.map((k) => `${k.kind}: ${line1(k.command)}`),
              checksHash: checksHash(checks),
              fixRounds,
              sandboxed: config.sandbox.enabled,
              ...asked(ui.staged[d.item.id]),
            },
            'i',
          );
        },
        { ref: itemRef(d.item) },
      );
    }
    if (input === 'b') {
      const d = needDetail();
      if (!d) return;
      if (!workable(d)) return toast('Only open issues can be reproduced.');
      const plan = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
      if (!plan?.outputMd?.trim())
        return toast('Plan this issue first (p): the reproduction follows the plan.');
      // The dialog shows the setup step that runs first, so fetch it (and pin it) first.
      return void act(
        'Preparing',
        async (c) => {
          const { commands: setup } = await c.call<{ commands: { kind: string; command: string }[] }>(
            'implement.checks',
            { itemId: d.item.id, purpose: 'reproduce' },
          );
          const config = await c.call<{ sandbox: { enabled: boolean } }>('config.get');
          return openPrepared(
            {
              type: 'reproduce',
              itemId: d.item.id,
              ref: itemRef(d.item),
              repo: `${d.repo.owner}/${d.repo.name}`,
              again: Boolean(reproductionOf(d)),
              setup: setup.map((k) => `${k.kind}: ${line1(k.command)}`),
              checksHash: checksHash(setup),
              sandboxed: config.sandbox.enabled,
              ...asked(ui.staged[d.item.id]),
            },
            'b',
          );
        },
        { ref: itemRef(d.item) },
      );
    }
    if (input === 'T') {
      const d = needDetail();
      if (!d) return;
      if (!d.impl) return toast('Nothing implemented yet (i).');
      // Show exactly what will run first: the commands can change after the implementation.
      return void act(
        'Preparing',
        async (c) => {
          const { commands: checks } = await c.call<{
            commands: { kind: string; command: string }[];
            fixRounds: number;
          }>('implement.checks', { itemId: d.item.id, purpose: 'check' });
          if (!checks.some((k) => k.kind !== 'setup')) {
            throw new UsageError(
              `No test, lint or reproduction check is known. Set one with: opencode repo set ${d.repo.owner}/${d.repo.name} --test-cmd "<command>"`,
            );
          }
          return openPrepared(
            {
              type: 'runChecks',
              itemId: d.item.id,
              ref: itemRef(d.item),
              checks: checks.map((k) => `${k.kind}: ${line1(k.command)}`),
              checksHash: checksHash(checks),
              sandboxed: (await c.call<{ sandbox: { enabled: boolean } }>('config.get')).sandbox.enabled,
            },
            'T',
          );
        },
        { ref: itemRef(d.item) },
      );
    }
    if (input === 'w') {
      const d = needDetail();
      if (!d) return;
      if (!d.impl?.commitSha) return toast('Nothing to review yet (i).');
      const instructions = ui.staged[d.item.id];
      return void act(
        `Reviewing the changes${withYours(instructions)}`,
        async (c) => {
          const r = await c.call<{
            output: { verdict: string; findings: { severity: string }[] };
            cached: boolean;
            costUsd: number;
          }>('implement.review', { itemId: d.item.id, ...asked(instructions) });
          usedStaged(d.item.id, instructions, {});
          const must = r.output.findings.filter((f) => f.severity === 'must-fix').length;
          const verdict = r.output.verdict === 'ready' ? 'ready' : `needs changes, ${must} must-fix`;
          return `Self-review: ${verdict} (${r.cached ? 'cached, no cost' : usd(r.costUsd)}). See the detail pane.`;
        },
        { ref: itemRef(d.item), itemId: d.item.id, key: 'w' },
      );
    }
    if (input === 'v') {
      const d = needDetail();
      if (!d) return;
      if (!d.impl) return toast('Nothing implemented yet (i).');
      return void act(
        'Loading the diff',
        async (c) => {
          const { diff } = await c.call<{ diff: string }>('implement.diff', { itemId: d.item.id });
          return openWhenFree(
            {
              type: 'view',
              title: `Changes on ${line1(d.impl!.branch)}`,
              lines: (diff.trimEnd() ? showDiff(diff.trimEnd()) : '(no changes)').split('\n'),
            },
            `Not opened while another dialog is open: select ${itemRef(d.item)} and press v again.`,
          );
        },
        { ref: itemRef(d.item), slot: `${itemRef(d.item)}:view` },
      );
    }
    if (input === 'o') {
      const d = needDetail();
      if (!d) return;
      if (!d.impl?.commitSha) return toast('Nothing to open yet: implement the plan first (i).');
      if (!workable(d)) return toast('Pull requests are opened only for open issues.');
      const draft = prDraft(d);
      if (!draft) return toast('No pull request description; re-run the implementation.', 'error');
      if (refuseBusy(itemRef(d.item))) return;
      return dispatch({
        type: 'mode',
        mode: {
          type: 'confirm',
          confirm: {
            type: 'openPr',
            itemId: d.item.id,
            ref: itemRef(d.item),
            branch: d.impl.branch,
            body: draft.body,
          },
        },
      });
    }
    if (input === 'U') {
      const i = needItem();
      if (!i) return;
      // First U: unseen, and kept so while it stays selected. U again on it: seen.
      const seen = keptUnseen.current === i.id;
      keptUnseen.current = seen ? undefined : i.id;
      return void act(
        'Updating',
        async (c) => {
          await c.call('items.update', { id: i.id, patch: { seen } });
          return `Marked ${itemRef(i)} ${seen ? 'seen' : 'unseen: it shows as new again (U again to undo)'}.`;
        },
        { ref: itemRef(i), slot: `${itemRef(i)}:update` },
      );
    }
    if (input === 'Z' || input === 'Y') {
      const d = needDetail();
      if (!d) return;
      const latest = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
      if (!latest) return toast('No plan yet.');
      if (refuseBusy(itemRef(d.item))) return;
      if (input === 'Z') {
        if (latest.stage !== 'refine') return toast('The latest plan is not a refinement: nothing to undo.');
        const before = d.analyses.find(
          (a) => a.id !== latest.id && (a.stage === 'plan' || a.stage === 'refine'),
        );
        return dispatch({
          type: 'mode',
          mode: {
            type: 'confirm',
            confirm: {
              type: 'undoRefine',
              analysisId: latest.id,
              ref: itemRef(d.item),
              removedMd: latest.outputMd ?? '',
              current: before
                ? `${before.stage} #${before.id}${before.userEdited ? ', edited by you' : ''}`
                : 'none',
            },
          },
        });
      }
      const prev = latest.versions?.at(-1);
      if (!prev && !latest.userEdited) return toast('The plan has no edit to revert.');
      return dispatch({
        type: 'mode',
        mode: {
          type: 'confirm',
          confirm: {
            type: 'revertEdit',
            analysisId: latest.id,
            ref: itemRef(d.item),
            to: prev
              ? prev.userEdited
                ? 'your previous edit'
                : "Claude's version"
              : "Claude's original, rendered again from its stored output",
            md: prev ? prev.outputMd : null,
            legacy: !prev,
            currentHash: draftBodyHash(latest.outputMd ?? ''),
          },
        },
      });
    }
    const patches: Record<string, [object, string]> = {
      s: [{ starred: !selected?.starred }, selected?.starred ? 'Unstarred' : 'Starred'],
      x: [{ status: 'ignored' }, 'Ignored'],
      D: [{ status: 'done' }, 'Marked done'],
    };
    const patch = patches[input];
    if (patch) {
      const i = needItem();
      if (!i) return;
      return void act(
        'Updating',
        async (c) => {
          await c.call('items.update', { id: i.id, patch: patch[0] });
          return `${patch[1]} ${itemRef(i)}.`;
        },
        { ref: itemRef(i), slot: `${itemRef(i)}:update` },
      );
    }
  };

  // A key that arrives before the screen shows the last action (typing or pasting fast, or a
  // slow machine) waits and is handled after the next render, against what is on screen.
  // One key per render, so each sees the screen the one before it produced.
  const handleKey = (input: string, key: Key) => {
    rendered.current = false;
    onKey(input, key);
    forceRender((n) => n + 1);
  };
  useInput((input, key) => {
    const behind = !rendered.current || ui !== latest.current || typeAhead.current.length > 0;
    // A key dismisses the failure drawn on screen (`ui`, not one that just came in), after
    // the key is handled as usual: dismissing must not make the key itself count as typed ahead.
    // Not scrolling (the mouse wheel arrives as arrow keys), and no key in a prompt, which
    // takes the footer's place: a failure must not vanish unread.
    // j, k, space, home and end scroll too (views, dialogs, the detail); elsewhere they leave it
    // on screen at worst, which is the safe side.
    const scrolling =
      key.upArrow ||
      key.downArrow ||
      key.pageUp ||
      key.pageDown ||
      key.home ||
      key.end ||
      ['j', 'k', ' '].includes(input);
    const shown = scrolling || ui.mode.type === 'prompt' ? undefined : ui.failures[0];
    // esc, which the hint offers, only dismisses: it must not also cancel a dialog.
    if (shown && key.escape) return dispatch({ type: 'dismissFailure', id: shown.id });
    let taken = true;
    // In a confirmation nothing is typed ahead: a key counts only against the screen as drawn,
    // so "y" can't approve a dialog, or a page of one, the user hasn't seen. An early key is
    // dropped (at worst one scroll step), never replayed.
    if (latest.current.mode.type === 'confirm') {
      if (!behind) handleKey(input, key);
      else taken = false; // dropped: it dismisses nothing either
    } else if (behind) {
      typeAhead.current.push([input, key]);
    } else {
      handleKey(input, key);
    }
    if (shown && taken) dispatch({ type: 'dismissFailure', id: shown.id });
  });
  useEffect(() => {
    rendered.current = true;
    if (ui.mode.type === 'confirm') typeAhead.current = [];
    if (typeAhead.current.length && ui === latest.current) {
      const [input, key] = typeAhead.current.shift()!;
      handleKey(input, key);
    }
  });

  function onKey(input: string, key: Key) {
    const m = ui.mode;
    if (m.type === 'prompt') {
      if (key.escape) return dispatch({ type: 'mode', mode: m.note ? m.note.back : { type: 'normal' } });
      if (key.return) return submitPrompt(m.prompt, m.value, m.note);
      if (key.backspace || key.delete) return dispatch({ type: 'promptInput', value: m.value.slice(0, -1) });
      if (key.ctrl && input === 'u') return dispatch({ type: 'promptInput', value: '' });
      if (input && !key.ctrl && !key.meta)
        return dispatch({ type: 'promptInput', value: m.value + input.replace(/[\r\n]/g, ' ') });
      return;
    }
    if (m.type === 'confirm') {
      if (key.upArrow || input === 'k') return dispatch({ type: 'scroll', delta: -1, max: maxConfirmScroll });
      if (key.downArrow || input === 'j')
        return dispatch({ type: 'scroll', delta: 1, max: maxConfirmScroll });
      if (key.pageUp) return dispatch({ type: 'scroll', delta: -confirmRows, max: maxConfirmScroll });
      if (key.pageDown || input === ' ')
        return dispatch({ type: 'scroll', delta: confirmRows, max: maxConfirmScroll });
      // Approve only after every line of the text has been on screen.
      const seenAll = ui.dialogScroll >= maxConfirmScroll;
      if (input === 'y' && seenAll) return void runConfirm(m.confirm);
      if (input === 'D' && seenAll && m.confirm.type === 'openPr') return void runConfirm(m.confirm, 'draft');
      if (input === 'F' && seenAll && m.confirm.type === 'reproduce' && m.confirm.again)
        return void runConfirm(m.confirm, 'force');
      if (m.confirm.type === 'fileIssue') {
        if (input === 'e') return void editProposal(m.confirm);
        if (input === 'x') {
          const c = m.confirm;
          return dispatch({
            type: 'mode',
            mode: { type: 'confirm', confirm: { type: 'discardDraft', draftId: c.draftId, ref: c.ref } },
          });
        }
      }
      if (input === 'n' || key.escape || input === 'q')
        return dispatch({ type: 'mode', mode: 'back' in m.confirm ? m.confirm.back : { type: 'normal' } });
      return;
    }
    if (m.type === 'memory') return onMemoryKey(m, input, key);
    if (m.type === 'help' || m.type === 'view') {
      if (key.escape || input === 'q' || input === '?')
        return dispatch({ type: 'mode', mode: m.type === 'help' && m.back ? m.back : { type: 'normal' } });
      const max = maxDialogScroll;
      if (key.upArrow || input === 'k') dispatch({ type: 'scroll', delta: -1, max });
      if (key.downArrow || input === 'j') dispatch({ type: 'scroll', delta: 1, max });
      if (key.pageUp) dispatch({ type: 'scroll', delta: -innerHeight, max });
      if (key.pageDown || input === ' ') dispatch({ type: 'scroll', delta: innerHeight, max });
      if (key.home) dispatch({ type: 'scroll', to: 0, max });
      if (key.end) dispatch({ type: 'scroll', to: max, max });
      return;
    }
    onNormalKey(input, key);
  }

  // ------------------------------------------------------------ render

  const status = overview?.status;
  const header = (
    <Box width={columns} justifyContent="space-between">
      <Text>
        <Text bold>openCODE</Text>
        <Text dimColor> {props.version} </Text>
        {connState === 'connected' ? (
          <Text color="green">● connected</Text>
        ) : connState === 'connecting' ? (
          <Text color="yellow">● connecting…</Text>
        ) : (
          <Text color="red">● daemon offline, retrying{connError ? `: ${connError}` : ''}</Text>
        )}
      </Text>
      {status && (
        <Text dimColor>
          {status.queue.running + status.queue.pending
            ? `queue ${status.queue.running} running, ${status.queue.pending} waiting · `
            : ''}
          today {spendOf(status.budget.spentUsd, status.budget.limitUsd)}
          {limitsCompact(status.claudeLimits) ? ` · ${limitsCompact(status.claudeLimits)}` : ''}
        </Text>
      )}
    </Box>
  );

  const failure = ui.failures[0];
  const footer = (
    <Box flexDirection="column" width={columns}>
      {/* A failed action first, so nothing cuts it off; then, while something runs, the busy part
          (short when it shares the line), so a long toast never hides that work still runs. */}
      <Text wrap="truncate-end">
        {failure ? (
          <Text color="red">
            {failure.text.replace(/\s*\n\s*/g, ' ') /* one line: the footer has one row for it */}
            <Text
              dimColor
            >{` (esc to dismiss${ui.failures.length > 1 ? `; ${ui.failures.length - 1} more` : ''})`}</Text>
          </Text>
        ) : null}
        {failure && (running || ui.toast) ? '   ' : null}
        {running ? (
          <Text color="cyan">
            {busyLine(ui, Math.max(busyClock, Date.now()), Boolean(ui.toast || failure))}
          </Text>
        ) : null}
        {ui.toast && running ? '   ' : null}
        {ui.toast ? <Text {...toastStyle(ui.toast.tone)}>{ui.toast.text}</Text> : null}
        {!ui.toast && !running && !failure ? ' ' : null}
      </Text>
      <Text dimColor wrap="truncate-end">
        {ui.mode.type === 'memory'
          ? '↑↓ select  y accept  e edit  x dismiss  a add repo note  A add item note  d delete  E edit profile  R rebuild profile  esc back'
          : fitHints(
              footerHints({
                pane: ui.pane,
                detail: detail && detail.item.id === selectedId ? detail : null,
                hasItem: Boolean(selected),
                hasComments: threadView?.state === 'ok' && threadView.comments.length > 0,
                ownerRow: repoRow?.type === 'owner',
              }),
              columns,
            )}
      </Text>
    </Box>
  );

  let body: React.ReactNode;
  if (ui.mode.type === 'help') {
    body = (
      <Pane
        title={`Keys${maxDialogScroll ? '   (↑↓ to scroll)' : ''}   (esc to close)`}
        width={columns}
        height={bodyHeight}
        focused
      >
        {HELP_ROWS.slice(ui.dialogScroll, ui.dialogScroll + innerHeight).map((r, i) =>
          'heading' in r ? (
            <Text key={i} bold wrap="truncate-end">
              {r.heading}
            </Text>
          ) : 'key' in r ? (
            <Text key={i} wrap="truncate-end">
              <Text color="cyan">{`  ${r.key}`.padEnd(14)}</Text>
              {r.label}
            </Text>
          ) : (
            <Text key={i}> </Text>
          ),
        )}
      </Pane>
    );
  } else if (ui.mode.type === 'view') {
    body = (
      <Pane title={`${ui.mode.title}   (esc to close)`} width={columns} height={bodyHeight} focused>
        {viewLines.slice(ui.dialogScroll, ui.dialogScroll + innerHeight).map((l, i) => (
          <Text key={i} wrap="truncate-end" {...diffStyle(l.text)}>
            {l.text || ' '}
          </Text>
        ))}
      </Pane>
    );
  } else if (ui.mode.type === 'memory') {
    const all = memView?.lines ?? [{ text: 'Loading…', tone: 'dim' as const }];
    const h = Math.max(1, innerHeight);
    const start = Math.max(0, Math.min((memView?.cursorLine ?? 0) - Math.floor(h / 3), all.length - h));
    body = (
      <Pane title={`Memory · ${ui.mode.repo}   (esc to close)`} width={columns} height={bodyHeight} focused>
        {all.slice(start, start + h).map((l, i) => (
          <Text key={i} wrap="truncate-end" {...(l.tone ? TONE[l.tone] : {})}>
            {l.text || ' '}
          </Text>
        ))}
      </Pane>
    );
  } else if (ui.mode.type === 'confirm') {
    body = (
      <ConfirmView
        {...confirm!}
        title={confirmTitle}
        lines={confirmLines}
        scroll={ui.dialogScroll}
        bodyRows={confirmRows}
        width={columns}
        height={bodyHeight}
      />
    );
  } else {
    // The details panel takes the bottom of the column when there is room for the list too.
    const panelHeight = repo && bodyHeight >= 20 ? Math.min(12, Math.floor(bodyHeight / 2)) : 0;
    const treeHeight = bodyHeight - panelHeight;
    const panelLines = repo
      ? wrapLines(repoPanelLines(repo, repoDetailsView, overview?.counts[repo.id]), layout.repos - 4)
      : [];
    const repoTreePane = (
      <Pane title="Repositories" width={layout.repos} height={treeHeight} focused={ui.pane === 'repos'}>
        {repos.length === 0 ? (
          <Text dimColor>{overview ? 'No repos yet.\nPress n to watch one.' : 'Loading…'}</Text>
        ) : (
          window(tree, repoIndex, treeHeight - 4).map(({ value: t, index }) => {
            const sel = index === repoIndex;
            if (t.type === 'owner')
              return (
                <Text key={`o:${t.owner}`} wrap="truncate-end" inverse={sel && ui.pane === 'repos'} bold>
                  {t.open ? '▾ ' : '▸ '}
                  {t.owner}
                  <Text dimColor> ({t.count})</Text>
                </Text>
              );
            const r = t.repo;
            const c = overview?.counts[r.id];
            // One mark for "something here for you": new items (yellow) or suggested notes (magenta).
            const mark = c?.unseen ? 'yellow' : c?.suggestedNotes ? 'magenta' : undefined;
            return (
              <Text key={r.id} wrap="truncate-end">
                <Text color={mark}>{mark ? '●' : ' '}</Text>
                <Text
                  inverse={sel && ui.pane === 'repos'}
                  bold={sel}
                  dimColor={r.settings.paused === true && !sel}
                >
                  {r.settings.paused ? '‖' : ' '}
                  {repoLabelText(t)}
                </Text>
                {/* Without room for the details panel, the counts stay on the row. */}
                {panelHeight === 0 && c?.unseen ? <Text color="yellow">{` ${c.unseen} new`}</Text> : null}
                {panelHeight === 0 && c?.suggestedNotes ? (
                  <Text color="magenta">{` ${c.suggestedNotes} notes`}</Text>
                ) : null}
              </Text>
            );
          })
        )}
      </Pane>
    );
    const repoPane = (
      <Box flexDirection="column">
        {repoTreePane}
        {panelHeight && repo ? (
          <Pane
            title={`${repo.owner}/${repo.name}`}
            width={layout.repos}
            height={panelHeight}
            focused={false}
          >
            {panelLines.slice(0, panelHeight - 4).map((l, i) => (
              <Text key={i} wrap="truncate-end" {...(l.tone ? TONE[l.tone] : {})}>
                {l.text || ' '}
              </Text>
            ))}
          </Pane>
        ) : null}
      </Box>
    );
    const counts = repo ? overview?.counts[repo.id]?.byKind : undefined;
    const tabs = (
      <Text wrap="truncate-end">
        {KINDS.map((k, n) => (
          // The gap between tabs stays outside the underline, so it marks only the tab's own words.
          <Text key={k}>
            {n ? '   ' : ''}
            <Text bold={k === ui.kind} underline={k === ui.kind} dimColor={k !== ui.kind}>
              {[KIND_LABEL[k], counts?.[k]?.open].filter((x) => x !== undefined).join(' ')}
            </Text>
          </Text>
        ))}
      </Text>
    );
    // The filter gets a line of its own: on the tabs line it would wrap in a narrow pane and push
    // the list down by a line the window below doesn't count. A pane with room for only the tabs
    // and one row leaves it out, so the list always has at least one line.
    const showFilter = Boolean(ui.filter) && innerHeight >= 3;
    const filterLine = showFilter ? (
      <Text color="yellow" wrap="truncate-end">
        filter: {ui.filter}
      </Text>
    ) : null;
    /** Lines above the list: the tabs, and the filter when one is applied. */
    const listTop = showFilter ? 2 : 1;
    const numWidth = Math.max(1, ...rows.map((r) => (r.type === 'item' ? String(r.item.number).length : 0)));
    // Rows are one or two lines (a long title wraps), so the window is counted in lines.
    const itemWindow = windowByHeight(
      rows.map((r) =>
        r.type === 'item'
          ? Math.min(
              rowText(r.item, line1(r.item.title), itemsWidth - 4, numWidth).title.length,
              innerHeight - listTop,
            )
          : 1,
      ),
      rowIndex,
      innerHeight - listTop,
    );
    const itemPane = (
      <Pane
        title={
          repo
            ? [`${repo.owner}/${repo.name}`, ...repoMeta(repo, Math.max(clock, Date.now()))].join('  ·  ')
            : 'Items'
        }
        width={itemsWidth}
        height={bodyHeight}
        focused={ui.pane === 'items'}
      >
        {tabs}
        {filterLine}
        {rows.slice(itemWindow.start, itemWindow.end).map((r, n) => {
          const index = itemWindow.start + n;
          return (
            <RowView
              key={index}
              row={r}
              selected={index === rowIndex}
              focused={ui.pane === 'items'}
              triage={r.type === 'item' ? triage[r.item.id] : undefined}
              width={itemsWidth - 4}
              numWidth={numWidth}
              maxLines={innerHeight - listTop}
            />
          );
        })}
      </Pane>
    );
    const detailPane = (
      <Pane
        title={selected ? itemRef(selected) : 'Details'}
        width={detailWidth}
        height={bodyHeight}
        focused={ui.pane === 'detail'}
      >
        {lines.slice(ui.scroll, ui.scroll + innerHeight).map((l, i) => (
          <Text key={i} wrap="truncate-end" {...(l.tone ? TONE[l.tone] : {})}>
            {l.text || ' '}
          </Text>
        ))}
      </Pane>
    );
    const pane = { repos: repoPane, items: itemPane, detail: detailPane };
    body = (
      <Box>
        {layout.show.map((p) => (
          <Box key={p}>{pane[p]}</Box>
        ))}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={columns} height={termRows}>
      {header}
      {body}
      {ui.mode.type === 'prompt' ? (
        <Box flexDirection="column" width={columns}>
          <Text wrap="truncate-end">
            <Text bold color="cyan">
              {promptLabel(PROMPT[ui.mode.prompt].title)}{' '}
            </Text>
            {ui.mode.value}
            <Text inverse> </Text>
          </Text>
          <Text dimColor wrap="truncate-end">
            {PROMPT[ui.mode.prompt].hint} · enter to apply · esc to cancel
          </Text>
        </Box>
      ) : (
        footer
      )}
    </Box>
  );
}

/** The slice of a list that fits `height` rows, keeping `index` in view. */
export function window<T>(list: T[], index: number, height: number): { value: T; index: number }[] {
  const h = Math.max(1, height);
  const start = Math.max(0, Math.min(index - Math.floor(h / 2), list.length - h));
  return list.slice(start, start + h).map((value, i) => ({ value, index: start + i }));
}

/**
 * `text`, led by `ref` (`owner/name` or `owner/name#12`) unless it names it already: as a whole
 * name (`#1` is not `#12`, `octo/api` not `octo/api-v2`), and never a bare `#12`, which could be
 * a draft's number.
 */
export function withRef(text: string, ref: string): string {
  let at = ref.startsWith('#') ? -1 : text.indexOf(ref);
  while (at >= 0) {
    const before = text.charAt(at - 1);
    const after = text.charAt(at + ref.length);
    if (
      !/[\w./-]/.test(before) &&
      !/[\w-]/.test(after) &&
      !/\.\w/.test(text.slice(at + ref.length, at + ref.length + 2))
    )
      return text;
    at = text.indexOf(ref, at + 1);
  }
  return `${ref}: ${text}`;
}

function toastStyle(tone: string | undefined) {
  return tone === 'error' ? { color: 'red' } : tone === 'success' ? { color: 'green' } : {};
}

function diffStyle(text: string) {
  if (text.startsWith('+++') || text.startsWith('---')) return { bold: true };
  if (text.startsWith('+')) return { color: 'green' };
  if (text.startsWith('-')) return { color: 'red' };
  if (text.startsWith('@@')) return { color: 'cyan' };
  return {};
}

/** Columns one press of [ or ] narrows or widens the repos pane. */
const REPOS_STEP = 2;

function Pane(props: {
  title: string;
  width: number;
  height: number;
  focused: boolean;
  children?: React.ReactNode;
}) {
  return (
    <Box
      flexDirection="column"
      width={props.width}
      height={props.height}
      borderStyle="round"
      borderColor={props.focused ? 'cyan' : 'gray'}
      paddingX={1}
      overflow="hidden"
    >
      <Box marginBottom={1} flexShrink={0}>
        <Text bold color={props.focused ? 'cyan' : undefined} wrap="truncate-end">
          {props.title}
        </Text>
      </Box>
      {props.children}
    </Box>
  );
}

function RowView(props: {
  row: Row;
  selected: boolean;
  focused: boolean;
  triage?: TriageSummary;
  width: number;
  numWidth: number;
  /** Lines the pane has room for: on a tiny terminal a long title keeps to one line. */
  maxLines: number;
}) {
  const { row, selected, focused } = props;
  if (row.type === 'empty') return <Text dimColor> {row.text}</Text>;
  if (row.type === 'group') {
    return (
      <Text inverse={selected && focused} bold={selected} dimColor={!selected}>
        {row.open ? '▾' : '▸'} {GROUP_LABEL[row.group]}
        {row.count !== undefined ? ` (${row.count})` : ''}
      </Text>
    );
  }
  const i = row.item;
  const irrelevant = props.triage?.relevant === false;
  const unseen = isUnseen(i);
  const progress = progressOf(i);
  const t = rowText(i, line1(i.title), props.width, props.numWidth);
  const hi = selected && focused;
  const dim = (irrelevant || (i.kind === 'pr' && i.isDraft === true)) && !selected;
  // Fixed columns: unseen, star, progress, number, title (padded so the highlight fills the row),
  // age. A long title continues on a second line, under itself.
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text color="yellow">{unseen ? '●' : ' '}</Text>
        <Text color="yellow">{i.starred ? '*' : ' '}</Text>
        <Text> </Text>
        <Text color={progress.color} dimColor={!progress.color}>
          {progress.mark}
        </Text>
        <Text inverse={hi} dimColor={!hi}>
          {` ${t.num} `}
        </Text>
        <Text inverse={hi} bold={selected || unseen} dimColor={dim}>
          {` ${t.title[0]} `}
        </Text>
        <Text inverse={hi} dimColor={!hi}>
          {t.age}
        </Text>
      </Text>
      {t.title[1] !== undefined && props.maxLines > 1 ? (
        <Text wrap="truncate-end">
          <Text>{'    '}</Text>
          <Text inverse={hi}>{' '.repeat(t.num.length + 2)}</Text>
          <Text inverse={hi} bold={selected || unseen} dimColor={dim}>
            {` ${t.title[1]} `}
          </Text>
          <Text inverse={hi}>{' '.repeat(t.age.length)}</Text>
        </Text>
      ) : null}
    </Box>
  );
}

/** A repo row's name: under its owner just the name, on its own `owner/name`. */
const repoLabelText = (t: { repo: WireRepo; depth: 0 | 1 }) =>
  t.depth ? `  ${t.repo.name}` : `${t.repo.owner}/${t.repo.name}`;

const GROUP_LABEL: Record<GroupKey, string> = { backlog: 'Backlog', closed: 'Done & ignored' };

/** Title, body and keys of a confirmation dialog. */
/** The user's staged instructions, exactly as the run gets them (control characters visible). */
function instructionLines(instructions: string | undefined): string[] {
  if (!instructions) return [];
  return [
    '',
    'Your instructions for this run (they cannot change the tools, the cost cap or what is posted):',
    ...clean(instructions)
      .split('\n')
      .map((l) => `  ${l}`),
  ];
}

export function confirmContent(c: Confirm): { title: string; lines: string[]; keys: string } {
  switch (c.type) {
    case 'post':
      return {
        title: `Post this ${c.what} publicly to ${c.ref} on GitHub?`,
        // The full text, with control characters made visible: approve exactly what is posted.
        lines: clean(c.body).split('\n'),
        keys: 'y  post it      n  cancel',
      };
    case 'fileIssue':
      return {
        title: `File this as a new issue in ${c.repo} on GitHub?`,
        // Exactly what is filed: the title on one line and the body, control characters visible.
        lines: [
          `Proposed issue ${c.index} of ${c.count}, found while working on ${c.ref}. Draft #${c.draftId}.`,
          '',
          `Title: ${line1(c.title)}`,
          '',
          ...clean(c.body).split('\n'),
          '',
          ...(c.duplicates.length
            ? [
                'Possible duplicates, open issues openCODE has fetched with a similar title:',
                ...c.duplicates.map((x) => `  ${x}`),
              ]
            : [
                `No open issue openCODE has fetched from ${c.repo} has a similar title (GitHub was not searched).`,
              ]),
        ],
        keys: 'y  file it      e  edit      x  discard      n  cancel',
      };
    case 'discardDraft':
      return {
        title: `Discard draft #${c.draftId} for ${c.ref}?`,
        lines: ['Nothing has been posted. The draft is kept in the history as discarded.'],
        keys: 'y  discard      n  cancel',
      };
    case 'implement':
      return {
        title: `${c.restart ? 'Start over: implement' : 'Implement'} the approved plan for ${c.ref}?`,
        lines: [
          `Claude will edit files and run commands (including ${c.repo}'s own build and test scripts) in a separate git worktree on your machine, then commit the result locally on ${c.branch}. Nothing is pushed or posted.`,
          sandboxNote(c.sandboxed),
          '',
          ...setupLines(c.checks),
          ...(c.checks.some((k) => !k.startsWith('setup: '))
            ? [
                'Afterwards openCODE runs these checks itself:',
                ...c.checks.filter((k) => !k.startsWith('setup: ')).map((k) => `  ${k}`),
                ...(c.fixRounds
                  ? [
                      `If one fails, Claude gets its output and tries to fix it (up to ${c.fixRounds} round${c.fixRounds === 1 ? '' : 's'}, same cost cap).`,
                    ]
                  : []),
              ]
            : [
                'No test or lint command is known, so no checks run afterwards (opencode repo set --test-cmd).',
              ]),
          ...(c.restart ? ['', 'The existing implementation on this branch is replaced.'] : []),
          ...instructionLines(c.instructions),
        ],
        keys: 'y  implement      n  cancel',
      };
    case 'reproduce':
      return {
        title: `${c.again ? 'Reproduce again' : 'Reproduce'} ${c.ref} before fixing it?`,
        lines: [
          `Claude gets the approved plan (not the issue text), writes the smallest failing test it can, and runs it, in a throwaway worktree on your machine. That runs ${c.repo}'s own code. Nothing is fixed, pushed or posted.`,
          sandboxNote(c.sandboxed),
          '',
          ...setupLines(c.setup),
          "openCODE then runs Claude's command again itself: it counts as reproduced only if it fails with the error Claude named.",
          'The worktree is removed afterwards; the test is kept with the result. Capped at budget.perRunUsd.',
          ...(c.again
            ? [
                '',
                c.instructions
                  ? 'Your instructions are part of what is cached: y is free only if you asked with exactly these before, on the same plan and code; otherwise Claude runs again. F always runs it.'
                  : 'If the plan and code are unchanged since the last reproduction, y shows that result for free; F runs Claude again anyway.',
              ]
            : []),
          ...instructionLines(c.instructions),
        ],
        keys: c.again
          ? 'y  reproduce      F  run Claude again      n  cancel'
          : 'y  reproduce      n  cancel',
      };
    case 'runChecks':
      return {
        title: `Run these checks on the implementation of ${c.ref}?`,
        lines: [
          ...setupLines(c.checks),
          ...c.checks.filter((k) => !k.startsWith('setup: ')).map((k) => `  ${k}`),
          '',
          'They run in its worktree on your machine, with no GitHub credentials. No Claude, no cost.',
          sandboxNote(c.sandboxed),
        ],
        keys: 'y  run them      n  cancel',
      };
    case 'openPr':
      return {
        title: `Push ${c.branch} (to your fork, created if needed) and open this pull request on ${c.ref.split('#')[0]}?`,
        lines: clean(c.body).split('\n'),
        keys: 'y  open the pull request      D  open it as a draft PR      n  cancel',
      };
    case 'stopJob':
      return {
        title: `Stop the Claude work on ${c.ref}?`,
        lines: [
          'A run in progress is ended, and queued work on this item is dropped. Nothing after the stop starts: no further Claude run, check or fix round.',
          'A run that had started counts at what it was allowed to spend (its cost cap), since what it used is unknown. What it already finished, such as a committed change, is kept.',
        ],
        keys: 'y  stop it      n  cancel',
      };
    case 'removeRepo':
      return {
        title: `Stop watching ${c.ref}?`,
        lines: [
          'This deletes its items, plans, drafts and notes from openCODE on this machine. Nothing on GitHub changes.',
        ],
        keys: 'y  remove      n  cancel',
      };
    case 'undoRefine':
      return {
        title: `Undo the latest refinement of ${c.ref}?`,
        lines: [
          `It is deleted, and the version it refined (${c.current}) is the current plan again. Its cost stays in the spend history. This refinement:`,
          '',
          ...clean(c.removedMd).split('\n'),
        ],
        keys: 'y  undo it      n  cancel',
      };
    case 'revertEdit':
      return {
        title: `Replace the current plan of ${c.ref} with ${c.to}?`,
        lines: [
          'Your current text is replaced; Y again goes back one more version. The text that comes back:',
          '',
          ...(c.legacy
            ? ["(Claude's plan as it was first written, from the output openCODE stored.)"]
            : c.md === null || !c.md.trim()
              ? ['(no text)']
              : clean(c.md).split('\n')),
        ],
        keys: 'y  revert      n  cancel',
      };
    case 'deleteNote':
      return {
        title: `Delete note #${c.noteId} on ${c.where}?`,
        lines: [...clean(c.body).split('\n'), '', 'It is no longer added to prompts. This cannot be undone.'],
        keys: 'y  delete      n  cancel',
      };
    case 'rebuildProfile':
      return {
        title: `Rebuild the repo profile of ${c.repo} with Claude?`,
        lines: [
          'Claude reads the repository (read-only) and writes a new summary of its layout, commands and conventions, which every later run starts from. It runs even if the profile looks up to date.',
          `It costs at most ${usd(c.capUsd)} (budget.perRunUsd), within the daily budget.`,
          ...(c.edited ? ['', 'You edited the current profile: your version is replaced.'] : []),
        ],
        keys: 'y  rebuild      n  cancel',
      };
  }
}

function ConfirmView(props: {
  title: Line[];
  lines: Line[];
  keys: string;
  scroll: number;
  bodyRows: number;
  width: number;
  height: number;
}) {
  const more = props.lines.length - props.scroll - props.bodyRows;
  return (
    <Box
      flexDirection="column"
      width={props.width}
      height={props.height}
      borderStyle="double"
      borderColor="yellow"
      paddingX={1}
    >
      {props.title.map((l, i) => (
        <Text key={i} bold color="yellow">
          {l.text}
        </Text>
      ))}
      <Text> </Text>
      {props.lines.slice(props.scroll, props.scroll + props.bodyRows).map((l, i) => (
        <Text key={i} wrap="truncate-end">
          {l.text || ' '}
        </Text>
      ))}
      <Box flexGrow={1} />
      {more > 0 ? (
        <Text color="yellow">
          ↓ {more} more line{more === 1 ? '' : 's'}: scroll to the end to confirm
        </Text>
      ) : (
        <Text bold>{props.keys}</Text>
      )}
    </Box>
  );
}

/** The setup step in a confirmation: what openCODE runs first, before Claude starts. */
function setupLines(commands: readonly string[]): string[] {
  const setup = commands.filter((k) => k.startsWith('setup: '));
  return setup.length
    ? [
        'First openCODE installs the dependencies (if this fails, nothing is spent on Claude):',
        ...setup.map((k) => `  ${k}`),
        '',
      ]
    : [];
}
