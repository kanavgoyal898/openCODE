import { showDeceptiveChars } from '@opencode/core/rpc';

/**
 * A diff made safe for a terminal. Unlike other text, a carriage return shows as `\u{d}`, not
 * as a line break: in a diff it would start a display line with no +/- marker (new text that
 * looks unchanged), and a change of line endings alone would show as two identical lines.
 */
export function showDiff(diff: string): string {
  return showDeceptiveChars(diff.replace(/\r/g, '\\u{d}'));
}

/** Minimal ANSI styling; disabled when not a TTY or when NO_COLOR is set. */
export function styles(enabled: boolean) {
  const wrap = (open: number, close: number) => (s: string) =>
    enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s;
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    blue: wrap(34, 39),
    magenta: wrap(35, 39),
    cyan: wrap(36, 39),
  };
}
export type Styles = ReturnType<typeof styles>;

/** Visible width (ignores ANSI escapes). */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
export const stripAnsi = (s: string) => s.replace(ANSI, '');
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (s: string) => Array.from(segmenter.segment(s), (x) => x.segment);
/** Terminal columns of one grapheme: wide (CJK, fullwidth, emoji) = 2, combining marks = 0. */
function cellWidth(g: string): number {
  const cp = g.codePointAt(0)!;
  if (/\p{Extended_Pictographic}/u.test(g) && (g.length > 1 || cp >= 0x1f000)) return 2;
  if (/^\p{M}+$/u.test(g)) return 0;
  return (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
    ? 2
    : 1;
}
/** Visible width in terminal columns (ignores ANSI escapes). */
export const width = (s: string) => graphemes(stripAnsi(s)).reduce((n, g) => n + cellWidth(g), 0);

/**
 * Left-aligned columns separated by two spaces; the last column is never padded. With
 * `maxWidth` (the terminal width), the last column is shortened so rows don't wrap.
 */
export function table(rows: string[][], header?: string[], opts: { maxWidth?: number } = {}): string {
  const all = header ? [header, ...rows] : rows;
  if (all.length === 0) return '';
  const cols = Math.max(...all.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, i) => Math.max(...all.map((r) => width(r[i] ?? ''))));
  const used = widths.slice(0, -1).reduce((a, w) => a + w + 2, 0);
  const room = opts.maxWidth ? Math.max(20, opts.maxWidth - used) : Infinity;
  return all
    .map((r) =>
      r
        .map((c, i) => {
          if (i < r.length - 1) return c + ' '.repeat(widths[i]! - width(c));
          return width(c) > room && c === stripAnsi(c) ? truncate(c, room) : c;
        })
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

/** One line of at most `max` terminal columns, cut on grapheme boundaries. */
export function truncate(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  if (width(one) <= max) return one;
  let out = '';
  let w = 0;
  for (const g of graphemes(one)) {
    const cw = cellWidth(g);
    if (w + cw > max - 1) break;
    out += g;
    w += cw;
  }
  return `${out}…`;
}

const seconds = (date: Date | string, now: number) => {
  const t = new Date(date).getTime();
  return Number.isNaN(t) ? null : Math.max(0, Math.round((now - t) / 1000));
};

/** A count for a narrow column: 999, 1.2k, 15k, 1.5m. */
export function compactNumber(n: number): string {
  const short = (v: number, unit: string) =>
    `${v < 10 ? (Math.floor(v * 10) / 10).toString() : Math.floor(v)}${unit}`;
  if (n < 1000) return String(n);
  if (n < 1_000_000) return short(n / 1000, 'k');
  return short(n / 1_000_000, 'm');
}

export const usd = (n: number) => `$${n.toFixed(n !== 0 && n < 0.01 ? 4 : 2)}`;
/** "$1.20 of $5.00", or "$1.20 (no daily limit)" when `budget.dailyUsd` is off. */
export const spendOf = (spent: number, limit: number | null) =>
  limit === null ? `${usd(spent)} (no daily limit)` : `${usd(spent)} of ${usd(limit)}`;

/**
 * After `analyses.revert`: what the plan is now, and what reverting again would do (`again` names
 * the action: "Revert again" in the CLI, "Y" in the dashboard).
 */
export function revertMessage(a: { userEdited: boolean; versions?: unknown[] }, again: string): string {
  if (a.versions?.length)
    return `the plan is now ${a.userEdited ? 'your previous edit' : "Claude's version"}. ${again} to go back further.`;
  // No versions left. Not edited: Claude's original, the end of the line.
  if (!a.userEdited) return "the plan is now Claude's original. There is nothing further to revert.";
  // An edit made before versions were kept: only Claude's text, rendered from its stored output.
  return `the plan is now your previous edit. ${again} to get Claude's original back, if its stored output can still be shown.`;
}

/** Compact age for tables: "45s", "3m", "2h", "5d", "4mo", "2y". */
export function age(date: Date | string | null | undefined, now = Date.now()): string {
  const s = date ? seconds(date, now) : null;
  if (s === null) return '—';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 60) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 730) return `${Math.floor(s / (86400 * 30))}mo`;
  return `${Math.floor(s / (86400 * 365))}y`;
}

/**
 * Light Markdown for a terminal: headings and **bold** in bold, `code` in cyan, links as
 * "text (url)". Without colour the text is left exactly as written.
 */
