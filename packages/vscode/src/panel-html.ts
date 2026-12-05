/**
 * The item detail panel: one webview per issue/PR showing its triage, plan, drafts,
 * implementation and history, with buttons for every next step.
 *
 * Pure (no `vscode` import) so it can be unit-tested. Everything shown comes from Claude output
 * or GitHub, i.e. untrusted text, so it is HTML-escaped and rendered by a deliberately small
 * Markdown subset; the webview also runs under a strict CSP (no remote content, nonce'd script).
 */

import type { WireItem, WireRepo } from './model.js';

export interface PanelAnalysis {
  id: number;
  stage: string;
  model: string | null;
  output: unknown;
  outputMd: string | null;
  userEdited: boolean;
  costUsd: number;
  createdAt: string;
}
export interface PanelDraft {
  id: number;
  type: string;
  body: string;
  status: string;
  githubUrl: string | null;
  userEdited: boolean;
}
export interface PanelNote {
  id: number;
  body: string;
}
export interface PanelImplementation {
  record: {
    branch: string;
    worktree: string;
    commitSha: string | null;
    summary: string;
    changes?: { path: string; what: string }[];
    tests?: { command: string | null; passed: boolean | null; notes: string };
    followUps?: string[];
  };
}
export interface PanelData {
  /** `ghUpdatedAt`: last activity on GitHub (the row's own `updatedAt` changes on every local edit). */
  item: WireItem & { ghUpdatedAt?: string | null };
  repo: WireRepo;
  analyses: PanelAnalysis[];
  drafts: PanelDraft[];
  notes: PanelNote[];
  implementation: PanelImplementation | null;
}

// ---------------------------------------------------------------- messages (webview → extension)

export const PANEL_COMMANDS = [
  'plan',
  'planDeep',
  'triage',
  'refine',
  'openPlan',
  'implement',
  'showImplementation',
  'discardImplementation',
  'openPr',
  'openOnGitHub',
  'star',
  'unstar',
  'ignore',
  'done',
  'editDraft',
  'postDraft',
  'discardDraft',
  'openUrl',
] as const;
export type PanelCommand = (typeof PANEL_COMMANDS)[number];
export type PanelMessage =
  | { cmd: Exclude<PanelCommand, 'editDraft' | 'postDraft' | 'discardDraft' | 'openUrl'> }
  | { cmd: 'editDraft' | 'postDraft' | 'discardDraft'; draftId: number }
  | { cmd: 'openUrl'; url: string };

/** Validate a message from the webview (it renders untrusted text, so treat it as untrusted too). */
export function parsePanelMessage(raw: unknown): PanelMessage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const cmd = m.cmd;
  if (typeof cmd !== 'string' || !(PANEL_COMMANDS as readonly string[]).includes(cmd)) return null;
  if (cmd === 'editDraft' || cmd === 'postDraft' || cmd === 'discardDraft') {
    return Number.isInteger(m.draftId) && (m.draftId as number) > 0
      ? { cmd, draftId: m.draftId as number }
      : null;
  }
  if (cmd === 'openUrl') return typeof m.url === 'string' && safeUrl(m.url) ? { cmd, url: m.url } : null;
  return { cmd } as PanelMessage;
}

/** Only web links leave the panel (no `command:`, `file:`, `vscode:` … URIs). */
export function safeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- markdown (safe subset)

