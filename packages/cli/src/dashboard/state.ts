/**
 * The dashboard's UI state (what is selected, which pane has focus, which dialog is open) and a
 * pure reducer for it. Data from the daemon lives elsewhere; actions carry the sizes they clamp to.
 */
import { showDeceptiveChars } from '@opencode/core/rpc';
import { elapsed } from '../format.js';
import type { GroupKey, ItemKind } from './model.js';

export type Pane = 'repos' | 'items' | 'detail';
export const PANES: readonly Pane[] = ['repos', 'items', 'detail'];

export type PromptKind = 'filter' | 'refine' | 'addRepo' | 'note';

/** The Memory view (`m`) of a repo, opened from an item (whose notes it lists first) or not. */
export interface MemoryMode {
  type: 'memory';
  repoId: number;
  repo: string;
  itemId: number | null;
  itemNumber: number | null;
  cursor: number;
}

/** An action that changes something outside this machine (or deletes local work) waits for `y`. */
export type Confirm =
  | { type: 'post'; draftId: number; ref: string; what: string; body: string; force: boolean }
  | { type: 'discardDraft'; draftId: number; ref: string }
  /** File a proposed issue (ADR 0013): `title` and `body` are pinned by the approval hash. */
  | {
      type: 'fileIssue';
      draftId: number;
      ref: string;
      repo: string;
      title: string;
      body: string;
      /** Open issues openCODE has fetched with a similar title, as `#n title`. */
      duplicates: string[];
      /** Which of the item's open proposals this is (1-based), and how many there are. */
      index: number;
      count: number;
    }
  | {
      type: 'implement';
      itemId: number;
      ref: string;
      branch: string;
      repo: string;
      restart: boolean;
      /** The checks openCODE runs afterwards, as `kind: command` (shown in the dialog). */
      checks: string[];
      /** Pins them: the daemon refuses if they changed before the run. */
      checksHash: string;
      /** `implement.fixRounds`: whether to say Claude will try to fix failing checks. */
      fixRounds: number;
      /** `sandbox.enabled`: the dialog says what the run can reach. */
      sandboxed: boolean;
      /** The user's instructions for this run, as staged when the dialog opened (ADR 0017). */
      instructions?: string;
    }
  | {
      type: 'runChecks';
      itemId: number;
      ref: string;
      checks: string[];
      checksHash: string;
      sandboxed: boolean;
    }
  /** `again`: a reproduction exists. `y` still lets the cache answer; `F` forces a new run. */
  | {
      type: 'reproduce';
      itemId: number;
      ref: string;
      repo: string;
      again: boolean;
      /** The setup step run first, as `setup: command` (none, or one). */
      setup: string[];
      /** Pins it: the daemon refuses if it changed before the run. */
      checksHash: string;
      sandboxed: boolean;
      /** The user's instructions for this run, as staged when the dialog opened (ADR 0017). */
      instructions?: string;
    }
  | { type: 'openPr'; itemId: number; ref: string; branch: string; body: string }
  | { type: 'removeRepo'; repoId: number; ref: string }
  /** `X`: stop the item's running or queued Claude work (`jobs.cancel`). */
  | { type: 'stopJob'; itemId: number; ref: string }
  /** Undo the latest refinement; `current` is what the plan goes back to. */
  | { type: 'undoRefine'; analysisId: number; ref: string; removedMd: string; current: string }
  /** Undo the latest edit of a plan; `to` names the text that comes back, shown in `md`. */
  | {
      type: 'revertEdit';
      analysisId: number;
      ref: string;
      to: string;
      /** The text that comes back; `legacy`: Claude's, rendered again by the daemon. */
      md: string | null;
      legacy: boolean;
      /** Pins the text being replaced (`draftBodyHash`). */
      currentHash: string;
    }
  | { type: 'deleteNote'; noteId: number; body: string; where: string; back: MemoryMode }
  | {
      type: 'rebuildProfile';
      repoId: number;
      repo: string;
      /** A profile the user edited is replaced too (the dialog says so). */
      edited: boolean;
      capUsd: number;
      back: MemoryMode;
    };

