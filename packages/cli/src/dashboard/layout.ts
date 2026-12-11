import type { Pane } from './state.js';

/** From this width all three panes show. */
export const THREE_PANES = 120;
/** From this width the items and the detail show side by side; narrower, one pane at a time. */
export const TWO_PANES = 90;
/** The repos pane's default width: wide enough for most `owner/name` rows without truncation. */
const REPOS_MIN = 30;
const REPOS_MAX = 40;
/** The bounds when the user resizes the repos pane: it stays usable, and so do the items and detail. */
const REPOS_RESIZE_MIN = 20;
const OTHERS_MIN = 70;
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
 * while it has the focus. `reposWidth`, set when the user resizes the repos pane, replaces the
 * default width on three panes.
 */
export function paneLayout(columns: number, focus: Pane, repoLabel: number, reposWidth?: number): PaneLayout {
  if (columns >= THREE_PANES) {
    const repos =
      reposWidth === undefined
        ? Math.min(REPOS_MAX, Math.max(REPOS_MIN, repoLabel + 4))
        : Math.min(columns - OTHERS_MIN, Math.max(REPOS_RESIZE_MIN, reposWidth));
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
