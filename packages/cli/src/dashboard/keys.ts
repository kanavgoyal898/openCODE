import type { Detail } from './data.js';
import { PROGRESS, QUEUED } from './model.js';
import { postableDraft, prDraft, proposedIssues, reproductionOf, workable } from './detail.js';

/** A key and what it does, as the footer and the help screen show it. */
export type Hint = readonly [key: string, label: string];

/** Every key, grouped by what it is for. `?` shows this; the footer shows only what fits now. */
export const HELP_GROUPS: readonly { title: string; keys: readonly Hint[] }[] = [
  {
    title: 'Move around',
    keys: [
      ['↑ ↓  j k', 'move · scroll the detail'],
      ['← →  h l', 'switch pane (repos, items, detail)'],
      ['tab  1  2', 'Issues / Pull requests'],
      ['enter', 'open an item · expand Backlog and Done · fold an owner'],
      ['esc', 'back · clear the filter'],
      ['/', 'filter (e.g. is:unseen label:bug crash)'],
    ],
  },
  {
    title: 'Ask Claude (read-only)',
    keys: [
      ['t', 'triage with the cheap model'],
      ['p  P', 'plan · plan with the deep model'],
      ['r', 'refine the plan'],
      ['+  -', 'add your instructions to the next Claude run on this item (t p b i w) · clear them'],
      ['X', "stop Claude's running or queued work on this item (asks first)"],
      ['Z  Y', 'undo the latest refinement · revert your latest plan edit (each asks first)'],
    ],
  },
  {
    title: 'Reply and file issues (nothing is posted until you confirm)',
    keys: [
      ['a', 'review and post the draft (asks first)'],
      ['e', 'edit the draft in $EDITOR'],
      ['d', 'discard the draft'],
      ['I', 'file a proposed issue in the repo (asks first; e edits it, x discards it)'],
    ],
  },
  {
    title: 'Write code (in a local worktree)',
    keys: [
      ['b', 'reproduce the bug: Claude writes and runs a failing test (asks first)'],
      ['i', 'implement the plan (asks first)'],
      ['v', 'view the changes'],
      ['T', "run the repo's tests and lint again (free)"],
      ['w', 'review the changes with a read-only run (free if already reviewed)'],
      ['o', 'push and open the pull request (asks first)'],
    ],
  },
  {
    title: 'The item',
    keys: [
      ['C', 'show all comments · show fewer'],
      ['g', 'open on GitHub'],
      ['s  x  D', 'star · ignore · mark done'],
      ['U', 'mark unseen (or seen again)'],
    ],
  },
  {
    title: 'Marks in the list',
    keys: [
      ['●', 'not looked at yet (on a repo: new items, or notes in magenta)'],
      ['*', 'starred'],
      ...[...new Map(Object.values(PROGRESS).map((p) => [p.mark, p.label])).entries()],
      [QUEUED.mark, QUEUED.label],
    ] as Hint[],
  },
  {
    title: 'Repos and views',
    keys: [
      ['n  R', 'watch a repo · remove the selected repo'],
      ['space  u', 'pause or resume the repo · poll now'],
      ['m', "memory: the repo's profile and notes, and Claude's suggested notes"],
      ['[  ]', 'narrow or widen the repos pane (or drag its edge with the mouse)'],
      ['c', 'spend and budget'],
      ['?', 'this list'],
      ['q', 'quit'],
    ],
  },
];

/** The help screen's rows: a heading per group, a blank line between groups. */
export type HelpRow = { heading: string } | { key: string; label: string } | { blank: true };
export const HELP_ROWS: readonly HelpRow[] = HELP_GROUPS.flatMap((g, i) => [
  ...(i ? [{ blank: true } as const] : []),
  { heading: g.title },
  ...g.keys.map(([key, label]) => ({ key, label })),
]);

export interface HintContext {
  pane: 'repos' | 'items' | 'detail';
  /** The selected item's detail, once loaded. */
  detail: Detail | null;
  /** Whether an item is selected in the list. */
  hasItem: boolean;
  /** Whether the item's fetched conversation has comments for `C` to expand. */
  hasComments?: boolean;
  /** The Repositories cursor is on an owner's row (enter folds it; repo keys don't apply). */
  ownerRow?: boolean;
}

/** What can be done with this item now: the keys `nextSteps` offers, under the same conditions. */
export function itemHints(d: Detail): Hint[] {
  const out: Hint[] = [];
  const plan = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
  if (postableDraft(d)) out.push(['a', 'post reply']);
  if (proposedIssues(d).length) out.push(['I', 'file issue']);
  if (d.suggestedNotes) out.push(['m', 'notes']);
  if (!plan) {
    out.push(['p', 'plan']);
    if (!d.analyses.some((a) => a.stage === 'triage')) out.push(['t', 'triage']);
    return out;
  }
  if (!d.impl && workable(d) && plan.outputMd?.trim()) {
    const repro = reproductionOf(d);
    if (!repro || repro.stale) out.push(['b', 'reproduce']);
    out.push(['i', 'implement']);
  }
  if (d.impl?.commitSha && (!d.impl.review || d.impl.review.stale)) out.push(['w', 'review']);
  if (d.impl?.commitSha && workable(d)) out.push(['o', 'open PR']);
  if (d.impl) out.push(['v', 'changes']);
  out.push(['r', 'refine']);
  return out;
}

/** The footer's keys for the focused pane and the selected item. */
export function footerHints(c: HintContext): Hint[] {
  if (c.pane === 'repos' && c.ownerRow)
    return [
      ['↑↓', 'repo'],
      ['enter', 'show/hide'],
      ['→', 'items'],
      ['n', 'watch'],
    ];
  if (c.pane === 'repos')
    return [
      ['↑↓', 'repo'],
      ['→', 'items'],
      ['n', 'watch'],
      ['space', 'pause'],
      ['u', 'poll'],
      ['R', 'remove'],
    ];
  const d = c.detail;
  const item = d ? itemHints(d) : [];
  if (c.pane === 'detail')
    return [
      ['↑↓', 'scroll'],
      ['esc', 'back'],
      ...item,
      ...(d && (postableDraft(d) ?? prDraft(d)) ? ([['e', 'edit draft']] as Hint[]) : []),
      ...(c.hasComments ? ([['C', 'comments']] as Hint[]) : []),
      ['g', 'GitHub'],
    ];
  return [
    ['↑↓', 'move'],
    ...(c.hasItem ? ([['enter', 'open']] as Hint[]) : []),
    ...item,
    ['tab', 'issues/PRs'],
    ['/', 'filter'],
    ...(c.hasItem
      ? ([
          ['s', 'star'],
          ['x', 'ignore'],
        ] as Hint[])
      : []),
  ];
}

const SEP = '   ';
const show = ([k, v]: Hint) => `${k} ${v}`;

/**
 * The hints as one line no wider than `width`: as many as fit, in order, and always the way to
 * the full list (`? keys`) and out (`q quit`), so the line is never cut mid-word.
 */
export function fitHints(hints: readonly Hint[], width: number): string {
  const tail: Hint[] = [
    ['?', 'keys'],
    ['q', 'quit'],
  ];
  const end = tail.map(show).join(SEP);
  let line = '';
  for (const h of hints) {
    const next = line ? `${line}${SEP}${show(h)}` : show(h);
    if (next.length + SEP.length + end.length > width) break;
    line = next;
  }
  return line ? `${line}${SEP}${end}` : end;
}