export type Mode =
  | { type: 'normal' }
  /** `back`: opened from the Memory view, which it returns to. */
  | { type: 'help'; back?: MemoryMode }
  | {
      type: 'prompt';
      prompt: PromptKind;
      value: string;
      /** `note`: where the new note goes; the prompt returns to the Memory view. */
      note?: { repoId: number; itemId: number | null; back: MemoryMode };
    }
  | MemoryMode
  | { type: 'confirm'; confirm: Confirm }
  /** A read-only text view (cost summary, implementation diff); scrolls like the detail pane. */
  | { type: 'view'; title: string; lines: string[] };

export type Tone = 'info' | 'success' | 'error';

export interface UiState {
  pane: Pane;
  /** The cursor in the Repositories pane: a row of `repoTree` (an owner or a repo). */
  repoIndex: number;
  /** Owners whose repos are folded away (lower case). */
  collapsedOwners: string[];
  kind: ItemKind;
  rowIndex: number;
  /** First visible line of the detail pane (or of a text view). */
  scroll: number;
  /** First visible line of a dialog, help or text view (kept apart so closing one keeps `scroll`). */
  dialogScroll: number;
  /** Expanded groups, per tab. */
  open: Record<ItemKind, GroupKey[]>;
  /** The applied filter ('' = none). */
  filter: string;
  mode: Mode;
  toast: { text: string; tone: Tone } | null;
  /**
   * Actions that failed, oldest first. They stay, beside any later toast, until a key is pressed
   * with one on screen: actions on several items finish in any order, and none goes unseen.
   */
  failures: { id: number; text: string }[];
  /** The last failure's id: ids keep counting, so a key never dismisses a newer failure. */
  failureSeq: number;
  /**
   * What runs, by slot: an item's ref for an action on it (one at a time per item), '' for any
   * other action (one at a time). `since` (ms) is for the elapsed time beside it.
   */
  busy: Record<string, BusyEntry>;
  /** `+`: the user's instructions for the next Claude run on an item, by item id (ADR 0017). */
  staged: Record<number, string>;
  /** The latest run on an item that failed or was stopped, until one works (this session only). */
  lastRun: Record<number, LastRun>;
  /**
   * The phase of the job running on an item (`job.progress`), by item id, whoever started it:
   * a request that joins a running job, or waits behind a background one, sees it too.
   */
  phases: Record<number, string>;
  /**
   * Items whose job the daemon runs now (`queue.changed`); null until it says (just connected, or
   * a daemon that doesn't): only then can "waiting for its turn" be claimed.
   */
  activeItems: number[] | null;
}

/** An action that runs; `stoppable`: a daemon job X can stop (a Claude run, the checks). */
export interface BusyEntry {
  text: string;
  since: number;
  stoppable?: boolean;
  /** A daemon job on this item: its `job.progress` phases show beside it. */
  itemId?: number;
}

/** The phases that end a job: the item has no running job until the next one starts. */
const END_PHASES = new Set(['done', 'failed', 'stopped']);

/** What a busy entry is doing now: its item's job phase, or that it is queued behind another. */
export function busyPhase(e: BusyEntry, s: Pick<UiState, 'phases' | 'activeItems'>): string | undefined {
  if (e.itemId === undefined || !e.stoppable) return undefined;
  // Queued: the daemon runs one Claude job per repo at a time.
  const phase = s.phases[e.itemId];
  if (phase || !s.activeItems || s.activeItems.includes(e.itemId)) return phase;
  return 'waiting for its turn';
}

/** A run that didn't finish: what went wrong, and the key that runs it again. */
export interface LastRun {
  stopped: boolean;
  message: string;
  key: string;
}

export const initialState: UiState = {
  pane: 'items',
  repoIndex: 0,
  collapsedOwners: [],
  kind: 'issue',
  rowIndex: 0,
  scroll: 0,
  dialogScroll: 0,
  open: { issue: [], pr: [] },
  filter: '',
  mode: { type: 'normal' },
  toast: null,
  failures: [],
  failureSeq: 0,
  busy: {},
  staged: {},
  lastRun: {},
  phases: {},
  activeItems: null,
};