export function terminalMarkdown(md: string, c: Styles, enabled: boolean): string {
  if (!enabled) return md;
  let inFence = false;
  return md
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return c.dim(line);
      }
      if (inFence) return c.cyan(line);
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) return c.bold(h[1]!.length <= 2 ? h[2]!.toUpperCase() : h[2]!);
      // Code spans (any backtick run, closed by the same run) are taken out first, so nothing
      // inside them is treated as emphasis or a link.
      let out = '';
      let last = 0;
      for (const m of line.matchAll(/(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g)) {
        out += inline(line.slice(last, m.index), c) + c.cyan(m[2]!.trim());
        last = m.index + m[0].length;
      }
      return out + inline(line.slice(last), c);
    })
    .join('\n');
}

/** Links as "text (url)" (URLs may hold balanced parentheses) and **bold**, outside code spans. */
function inline(text: string, c: Styles): string {
  return text
    .replace(
      /\[([^\]]+)\]\((https?:(?:[^()\s]|\([^()\s]*\))+)\)/g,
      (_, t: string, u: string) => `${t} \uE000${u}\uE001`,
    )
    .replace(/\*\*([^*]+)\*\*/g, (_, x: string) => c.bold(x))
    .replace(/\uE000([^\uE001]*)\uE001/g, (_, u: string) => c.dim(`(${u})`));
}

/** How long something has run: "12s", "1m 12s", "1h 3m". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** "3m ago", "2h ago", "5d ago". */
export function ago(date: Date | string | null | undefined, now = Date.now()): string {
  const s = date ? seconds(date, now) : null;
  if (s === null) return '—';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** The Claude plan's usage as `status` and `cost.summary` report it (`claudeLimits`). */
export interface WireClaudeLimits {
  windows: { name: string; usedFraction: number; resetsAt: string | null; status: string }[];
  status: string;
  usingOverage: boolean;
  observedAt: string;
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly Opus',
  seven_day_sonnet: 'Weekly Sonnet',
};
/** Names are plain identifiers (validated by the daemon); unknown ones are shown as words. */
export const windowLabel = (name: string) => WINDOW_LABELS[name] ?? name.replace(/_/g, ' ');

/** A text progress bar: `fraction` (0..1) of `width` cells filled. */
export function meter(fraction: number, width = 20): string {
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  const full = Math.round(f * width);
  return '█'.repeat(full) + '░'.repeat(width - full);
}

/** "2h 15m", "3d 4h", "40m": time until `iso`, or null if it has passed. */
export function untilText(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const m = Math.ceil((new Date(iso).getTime() - now) / 60_000);
  if (!Number.isFinite(m) || m <= 0) return null;
  if (m < 60) return `${m}m`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}

interface LimitRow {
  label: string;
  /** Share left, 0..1. */
  left: number;
  /** The window reset after the reading: it is full again (as far as openCODE knows). */
  reset: boolean;
  resetsIn: string | null;
  reached: boolean;
}

/** One row per window of the last reading, as of `now`. */
export function limitRows(l: WireClaudeLimits, now = Date.now()): LimitRow[] {
  return l.windows.map((w) => {
    const reset = !!w.resetsAt && new Date(w.resetsAt).getTime() <= now;
    return {
      label: windowLabel(w.name),
      left: reset ? 1 : 1 - w.usedFraction,
      reset,
      resetsIn: reset ? null : untilText(w.resetsAt, now),
      reached: !reset && w.status === 'rejected',
    };
  });
}

const pct = (f: number) => `${Math.round(f * 100)}%`;

/** Lines for `status`, `cost` and the dashboard's spend view: a bar per window of the plan. */
export function limitLines(l: WireClaudeLimits | null | undefined, now = Date.now()): string[] {
  if (!l)
    return [
      'Claude plan: not known yet. It is shown after the next Claude run (API-key billing reports none).',
    ];
  const rows = limitRows(l, now);
  const lines = rows.map((r) => {
    const what = r.reset
      ? 'reset since the last reading'
      : r.reached
        ? `limit reached${r.resetsIn ? `, resets in ${r.resetsIn}` : ''}`
        : r.resetsIn
          ? `resets in ${r.resetsIn}`
          : '';
    return `${r.label.padEnd(13)} ${meter(r.left)} ${pct(r.left).padStart(4)} left${what ? ` · ${what}` : ''}`;
  });
  if (!rows.length && l.status === 'rejected') lines.push('Claude plan limit reached.');
  if (l.usingOverage) lines.push('Using extra usage beyond the plan.');
  lines.push(`Claude plan usage as of ${ago(l.observedAt, now)} (updated by every Claude run).`);
  return lines;
}

/** Short form for the dashboard header: "Claude 5-hour █████░ 88% left · Weekly ███░░░ 51% left". */
export function limitsCompact(l: WireClaudeLimits | null | undefined, now = Date.now()): string | null {
  if (!l) return null;
  const rows = limitRows(l, now);
  if (!rows.length) return l.status === 'rejected' ? 'Claude plan limit reached' : null;
  return `Claude ${rows.map((r) => `${r.label} ${meter(r.left, 6)} ${r.reached ? 'limit reached' : `${pct(r.left)} left`}`).join(' · ')}`;
}

/** The honest line in the reproduce and implement confirmations: what the run can do (ADR 0014). */
export function sandboxNote(enabled: boolean): string {
  return enabled
    ? 'Sandboxed: writes only inside the worktree, network only to package registries, and your ssh, cloud, GitHub and registry credentials are not readable.'
    : "Not sandboxed (sandbox.enabled is off): the repository's code runs as you, with your files and network.";
}