export function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function inline(raw: string): string {
  // Code spans and links become placeholders first, so emphasis can't reach inside them.
  const held: string[] = [];
  const hold = (html: string) => `\uE000${held.push(html) - 1}\uE000`;
  let out = escapeHtml(raw.replaceAll('\uE000', ''));
  out = out.replace(/`([^`]+)`/g, (_, c: string) => hold(`<code>${c}</code>`));
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, text: string, href: string) => {
    const url = href.replaceAll('&amp;', '&');
    return safeUrl(url) ? hold(`<a href="#" data-cmd="openUrl" data-href="${href}">${text}</a>`) : whole;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[\s(])[*_]([^*_\s][^*_]*)[*_](?=$|[\s).,;:!?])/g, '$1<em>$2</em>');
  return out.replace(/\uE000(\d+)\uE000/g, (_, i: string) => held[Number(i)]!);
}

/** Render a small, safe Markdown subset: headings, lists, quotes, code, tables, links, emphasis. */
export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];
  let para: string[] = [];
  let list = null as { tag: 'ul' | 'ol'; items: string[] } | null;
  const flushPara = () => {
    if (para.length) html.push(`<p>${inline(para.join(' '))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list)
      html.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  const flush = () => {
    flushPara();
    flushList();
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      while (++i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!)) body.push(lines[i]!);
      html.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const rows: string[][] = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!); i++) {
        const cells = lines[i]!.trim()
          .slice(1, -1)
          .split('|')
          .map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
      }
      i--;
      const [head, ...body] = rows;
      html.push(
        `<table><thead><tr>${(head ?? []).map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>` +
          `<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`,
      );
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(heading[1]!.length + 2, 6);
      html.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      html.push('<hr>');
      continue;
    }
    const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushPara();
      const tag = item[1] ? 'ul' : 'ol';
      if (list?.tag !== tag) {
        flushList();
        list = { tag, items: [] };
      }
      list.items.push(item[3]!.replace(/^\[( |x)\]\s+/i, (_, x: string) => (x === ' ' ? '☐ ' : '☑ ')));
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const quote: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]!); i++) quote.push(lines[i]!.replace(/^\s*>\s?/, ''));
      i--;
      html.push(`<blockquote>${renderMarkdown(quote.join('\n'))}</blockquote>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flush();
  return html.join('\n');
}

// ---------------------------------------------------------------- view model

interface Triage {
  relevant: boolean;
  category: string;
  difficulty: string;
  summary: string;
  reason: string;
}

function asTriage(output: unknown): Triage | null {
  const o = output as Partial<Triage> | null;
  return o &&
    typeof o.relevant === 'boolean' &&
    typeof o.category === 'string' &&
    typeof o.difficulty === 'string'
    ? {
        relevant: o.relevant,
        category: o.category,
        difficulty: o.difficulty,
        summary: typeof o.summary === 'string' ? o.summary : '',
        reason: typeof o.reason === 'string' ? o.reason : '',
      }
    : null;
}

const newestFirst = (a: PanelAnalysis, b: PanelAnalysis) => b.id - a.id;

/** What the panel shows, derived from the RPC data. */
export function panelModel(d: PanelData) {
  const analyses = [...d.analyses].sort(newestFirst);
  const triageRow = analyses.find((a) => a.stage === 'triage');
  const plan = analyses.find((a) => (a.stage === 'plan' || a.stage === 'refine') && a.outputMd);
  const effort = (plan?.output as { effort?: unknown } | undefined)?.effort;
  const openDrafts = d.drafts.filter((x) => x.status === 'draft');
  const prDraft = openDrafts.find((x) => x.type === 'pr');
  return {
    ref: `${d.repo.owner}/${d.repo.name}#${d.item.number}`,
    triage: triageRow ? asTriage(triageRow.output) : null,
    plan,
    effort: typeof effort === 'string' ? effort : null,
    openDrafts,
    pastDrafts: d.drafts.filter((x) => x.status !== 'draft'),
    canOpenPr: d.item.kind === 'issue' && Boolean(d.implementation?.record.commitSha && prDraft),
    totalCost: d.analyses.reduce((sum, a) => sum + (a.costUsd || 0), 0),
    history: analyses,
  };
}

// ---------------------------------------------------------------- html