export type Action =
  | { type: 'move'; delta: number; max: number }
  | { type: 'moveTo'; index: number; max: number }
  /** Put the item cursor on a row without resetting the detail scroll (the item is the same). */
  | { type: 'select'; index: number; max: number }
  /** Put the repo cursor on a repo (the same repo, after the list changed). */
  | { type: 'selectRepo'; index: number; max: number }
  | { type: 'focus'; pane: Pane }
  | { type: 'cyclePane'; delta: 1 | -1; panes?: readonly Pane[] }
  | { type: 'setKind'; kind: ItemKind }
  | { type: 'toggleKind' }
  | { type: 'toggleGroup'; group: GroupKey }
  /** Fold or unfold an owner's repos in the Repositories pane. */
  | { type: 'toggleOwner'; owner: string }
  /** Scroll the open dialog, or else the detail pane; `to` jumps (0 = top, Infinity = end). */
  | { type: 'scroll'; delta?: number; to?: number; max: number }
  | { type: 'setFilter'; filter: string }
  | { type: 'mode'; mode: Mode }
  | { type: 'promptInput'; value: string }
  /** `outcome`: how an action ended (an error then sticks), not a refusal or a hint. */
  | { type: 'toast'; text: string; tone?: Tone; outcome?: boolean }
  /** A key was pressed with `text`, the oldest failure, on screen. */
  | { type: 'dismissFailure'; id: number }
  | { type: 'clearToast' }
  | { type: 'busy'; slot: string; text: string | null; at?: number; stoppable?: boolean; itemId?: number }
  /** `job.progress` from the daemon: a job on the item started a phase. */
  | { type: 'phase'; itemId: number; phase: string }
  /** The daemon connection closed: a daemon that stopped mid-job never sends its end phase. */
  | { type: 'disconnected' }
  /** `queue.changed`: the keys of the jobs the daemon runs now. */
  | { type: 'queue'; active: string[] }
  /**
   * Stage (`text`) or clear (null) an item's instructions. `ifText`: clear only while they are
   * still that text (a run used them; the user may have staged new ones meanwhile).
   */
  | { type: 'stage'; itemId: number; text: string | null; ifText?: string }
  /** A run on the item ended: `failed` keeps it for the retry hint, null clears it. */
  | { type: 'lastRun'; itemId: number; failed: LastRun | null }
  /** The data changed underneath: keep the cursor inside the lists. */
  | { type: 'clamp'; repos: number; rows: number };

const clamp = (n: number, max: number) => Math.max(0, Math.min(n, Math.max(0, max - 1)));

