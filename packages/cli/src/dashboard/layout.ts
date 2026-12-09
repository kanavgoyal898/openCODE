import type { Pane } from './state.js';

/** From this width all three panes show. */
export const THREE_PANES = 120;
/** From this width the items and the detail show side by side; narrower, one pane at a time. */
export const TWO_PANES = 90;
/** Wide enough for the empty pane's 'Press n to watch one.' */
const REPOS_MIN = 26;
const REPOS_MAX = 28;
/** The items pane's share of the room beside the repos; the detail, which wraps, gets the rest. */
const ITEMS_SHARE = 0.45;

export interface PaneLayout {
  /** The panes on screen, left to right. */
  show: Pane[];
  repos: number;
  items: number;
  detail: number;
}

/**
 * Which panes fit and how wide each is. `repoLabel` is the widest repo row's text, so the repos
 * pane takes no more room than its names need. On two panes the repo list stands in for the items
 * while it has the focus.
 */
export function paneLayout(columns: number, focus: Pane, repoLabel: number): PaneLayout {
  if (columns >= THREE_PANES) {
    const repos = Math.min(REPOS_MAX, Math.max(REPOS_MIN, repoLabel + 4));
    const items = Math.floor((columns - repos) * ITEMS_SHARE);
    return { show: ['repos', 'items', 'detail'], repos, items, detail: columns - repos - items };
  }
  if (columns >= TWO_PANES) {
    const left = Math.floor(columns * ITEMS_SHARE);
    return {
      show: [focus === 'repos' ? 'repos' : 'items', 'detail'],
      repos: left,
      items: left,
      detail: columns - left,
    };
  }
  return { show: [focus], repos: columns, items: columns, detail: columns };
}

/** A repo row's badges: unseen items and suggested notes waiting for review. */
export function repoBadges(c: { unseen?: number; suggestedNotes?: number } | undefined): string[] {
  return [
    c?.unseen ? `${c.unseen} new` : '',
    c?.suggestedNotes ? `${c.suggestedNotes} note${c.suggestedNotes === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
}
