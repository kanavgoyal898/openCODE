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

/** "3m ago", "2h ago", "5d ago". */
export function ago(date: Date | string | null | undefined, now = Date.now()): string {
  const s = date ? seconds(date, now) : null;
  if (s === null) return '—';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