const money = (usd: number) => (usd === 0 ? '$0' : usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`);

function ago(iso: string | null | undefined, now: number): string {
  if (!iso) return '';
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  const units: [number, string][] = [
    [86400 * 365, 'y'],
    [86400 * 30, 'mo'],
    [86400, 'd'],
    [3600, 'h'],
    [60, 'm'],
  ];
  for (const [n, u] of units) if (s >= n) return `${Math.floor(s / n)}${u} ago`;
  return '';
}

const button = (
  cmd: PanelCommand,
  label: string,
  opts: { primary?: boolean; draftId?: number; title?: string } = {},
) =>
  `<button class="${opts.primary ? 'primary' : 'secondary'}" data-cmd="${cmd}"` +
  `${opts.draftId ? ` data-draft="${opts.draftId}"` : ''}${opts.title ? ` title="${escapeHtml(opts.title)}"` : ''}>${escapeHtml(label)}</button>`;

const pill = (text: string, cls = '') => `<span class="pill ${cls}">${escapeHtml(text)}</span>`;

const DRAFT_LABEL: Record<string, string> = {
  comment: 'Comment',
  review: 'Review',
  pr: 'Pull request description',
};

export function renderPanelHtml(d: PanelData, o: { nonce: string; cspSource: string; now?: number }): string {
  const m = panelModel(d);
  const now = o.now ?? Date.now();
  const { item } = d;
  const isPr = item.kind === 'pr';
  const closed = item.status === 'done' || item.status === 'ignored';

  // Header
  const labels = item.labels.map((l) => pill(l, 'label')).join('');
  const header = `
<header>
  <div class="eyebrow">
    <a href="#" data-cmd="openOnGitHub">${escapeHtml(m.ref)}</a>
    ${pill(isPr ? 'Pull request' : 'Issue', isPr ? 'kind-pr' : 'kind-issue')}
    ${pill(item.state, `state-${escapeHtml(item.state)}`)}
    ${pill(item.status, `status status-${escapeHtml(item.status)}`)}
    ${item.starred ? pill('★ starred', 'star') : ''}
  </div>
  <h1>${escapeHtml(item.title)}</h1>
  <div class="meta">${item.author ? `by ${escapeHtml(item.author)}` : ''}${item.ghUpdatedAt ? ` · updated on GitHub ${ago(item.ghUpdatedAt, now)}` : ''}${m.totalCost ? ` · ${money(m.totalCost)} spent on analysis` : ''}</div>
  ${labels ? `<div class="labels">${labels}</div>` : ''}
</header>`;

  // Primary actions depend on where the item is in its flow.
  const actions: string[] = [];
  if (!m.plan) actions.push(button('plan', 'Plan', { primary: true }), button('planDeep', 'Plan (deep)'));
  else actions.push(button('refine', 'Refine…', { primary: true }), button('plan', 'Re-plan'));
  if (!m.triage) actions.push(button('triage', 'Triage'));
  if (m.plan && !isPr && !d.implementation) actions.push(button('implement', 'Implement…'));
  if (m.plan && !isPr && d.implementation && !d.implementation.record.commitSha) {
    actions.push(button('implement', 'Re-implement…', { title: 'The last run changed nothing' }));
  }
  if (m.canOpenPr) actions.unshift(button('openPr', 'Open Pull Request…', { primary: true }));
  const secondary = [
    button('openOnGitHub', 'Open on GitHub'),
    item.starred ? button('unstar', 'Unstar') : button('star', 'Star'),
    closed ? '' : button('done', 'Mark done'),
    closed ? '' : button('ignore', 'Ignore'),
  ].join('');
  const toolbar = `<nav class="toolbar"><div>${actions.join('')}</div><div>${secondary}</div></nav>`;

  // Triage
  const t = m.triage;
  const triage = t
    ? `
<section class="card">
  <h2>Triage</h2>
  <div class="badges">
    ${pill(t.relevant ? 'relevant' : 'not relevant', t.relevant ? 'good' : 'muted')}
    ${pill(t.category, 'category')}
    ${pill(`difficulty: ${t.difficulty}`, `difficulty-${escapeHtml(t.difficulty)}`)}
    ${m.effort ? pill(`effort: ${m.effort}`, 'effort') : ''}
  </div>
  ${t.summary ? `<p>${escapeHtml(t.summary)}</p>` : ''}
  ${t.reason ? `<p class="muted">${escapeHtml(t.reason)}</p>` : ''}
</section>`
    : '';

  // Plan
  const plan = m.plan
    ? `
<section class="card">
  <div class="section-head">
    <h2>Plan</h2>
    <span class="muted">${[
      m.plan.model,
      money(m.plan.costUsd),
      ago(m.plan.createdAt, now),
      m.plan.userEdited ? 'edited by you' : '',
    ]
      .filter((x): x is string => Boolean(x))
      .map(escapeHtml)
      .join(' · ')}</span>
    ${button('openPlan', 'Edit')}
  </div>
  <div class="markdown">${renderMarkdown(m.plan.outputMd!)}</div>
</section>`
    : `
<section class="card empty">
  <h2>Plan</h2>
  <p class="muted">No plan yet. <strong>Plan</strong> asks Claude for a summary, root cause, affected files, steps, risks and a test plan${isPr ? ', plus a draft review' : ''}. Nothing is posted.</p>
</section>`;

  // Drafts
  const draftCard = (x: PanelDraft) => {
    const isPrDraft = x.type === 'pr';
    const buttons =
      x.status === 'draft'
        ? [
            button('editDraft', 'Edit', { draftId: x.id }),
            isPrDraft
              ? m.canOpenPr
                ? button('openPr', 'Open Pull Request…', { primary: true })
                : ''
              : button('postDraft', 'Approve & Post…', { primary: true, draftId: x.id }),
            button('discardDraft', 'Discard', { draftId: x.id }),
          ].join('')
        : x.githubUrl && safeUrl(x.githubUrl)
          ? `<a href="#" data-cmd="openUrl" data-href="${escapeHtml(x.githubUrl)}">View on GitHub</a>`
          : '';
    return `
<div class="draft ${x.status === 'draft' ? '' : 'past'}">
  <div class="section-head">
    <h3>${escapeHtml(DRAFT_LABEL[x.type] ?? x.type)} ${pill(x.status, `draft-${escapeHtml(x.status)}`)}${x.userEdited ? pill('edited by you', 'muted') : ''}</h3>
    <span class="buttons">${buttons}</span>
  </div>
  <div class="markdown">${renderMarkdown(x.body)}</div>
</div>`;
  };
  const drafts =
    m.openDrafts.length || m.pastDrafts.length
      ? `
<section class="card">
  <h2>Drafts</h2>
  <p class="muted small">Nothing is posted until you approve it, and you confirm the exact text first.</p>
  ${m.openDrafts.map(draftCard).join('')}
  ${m.pastDrafts.length ? `<details><summary>${m.pastDrafts.length} posted or discarded</summary>${m.pastDrafts.map(draftCard).join('')}</details>` : ''}
</section>`
      : '';

  // Implementation
  const r = d.implementation?.record;
  const impl = r
    ? `
<section class="card">
  <div class="section-head">
    <h2>Implementation</h2>
    <span class="muted"><code>${escapeHtml(r.branch)}</code>${r.commitSha ? ` · <code>${escapeHtml(r.commitSha.slice(0, 12))}</code> (local)` : ' · no changes'}</span>
    <span class="buttons">${button('showImplementation', 'Diff / Worktree')}${button('discardImplementation', 'Discard')}</span>
  </div>
  <p>${escapeHtml(r.summary)}</p>
  ${
    r.tests
      ? `<p>${pill(r.tests.passed === true ? 'tests passed' : r.tests.passed === false ? 'tests failed' : 'tests not run', r.tests.passed === true ? 'good' : r.tests.passed === false ? 'bad' : 'muted')} ${r.tests.command ? `<code>${escapeHtml(r.tests.command)}</code>` : ''}</p>${r.tests.notes ? `<p class="muted">${escapeHtml(r.tests.notes)}</p>` : ''}`
      : ''
  }
  ${r.changes?.length ? `<ul class="files">${r.changes.map((c) => `<li><code>${escapeHtml(c.path)}</code> ${escapeHtml(c.what)}</li>`).join('')}</ul>` : ''}
  ${r.followUps?.length ? `<h3>Follow-ups</h3><ul>${r.followUps.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul>` : ''}
</section>`
    : '';

  // Notes
  const notes = d.notes.length
    ? `<section class="card"><h2>Notes</h2><ul>${d.notes.map((n) => `<li>${inline(n.body)}</li>`).join('')}</ul><p class="muted small">Notes are included in Claude's prompts for this item.</p></section>`
    : '';

  // History
  const history = m.history.length
    ? `
<section class="card">
  <details>
    <summary>History · ${m.history.length} run${m.history.length === 1 ? '' : 's'} · ${money(m.totalCost)}</summary>
    <table class="history"><thead><tr><th>Stage</th><th>Model</th><th>Cost</th><th>When</th></tr></thead><tbody>
    ${m.history
      .map(
        (a) =>
          `<tr><td>${escapeHtml(a.stage)}${a.userEdited ? ' ✎' : ''}</td><td>${escapeHtml(a.model ?? '—')}</td><td>${money(a.costUsd)}</td><td>${escapeHtml(ago(a.createdAt, now))}</td></tr>`,
      )
      .join('')}
    </tbody></table>
  </details>
</section>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${o.nonce}'; script-src 'nonce-${o.nonce}'; font-src ${o.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(m.ref)}</title>
<style nonce="${o.nonce}">${CSS}</style>
</head>
<body>
${header}
${toolbar}
<main>${triage}${plan}${drafts}${impl}${notes}${history}</main>
<script nonce="${o.nonce}">
  const vscode = acquireVsCodeApi();
  document.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-cmd]') : null;
    if (!el) return;
    e.preventDefault();
    if (el.tagName === 'BUTTON') {
      if (el.disabled) return;
      el.disabled = true; // until the next render: a double-click must not start two runs
    }
    vscode.postMessage({
      cmd: el.dataset.cmd,
      draftId: el.dataset.draft ? Number(el.dataset.draft) : undefined,
      url: el.dataset.href,
    });
  });
</script>
</body>
</html>`;
}