export function reducer(s: UiState, a: Action): UiState {
  switch (a.type) {
    case 'move': {
      if (s.mode.type !== 'normal' || s.pane === 'detail')
        return reducer(s, { type: 'scroll', delta: a.delta, max: a.max });
      if (s.pane === 'repos') {
        const repoIndex = clamp(s.repoIndex + a.delta, a.max);
        // A different repo starts at the top of its list.
        return repoIndex === s.repoIndex ? s : { ...s, repoIndex, rowIndex: 0, scroll: 0 };
      }
      const rowIndex = clamp(s.rowIndex + a.delta, a.max);
      return rowIndex === s.rowIndex ? s : { ...s, rowIndex, scroll: 0 };
    }
    case 'moveTo':
      return reducer(s, {
        type: 'move',
        delta: a.index - (s.pane === 'repos' ? s.repoIndex : s.rowIndex),
        max: a.max,
      });
    case 'select': {
      const rowIndex = clamp(a.index, a.max);
      return rowIndex === s.rowIndex ? s : { ...s, rowIndex };
    }
    case 'selectRepo': {
      const repoIndex = clamp(a.index, a.max);
      return repoIndex === s.repoIndex ? s : { ...s, repoIndex };
    }
    case 'focus':
      return { ...s, pane: a.pane };
    case 'cyclePane': {
      const panes = a.panes ?? PANES;
      const i = Math.max(0, panes.indexOf(s.pane));
      return { ...s, pane: panes[(i + a.delta + panes.length) % panes.length]! };
    }
    case 'setKind':
      return a.kind === s.kind ? s : { ...s, kind: a.kind, rowIndex: 0, scroll: 0 };
    case 'toggleKind':
      return reducer(s, { type: 'setKind', kind: s.kind === 'issue' ? 'pr' : 'issue' });
    case 'toggleGroup': {
      const cur = s.open[s.kind];
      const next = cur.includes(a.group) ? cur.filter((g) => g !== a.group) : [...cur, a.group];
      return { ...s, open: { ...s.open, [s.kind]: next } };
    }
    case 'toggleOwner': {
      const o = a.owner.toLowerCase();
      const cur = s.collapsedOwners;
      return { ...s, collapsedOwners: cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o] };
    }
    case 'scroll': {
      const key = s.mode.type === 'normal' ? 'scroll' : 'dialogScroll';
      const target = a.to ?? s[key] + (a.delta ?? 0);
      return { ...s, [key]: Math.max(0, Math.min(target, Math.max(0, a.max))) };
    }
    case 'setFilter':
      return { ...s, filter: a.filter.trim(), rowIndex: 0, scroll: 0, mode: { type: 'normal' } };
    case 'mode':
      return { ...s, mode: a.mode, dialogScroll: 0 };
    case 'promptInput':
      return s.mode.type === 'prompt' ? { ...s, mode: { ...s.mode, value: a.value } } : s;
    case 'toast': {
      const tone = a.tone ?? 'info';
      // A failed action sticks (see `failures`); everything else is a toast that fades.
      if (a.outcome && tone === 'error') {
        const id = s.failureSeq + 1;
        return { ...s, failures: [...s.failures, { id, text: a.text }], failureSeq: id };
      }
      return { ...s, toast: { text: a.text, tone } };
    }
    case 'dismissFailure':
      return s.failures[0]?.id === a.id ? { ...s, failures: s.failures.slice(1) } : s;
    case 'clearToast':
      return s.toast ? { ...s, toast: null } : s;
    case 'busy': {
      const { [a.slot]: old, ...rest } = s.busy;
      if (a.text === null) return old ? { ...s, busy: rest } : s;
      const entry: BusyEntry = { text: a.text, since: a.at ?? old?.since ?? 0 };
      if (a.stoppable) entry.stoppable = true;
      if (a.itemId !== undefined) entry.itemId = a.itemId;
      return { ...s, busy: { ...rest, [a.slot]: entry } };
    }
    case 'phase': {
      const { [a.itemId]: _old, ...rest } = s.phases;
      const phases = END_PHASES.has(a.phase) ? rest : { ...rest, [a.itemId]: a.phase };
      return { ...s, phases };
    }
    case 'disconnected':
      return { ...s, phases: {}, activeItems: null };
    case 'queue':
      // Job keys end in `:<itemId>` (the daemon's analysisJob); others are ignored.
      return {
        ...s,
        activeItems: a.active.flatMap((k) => {
          const id = Number(k.slice(k.lastIndexOf(':') + 1));
          return k.includes(':') && Number.isInteger(id) && id > 0 ? [id] : [];
        }),
      };
    case 'stage': {
      if (a.ifText !== undefined && s.staged[a.itemId] !== a.ifText) return s;
      const { [a.itemId]: _old, ...rest } = s.staged;
      return { ...s, staged: a.text ? { ...rest, [a.itemId]: a.text } : rest };
    }
    case 'lastRun': {
      const { [a.itemId]: _old, ...rest } = s.lastRun;
      if (!a.failed && !_old) return s;
      return { ...s, lastRun: a.failed ? { ...rest, [a.itemId]: a.failed } : rest };
    }
    case 'clamp': {
      const repoIndex = clamp(s.repoIndex, a.repos);
      const rowIndex = clamp(s.rowIndex, a.rows);
      return repoIndex === s.repoIndex && rowIndex === s.rowIndex ? s : { ...s, repoIndex, rowIndex };
    }
  }
}

/**
 * The status line while something runs: the newest action, for how long, and how many others run.
 * Null when nothing runs. `short`: to share the line with a toast (no hint in brackets).
 */
export function busyLine(
  s: Pick<UiState, 'busy' | 'phases' | 'activeItems'>,
  now: number,
  short = false,
): string | null {
  const all = Object.values(s.busy).sort((a, b) => b.since - a.since);
  const newest = all[0];
  if (!newest) return null;
  const others = all.length - 1;
  const text = short ? newest.text.replace(/ \([^)]*\)$/, '') : newest.text;
  const phase = busyPhase(newest, s);
  const more = others ? (short ? ` (+${others})` : ` (+${others} more running)`) : '';
  // The phase comes over the socket: shown like detail.ts's line1, escapes visible, one line.
  const shown = phase && showDeceptiveChars(phase.replace(/\r\n?/g, '\n')).replace(/\s+/g, ' ').trim();
  return `⋯ ${text}${shown ? ` · ${shown}` : ''} · ${elapsed(now - newest.since)}…${more}`;
}
