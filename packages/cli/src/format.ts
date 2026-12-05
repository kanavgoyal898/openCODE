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
const width = (s: string) => stripAnsi(s).length;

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

export function truncate(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

export const usd = (n: number) => `$${n.toFixed(n !== 0 && n < 0.01 ? 4 : 2)}`;

/** Compact age for tables: "45s", "3m", "2h", "5d", "4mo", "2y". */
export function age(date: Date | string | null | undefined, now = Date.now()): string {
  if (!date) return '—';
  const s = Math.max(0, Math.round((now - new Date(date).getTime()) / 1000));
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
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return c.dim(line);
      }
      if (inFence) return c.cyan(line);
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) return c.bold(h[1]!.length <= 2 ? h[2]!.toUpperCase() : h[2]!);
      // Code spans are taken out first, so nothing inside them is treated as emphasis or a link.
      return line
        .split(/(`[^`]+`)/)
        .map((part, i) =>
          i % 2
            ? c.cyan(part.slice(1, -1))
            : part
                .replace(
                  /\[([^\]]+)\]\((https?:[^)\s]+)\)/g,
                  (_, t: string, u: string) => `${t} \uE000${u}\uE001`,
                )
                .replace(/\*\*([^*]+)\*\*/g, (_, x: string) => c.bold(x))
                .replace(/\uE000([^\uE001]*)\uE001/g, (_, u: string) => c.dim(`(${u})`)),
        )
        .join('');
    })
    .join('\n');
}

/** "3m ago", "2h ago", "5d ago". */
export function ago(date: Date | string | null | undefined, now = Date.now()): string {
  if (!date) return '—';
  const s = Math.max(0, Math.round((now - new Date(date).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