const CSS = `
:root { --gap: 12px; }
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground);
  background: var(--vscode-editor-background); padding: 0 20px 40px; max-width: 980px; margin: 0 auto; line-height: 1.5; }
header { padding-top: 18px; }
.eyebrow { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.eyebrow > a { font-family: var(--vscode-editor-font-family); margin-right: 4px; }
h1 { font-size: 1.5em; margin: 8px 0 4px; font-weight: 600; }
h2 { font-size: 1.1em; margin: 0 0 8px; font-weight: 600; }
h3 { font-size: 1em; margin: 0; font-weight: 600; display: flex; gap: 6px; align-items: center; }
.markdown h3, .markdown h4, .markdown h5, .markdown h6 { margin: 14px 0 6px; display: block; }
.meta, .muted { color: var(--vscode-descriptionForeground); }
.small { font-size: 0.9em; }
.labels { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 4px; }
a { color: var(--vscode-textLink-foreground); text-decoration: none; cursor: pointer; }
a:hover { text-decoration: underline; color: var(--vscode-textLink-activeForeground); }
.pill { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 0.85em; white-space: nowrap;
  background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
.pill.label { background: transparent; border: 1px solid var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
.pill.muted { background: transparent; border: 1px solid var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
.pill.good, .pill.state-open, .pill.difficulty-trivial, .pill.difficulty-easy { background: var(--vscode-testing-iconPassed, #388a34); color: #fff; }
.pill.bad, .pill.difficulty-hard { background: var(--vscode-testing-iconFailed, #c72e0f); color: #fff; }
.pill.difficulty-medium { background: var(--vscode-editorWarning-foreground, #b89500); color: #000; }
.pill.state-closed, .pill.status-done, .pill.status-ignored, .pill.draft-discarded { opacity: 0.75; }
.pill.kind-pr { background: var(--vscode-charts-purple, #8957e5); color: #fff; }
.pill.kind-issue { background: var(--vscode-charts-blue, #1f6feb); color: #fff; }
.pill.status-new { background: var(--vscode-charts-orange, #d18616); color: #000; }
.pill.draft-posted { background: var(--vscode-testing-iconPassed, #388a34); color: #fff; }
.pill.star { background: transparent; color: var(--vscode-charts-yellow, #d4a72c); border: 1px solid currentColor; }
.toolbar { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px;
  padding: 10px 0; margin: 10px 0 4px; background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-panel-border); }
.toolbar > div, .buttons { display: flex; flex-wrap: wrap; gap: 6px; }
button { font: inherit; padding: 4px 12px; border-radius: 2px; border: 1px solid var(--vscode-button-border, transparent); cursor: pointer; }
button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
button.primary:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
button:disabled { opacity: 0.6; cursor: progress; }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
.card { margin-top: var(--gap); padding: 14px 16px; border: 1px solid var(--vscode-panel-border); border-radius: 6px;
  background: var(--vscode-sideBar-background, transparent); }
.card.empty { border-style: dashed; }
.section-head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 6px; }
.section-head h2, .section-head h3 { margin: 0; }
.section-head .buttons, .section-head > button { margin-left: auto; }
.badges { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
.draft { border-top: 1px solid var(--vscode-panel-border); padding-top: 10px; margin-top: 10px; }
.draft.past { opacity: 0.85; }
.markdown p { margin: 6px 0; }
.markdown ul, .markdown ol, .card ul { padding-left: 22px; margin: 6px 0; }
code { font-family: var(--vscode-editor-font-family); font-size: 0.92em; background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
pre { background: var(--vscode-textCodeBlock-background); padding: 10px; border-radius: 4px; overflow-x: auto; }
pre code { padding: 0; background: none; }
blockquote { margin: 6px 0; padding-left: 10px; border-left: 3px solid var(--vscode-textBlockQuote-border); color: var(--vscode-descriptionForeground); }
table { border-collapse: collapse; margin: 6px 0; }
th, td { border: 1px solid var(--vscode-panel-border); padding: 3px 8px; text-align: left; }
details summary { cursor: pointer; color: var(--vscode-descriptionForeground); }
table.history { margin-top: 8px; width: 100%; }
ul.files code { margin-right: 6px; }
hr { border: none; border-top: 1px solid var(--vscode-panel-border); }
`;
