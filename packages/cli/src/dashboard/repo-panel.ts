/**
 * The Repositories pane's details panel for the selected repo, as plain lines: what GitHub says
 * about it (description, stars, forks, contributors…) and openCODE's own state (unseen items,
 * suggested notes, polling). Pure: App.tsx loads the data. GitHub text goes through `line1`.
 */
import { ago, compactNumber } from '../format.js';
import type { WireRepoDetails } from './data.js';
import { line1, type Line } from './detail.js';
import { repoMeta, type WireRepo } from './model.js';

export type RepoDetailsView =
  | { state: 'loading' }
  | { state: 'ok'; details: WireRepoDetails }
  /** An older daemon without `repos.details`: only openCODE's own lines. */
  | { state: 'unsupported' }
  /** The message is for logs and tests; the panel only says that loading failed. */
  | { state: 'error'; message: string };

export interface RepoCounts {
  unseen?: number;
  suggestedNotes?: number;
  byKind?: Partial<Record<'issue' | 'pr', { open?: number }>>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${compactNumber(n)} ${n === 1 ? one : many}`;
const join = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join('  ·  ');

export function repoPanelLines(
  repo: WireRepo,
  view: RepoDetailsView,
  counts: RepoCounts | undefined,
  now = Date.now(),
): Line[] {
  const L: Line[] = [];
  // What needs the user first, then what GitHub says, then openCODE's polling state.
  const mine = join(
    counts?.unseen ? `${counts.unseen} new` : '',
    counts?.suggestedNotes ? plural(counts.suggestedNotes, 'note') + ' to review' : '',
  );
  if (mine) L.push({ text: mine, tone: counts?.suggestedNotes ? 'warn' : 'accent', own: true });
  if (view.state === 'ok') {
    const d = view.details;
    if (d.description?.trim()) L.push({ text: line1(d.description), tone: 'dim' });
    L.push({ text: join(plural(d.stars, 'star'), plural(d.forks, 'fork')), own: true });
    if (d.contributors !== null) L.push({ text: plural(d.contributors, 'contributor'), own: true });
    const about = join(
      d.language && line1(d.language),
      d.license && line1(d.license),
      d.archived && 'archived',
    );
    if (about) L.push({ text: about, tone: d.archived ? 'warn' : undefined, own: true });
    if (d.pushedAt) L.push({ text: `pushed ${ago(d.pushedAt, now)}`, tone: 'dim' });
  } else if (view.state === 'loading') L.push({ text: 'Loading from GitHub…', tone: 'dim' });
  // One short line: the panel is small, and the error is not this repo's fault.
  else if (view.state === 'error') L.push({ text: "Couldn't load details from GitHub.", tone: 'warn' });
  const issues = counts?.byKind?.issue?.open;
  const prs = counts?.byKind?.pr?.open;
  if (issues !== undefined || prs !== undefined)
    L.push({
      text:
        join(issues !== undefined && plural(issues, 'issue'), prs !== undefined && plural(prs, 'PR')) +
        ' open',
      own: true,
    });
  L.push({ text: repoMeta(repo, now).join('  ·  '), tone: 'dim', own: true });
  return L;
}
