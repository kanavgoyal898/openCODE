/**
 * The detail pane as plain lines with a tone each, wrapped to the pane's width. Text from GitHub
 * and Claude is untrusted: control characters and bidi overrides are shown as visible escapes, so
 * they can't restyle or overwrite the screen.
 */
import type { BusyEntry, LastRun } from './state.js';
import {
  memoryUsed,
  planReproductionId,
  ReproduceRecordSchema,
  TriageOutputSchema,
  unconfirmedReason,
} from '@opencode/core';
import { showDeceptiveChars } from '@opencode/core/rpc';
import { ago, usd, width } from '../format.js';
import type {
  Detail,
  Implementation,
  LinksView,
  ThreadView,
  WireComment,
  WireDraft,
  WireLinkedItem,
} from './data.js';

export type LineTone =
  'title' | 'heading' | 'dim' | 'accent' | 'success' | 'warn' | 'danger' | 'code' | 'label';
export interface Line {
  text: string;
  tone?: LineTone;
  /** openCODE's own wording (no text from GitHub or Claude): wraps between fields (`wrap`). */
  own?: boolean;
}

export const clean = (text: string) => showDeceptiveChars(text.replace(/\r\n?/g, '\n'));
// Escapes first: JS `\s` also matches U+FEFF, which must be shown, not collapsed into a space.
export const line1 = (text: string) => clean(text).replace(/\s+/g, ' ').trim();

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

const FIELD_SEP = '  ·  ';

/**
 * Word-wrap one line to `cols` terminal columns (long words are split). The text comes out as it
 * went in, apart from where it breaks: draft bodies and dialogs must show exactly what is posted.
 *
 * `own` is for lines openCODE writes itself (the item's meta line, headings, key hints), never
 * text from GitHub or Claude: those break between "  ·  " fields with no stray dot, and a key
 * hint ("a  post the reply") continues under its text.
 */
export function wrap(text: string, cols: number, own = false): string[] {
  if (cols < 4 || width(text) <= cols) return [text];
  if (own) {
    const fields = text.split(FIELD_SEP);
    if (fields.length > 1 && fields.every((f) => f.trim() && width(f) <= cols)) {
      const out: string[] = [];
      for (const f of fields) {
        const last = out.length ? out[out.length - 1]! : null;
        if (last !== null && width(last + FIELD_SEP + f) <= cols) out[out.length - 1] = last + FIELD_SEP + f;
        else out.push(f);
      }
      return out;
    }
  }
  const first = /^\s*/.exec(text)![0];
  const indent = own && /^\S {2}(?=\S)/.test(text) ? '   ' : first;
  const out: string[] = [];
  let cur = first;
  const push = () => {
    out.push(cur.trimEnd());
    cur = indent;
  };
  for (const word of text.slice(first.length).split(/(\s+)/)) {
    if (!word) continue;
    if (width(cur + word) <= cols) {
      cur += word;
      continue;
    }
    if (/^\s+$/.test(word)) {
      push();
      continue;
    }
    if (cur.trim()) push();
    for (const { segment } of segmenter.segment(word)) {
      if (width(cur + segment) > cols && cur.trim()) push();
      cur += segment;
    }
  }
  if (cur.trim()) out.push(cur.trimEnd());
  return out.length ? out : [''];
}

export const wrapLines = (lines: Line[], cols: number): Line[] =>
  lines.flatMap((l) =>
    wrap(l.text, cols, l.own).map((text) => ({ text, ...(l.tone ? { tone: l.tone } : {}) })),
  );

/**
 * How much of an item's description the detail pane shows: lines and characters both count, since
 * GitHub text is rarely hard-wrapped and one paragraph can fill the pane once wrapped.
 */
export const DESCRIPTION_LINES = 12;
export const DESCRIPTION_CHARS = 800;

/**
 * The start of an item's description, so the triage, plan and draft stay near the top. HTML
 * comments (issue-template instructions GitHub hides) are dropped, and runs of blank lines collapse.
 */
export function descriptionPreview(
  body: string,
  max: { lines: number; chars: number } = { lines: DESCRIPTION_LINES, chars: DESCRIPTION_CHARS },
): { lines: Line[]; cut: boolean } {
  const all = markdownLines(body.replace(/<!--[\s\S]*?(?:-->|$)/g, '')).filter(
    (l, i, xs) => l.text.trim() || xs[i - 1]?.text.trim(),
  );
  while (all.length && !all.at(-1)!.text.trim()) all.pop();
  const lines: Line[] = [];
  let chars = 0;
  for (const l of all) {
    if (lines.length === max.lines || chars >= max.chars) return { lines, cut: true };
    const room = max.chars - chars;
    if (l.text.length > room) {
      // Cut on a code point, never inside a surrogate pair.
      lines.push({ ...l, text: `${[...l.text].slice(0, room).join('').trimEnd()}…` });
      return { lines, cut: true };
    }
    lines.push(l);
    chars += l.text.length;
  }
  return { lines, cut: false };
}

const DRAFT_LABEL: Record<string, string> = {
  comment: 'Comment',
  review: 'Review',
  pr: 'Pull request description',
  issue: 'Proposed issue',
};

/** The comment or review the `a` key would post (PR descriptions are used by `o` instead). */
export const postableDraft = (d: Detail): WireDraft | undefined =>
  d.drafts.find((x) => x.status === 'draft' && (x.type === 'comment' || x.type === 'review'));
/** The item's open proposed issues (ADR 0013), oldest first: `I` files them one at a time. */
export const proposedIssues = (d: Detail): WireDraft[] =>
  d.drafts.filter((x) => x.status === 'draft' && x.type === 'issue').sort((a, b) => a.id - b.id);
export const prDraft = (d: Detail): WireDraft | undefined =>
  d.drafts.find((x) => x.status === 'draft' && x.type === 'pr');

/** Same preconditions as the implement pipeline, so the hints never offer an action that fails. */
export const workable = (d: Detail) =>
  d.item.kind === 'issue' &&
  d.item.state === 'open' &&
  d.item.status !== 'done' &&
  d.item.status !== 'ignored';

/** Lines of each waiting draft shown in the detail pane (the dialogs show all of it). */
export const DRAFT_PREVIEW_LINES = 4;

/** Comments shown before `C` expands the conversation, and how much of each. */
export const COLLAPSED_COMMENTS = 5;
const COMMENT_PREVIEW = { lines: 6, chars: 400 };

export interface DetailView {
  /** The item's GitHub conversation; absent when it wasn't requested (nothing to fetch). */
  thread?: ThreadView;
  /** `C`: every fetched comment, in full, instead of the latest few, cut. */
  allComments?: boolean;
  /** Issues and PRs linked to this one; absent when not requested. */
  links?: LinksView;
  /** The user's instructions staged for the next run on this item (`+`, ADR 0017). */
  staged?: string;
  /** The latest run on the item that failed or was stopped (this session). */
  lastRun?: LastRun;
  /** What runs on the item now (its busy slot), if anything. */
  /** What runs on the item, with what it is doing now (`busyPhase`). */
  running?: BusyEntry & { phase?: string };
}

const RELATION: Record<WireLinkedItem['relation'], string> = {
  closes: 'closed by this',
  mentions: 'mentioned here',
  'mentioned-in': 'mentions this',
};

/** One line per linked item: `PR #45  merged  Fix the crash  ·  mentions this`. */
export function linkLines(links: readonly WireLinkedItem[], repo: string): Line[] {
  const width = Math.max(...links.map((l) => (l.kind === 'pr' ? 2 : 5)));
  return links.map((l) => {
    const state = l.merged ? 'merged' : l.state;
    const where = l.repo.toLowerCase() === repo.toLowerCase() ? '' : line1(l.repo);
    return {
      text: `${(l.kind === 'pr' ? 'PR' : 'Issue').padEnd(width)} ${where}#${l.number}  ${state.padEnd(6)}  ${line1(l.title)}  ·  ${RELATION[l.relation]}`,
      tone: l.merged ? 'success' : l.state === 'open' ? 'accent' : 'dim',
    };
  });
}

export function detailLines(d: Detail, now = Date.now(), view: DetailView = {}): Line[] {
  const { item } = d;
  const L: Line[] = [];
  const blank = () => L.push({ text: '' });
  const section = (title: string, meta = '') => {
    blank();
    L.push({ text: meta ? `${title}  ·  ${meta}` : title, tone: 'heading', own: true });
  };
  /** A result the user steered with `+` says so, with the instructions (ADR 0017). */
  const yours = (output: unknown) => {
    const v = (output as { instructions?: unknown } | null)?.instructions;
    if (typeof v === 'string' && v) L.push({ text: `Made with your instructions: ${line1(v)}`, tone: 'dim' });
  };

  L.push({ text: line1(item.title), tone: 'title' });
  L.push({
    // The pane title names the repo but is cut on a long name, so the number is always here.
    text: [
      `#${item.number}`,
      item.kind === 'pr' ? 'pull request' : 'issue',
      item.state,
      item.status,
      item.isDraft ? 'draft' : '',
      item.starred ? '* starred' : '',
      item.author ? `by ${line1(item.author)}` : '',
      item.commentsCount ? `${item.commentsCount} comment${item.commentsCount === 1 ? '' : 's'}` : '',
      item.kind === 'pr' && item.headSha ? `head ${line1(item.headSha).slice(0, 7)}` : '',
      item.ghUpdatedAt ? `updated ${ago(item.ghUpdatedAt, now)}` : '',
    ]
      .filter(Boolean)
      .join('  ·  '),
    tone: 'dim',
    // The author is collapsed to one line, so it can't add a separator of its own.
    own: true,
  });
  if (item.labels.length) L.push({ text: item.labels.map((l) => `[${line1(l)}]`).join(' '), tone: 'label' });
  if (item.queuedAt) L.push({ text: `Queued for analysis  ·  ${ago(item.queuedAt, now)}`, tone: 'warn' });
  // The daemon's total counts every run. Older daemons only let us add up the saved analyses, and
  // so do items imported without their cost events: never show less than the analyses cost.
  const saved = itemSpend(d);
  if (d.spentUsd !== undefined && d.spentUsd >= saved) {
    if (d.spentUsd > 0) L.push({ text: `Spent ${usd(d.spentUsd)} on this item`, tone: 'dim' });
  } else if (saved > 0) L.push({ text: `Saved analyses cost ${usd(saved)}`, tone: 'dim' });

  if (view.running) {
    section('Running');
    const phase = view.running.phase;
    L.push({ text: `${line1(view.running.text)}${phase ? ` · ${line1(phase)}` : ''}…`, tone: 'accent' });
    if (view.running.stoppable) L.push({ text: 'X  stop it', tone: 'accent', own: true });
  } else if (view.lastRun) {
    const r = view.lastRun;
    section(r.stopped ? 'Last run stopped' : 'Last run failed');
    L.push({ text: line1(r.message), tone: r.stopped ? 'warn' : 'danger' });
    L.push({
      text: r.stopped ? `${r.key}  run it again` : `${r.key}  try again (+ to add instructions first)`,
      tone: 'accent',
      own: true,
    });
  }
  if (view.staged) {
    section('Your instructions for the next run', '+ edit  ·  - clear');
    for (const raw of clean(view.staged).split('\n')) L.push({ text: raw, tone: 'accent' });
  }

  // What to do next, and everything waiting for the user, come first: the rest is reference.
  const next = nextSteps(d);
  if (next.length) {
    section('Next');
    for (const n of next) L.push({ text: n, tone: 'accent', own: true });
  }
  const waiting = d.drafts.filter((x) => x.status === 'draft');
  if (waiting.length || d.suggestedNotes) {
    section('Waiting for you', 'only on your machine until you approve');
    for (const x of waiting) {
      blank();
      L.push({
        text: `${DRAFT_LABEL[x.type] ?? x.type} #${x.id}${x.userEdited ? '  ·  edited by you' : ''}`,
        tone: 'accent',
      });
      if (x.type === 'issue' && x.title) L.push({ text: `Title: ${line1(x.title)}`, tone: 'title' });
      // A preview: the full text is in the dialog that asks before anything is posted.
      const body = clean(x.body.trim()).split('\n');
      for (const raw of body.slice(0, DRAFT_PREVIEW_LINES)) L.push({ text: raw });
      const more = body.length - DRAFT_PREVIEW_LINES;
      if (more > 0)
        L.push({
          text: `… ${more} more line${more === 1 ? '' : 's'}, shown in full before anything is posted`,
          tone: 'dim',
        });
    }
    if (d.suggestedNotes) {
      blank();
      L.push({
        text: `${d.suggestedNotes} suggested note${d.suggestedNotes === 1 ? '' : 's'} from Claude (m)`,
        tone: 'warn',
      });
    }
  }

  // Linked issues and PRs: shown once loaded, and only when there are any.
  const links = view.links;
  if (links?.state === 'ok' && links.links.length) {
    section('Linked', String(links.links.length));
    L.push(...linkLines(links.links, `${d.repo.owner}/${d.repo.name}`));
  } else if (links?.state === 'error') {
    section('Linked');
    L.push({ text: `Couldn't load linked issues and PRs: ${line1(links.message)}`, tone: 'warn' });
  }

  // Newest work first (implementation, reproduction, plan, triage), then the item's own text.
  if (d.impl) {
    const checks = d.impl.checks ?? [];
    const failed = checks.some((c) => c.exitCode !== 0);
    // The checks openCODE ran win; Claude's own report is only a fallback for older records.
    const tests = checks.length
      ? failed
        ? 'checks failed'
        : 'checks passed'
      : d.impl.tests?.passed === true
        ? "tests passed (Claude's report)"
        : d.impl.tests?.passed === false
          ? "tests failed (Claude's report)"
          : 'no checks run';
    section('Implementation', line1(d.impl.branch));
    yours(d.impl);
    L.push({
      text: `${d.impl.commitSha ? `commit ${d.impl.commitSha.slice(0, 7)}` : 'nothing committed'}  ·  ${tests}`,
      tone:
        failed || (!checks.length && d.impl.tests?.passed === false)
          ? 'danger'
          : d.impl.commitSha
            ? 'success'
            : 'warn',
    });
    if (d.impl.summary) L.push({ text: line1(d.impl.summary) });
    // A setup step that didn't work is worth knowing: the checks ran without its dependencies.
    if (d.impl.setup && d.impl.setup.exitCode !== 0) {
      L.push({
        text: `setup failed: ${line1(d.impl.setup.command)} (the checks ran without it)`,
        tone: 'warn',
      });
    }
    if (d.impl.uncommittedWrites?.length) L.push(uncommittedLine(d.impl.uncommittedWrites));
    if (d.impl.writesUnchecked) L.push(UNCHECKED_LINE);
    for (const c of checks) {
      const verdict =
        c.exitCode === 0
          ? 'passed'
          : c.timedOut
            ? 'timed out'
            : c.exitCode === null
              ? "couldn't run"
              : 'failed';
      L.push({
        text: `${c.kind} ${verdict}: ${line1(c.command)}`,
        tone: c.exitCode === 0 ? 'success' : 'danger',
      });
      if (c.exitCode !== 0) {
        for (const raw of clean(c.outputTail).trimEnd().split('\n').slice(-8))
          L.push({ text: `  ${raw}`, tone: 'dim' });
      }
    }
    const rounds = d.impl.fixRounds?.length ?? 0;
    if (rounds) {
      L.push({
        text: `Claude had ${rounds} fix round${rounds === 1 ? '' : 's'} after failing checks`,
        tone: 'dim',
      });
    }
    if (d.impl.fixStopped) L.push({ text: line1(d.impl.fixStopped), tone: 'warn' });
    const review = d.impl.review;
    if (review) {
      const fixed = review.fixedInRound
        ? `  ·  addressed in fix round ${review.fixedInRound}`
        : review.stale
          ? '  ·  of an earlier version (w reviews this one)'
          : '';
      L.push({
        text:
          review.verdict === 'ready'
            ? `Self-review: ready${fixed}`
            : `Self-review: needs changes, ${review.mustFix} must-fix${fixed}`,
        tone: review.verdict === 'ready' || review.fixedInRound ? 'success' : 'warn',
      });
      for (const f of reviewFindings(d, review.analysisId)) {
        L.push({
          text: `  ${line1(f.severity)}  ${line1(f.path)}${f.line ? `:${f.line}` : ''}  ${line1(f.issue)}`,
          tone: f.severity === 'must-fix' ? 'danger' : f.severity === 'should-fix' ? 'warn' : 'dim',
        });
      }
    }
    const asked = d.impl.askedReview;
    if (asked) {
      L.push({
        text: `Your review (${line1(asked.instructions)}): ${asked.verdict === 'ready' ? 'ready' : `needs changes, ${asked.mustFix} must-fix`}`,
        tone: asked.verdict === 'ready' ? 'success' : 'warn',
      });
      for (const f of reviewFindings(d, asked.analysisId)) {
        L.push({
          text: `  ${line1(f.severity)}  ${line1(f.path)}${f.line ? `:${f.line}` : ''}  ${line1(f.issue)}`,
          tone: f.severity === 'must-fix' ? 'danger' : f.severity === 'should-fix' ? 'warn' : 'dim',
        });
      }
    }
    if (d.impl.reviewNote) L.push({ text: line1(d.impl.reviewNote), tone: 'warn' });
    L.push({ text: `Worktree: ${line1(d.impl.worktree)}`, tone: 'dim' });
  }

  const repro = reproductionOf(d);
  if (repro) {
    const { analysis: a, record: r } = repro;
    section(
      'Reproduction',
      [a.model, usd(a.costUsd), ago(a.createdAt, now), ...(repro.stale ? ['for an earlier plan'] : [])].join(
        '  ·  ',
      ),
    );
    yours(r);
    L.push(
      r.verdict === 'confirmed'
        ? { text: 'reproduced: the command fails with the reported error', tone: 'success' }
        : r.verdict === 'unconfirmed'
          ? { text: `not confirmed: ${unconfirmedReason(r, r.run)}`, tone: 'warn' }
          : { text: 'could not reproduce', tone: 'dim' },
    );
    if (r.observed.trim()) L.push({ text: line1(r.observed) });
    if (r.command) {
      const result = !r.run
        ? 'not run'
        : r.run.timedOut
          ? 'timed out'
          : r.run.exitCode === null
            ? "couldn't run"
            : `exit ${r.run.exitCode}`;
      L.push({ text: `${line1(r.command)}  (${result})`, tone: 'code' });
    }
    for (const f of r.testFiles) L.push({ text: `+ ${line1(f.path)}: ${line1(f.what)}`, tone: 'dim' });
    if (r.uncommittedWrites.length) L.push(uncommittedLine(r.uncommittedWrites));
    if (r.writesUnchecked) L.push(UNCHECKED_LINE);
    if (r.run?.outputTail.trim()) {
      for (const raw of clean(r.run.outputTail).trimEnd().split('\n').slice(-8))
        L.push({ text: `  ${raw}`, tone: 'dim' });
    }
  }

  const plan = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
  if (plan) {
    const shown = planForDisplay(plan.outputMd ?? '');
    section(
      'Plan',
      [
        shown.effort ? `effort ${shown.effort}` : '',
        plan.model,
        usd(plan.costUsd),
        ago(plan.createdAt, now),
        plan.userEdited ? 'edited by you' : '',
      ]
        .filter(Boolean)
        .join('  ·  '),
    );
    // GitHub's update time against when the plan was made: a plan background work kept (ADR 0018),
    // or one nobody re-ran, is older than the item, and implement would follow it as it is.
    if (item.ghUpdatedAt && Date.parse(item.ghUpdatedAt) > Date.parse(plan.createdAt)) {
      L.push({
        text: `The item changed on GitHub ${ago(item.ghUpdatedAt, now)}, after this plan: p re-plans, r refines it`,
        tone: 'warn',
      });
    }
    yours(plan.output);
    L.push(...markdownLines(shown.md));
  }

  const triage = d.analyses.find((a) => a.stage === 'triage');
  const parsed = triage ? TriageOutputSchema.partial().safeParse(triage.output) : undefined;
  if (triage && parsed?.success) {
    const t = parsed.data;
    section('Triage', [triage.model, usd(triage.costUsd)].join('  ·  '));
    yours(triage.output);
    L.push({
      text: [t.relevant === false ? 'not relevant' : 'relevant', t.category, t.difficulty]
        .filter(Boolean)
        .map((x) => line1(String(x)))
        .join('  ·  '),
      tone: t.relevant === false ? 'dim' : 'accent',
    });
    if (t.summary) L.push({ text: line1(t.summary) });
    if (t.reason) L.push({ text: line1(t.reason), tone: 'dim' });
  }

  const preview = descriptionPreview(item.body ?? '');
  if (preview.lines.length) {
    section('Description');
    L.push(...preview.lines);
    if (preview.cut) L.push({ text: '… (g opens the full description on GitHub)', tone: 'dim' });
  }
  if (view.thread) {
    const t = view.thread;
    const count = Math.max(item.commentsCount ?? 0, t.state === 'ok' ? t.comments.length : 0);
    section('Comments', count ? String(count) : '');
    L.push(...commentLines(t, item.commentsCount ?? 0, now, view.allComments ?? false));
  }

  const closed = d.drafts.filter((x) => x.status !== 'draft');
  if (closed.length) {
    section('History');
    for (const x of closed) {
      const what = DRAFT_LABEL[x.type] ?? x.type;
      if (x.status === 'posted') {
        const when = x.postedAt ? ` ${ago(x.postedAt, now)}` : '';
        L.push({
          text: `${what} posted${when}${x.githubUrl ? `  ·  ${line1(x.githubUrl)}` : ''}`,
          tone: 'success',
        });
      } else L.push({ text: `${what} draft ${line1(x.status)}`, tone: 'dim' });
    }
  }

  if (d.notes.length) {
    section('Notes');
    for (const n of d.notes) L.push({ text: `• ${line1(n.body)}` });
  }
  // What the latest plan was given from the repo's memory (suggestions are under Waiting for you).
  const planned = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
  const used = memoryUsed(planned?.output);
  if (used) {
    section('Memory');
    L.push({
      text: `Plan used ${used.profileRevision === null ? 'no profile' : `profile rev ${used.profileRevision}`} and ${used.noteIds.length ? `${used.noteIds.length} note${used.noteIds.length === 1 ? '' : 's'}` : 'no notes'}`,
      tone: 'dim',
    });
  }

  return L;
}

/**
 * What Claude cost for this item so far: the sum of its stored analyses. An implementation's
 * cost already includes its fix rounds, so those aren't added again.
 */
export const itemSpend = (d: Detail): number => d.analyses.reduce((n, a) => n + (a.costUsd || 0), 0);

/**
 * A stored plan without the two header lines openCODE writes (`# Plan: owner/name#n` and the
 * bold title line with the kind, effort and model): the detail pane already shows all of that.
 * The effort is kept for the section heading. A plan the user rewrote is shown as it is.
 */
export function planForDisplay(md: string): { md: string; effort: string | null } {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  const skipBlank = () => {
    while (i < lines.length && !lines[i]!.trim()) i++;
  };
  skipBlank();
  if (!/^# Plan: \S+#\d+\s*$/.test(lines[i] ?? '')) return { md, effort: null };
  i++;
  skipBlank();
  const meta = /^\*\*.*\*\* · (?:Issue|Pull request) · Effort \*\*(\w+)\*\*/.exec(lines[i] ?? '');
  if (!meta) return { md, effort: null };
  i++;
  skipBlank();
  return { md: lines.slice(i).join('\n'), effort: meta[1]! };
}

/**
 * Markdown as terminal lines: fenced code is indented, headings are highlighted, and emphasis
 * markers are dropped. The text is untrusted, so it goes through `clean` first.
 */
export function markdownLines(md: string): Line[] {
  const out: Line[] = [];
  let fence = false;
  for (const raw of clean(md.trim()).split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fence = !fence;
      continue;
    }
    const h = /^#{1,6}\s+(.*)$/.exec(raw);
    if (fence) out.push({ text: `  ${raw}`, tone: 'code' });
    else if (h) out.push({ text: h[1]!, tone: 'heading' });
    // Emphasis markers are noise in a terminal: **bold** and _italic_ become plain text.
    else
      out.push({
        text: raw.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/(^|\s)_([^_]+)_(?=$|[\s.,;:])/g, '$1$2'),
      });
  }
  return out;
}

const REVIEW_STATE: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  COMMENTED: 'review',
  DISMISSED: 'dismissed review',
};

/**
 * An item's conversation, newest last. Collapsed, it shows the latest few comments, each cut;
 * bots always take one line, so CI and dependency bots don't drown out the discussion.
 */
export function commentLines(t: ThreadView, total: number, now: number, all: boolean): Line[] {
  if (t.state === 'loading') return [{ text: 'Loading comments…', tone: 'dim' }];
  if (t.state === 'unsupported')
    return [{ text: 'Restart the daemon (opencode daemon restart) to see comments here.', tone: 'dim' }];
  if (t.state === 'error') return [{ text: `Couldn't load comments: ${line1(t.message)}`, tone: 'warn' }];
  const comments = t.comments;
  if (!comments.length) return [{ text: 'No comments yet.', tone: 'dim' }];
  const out: Line[] = [];
  const shown = all ? comments : comments.slice(-COLLAPSED_COMMENTS);
  const hidden = comments.length - shown.length;
  // GitHub may hold more than was fetched: count those as earlier too, and say where they are.
  const older = Math.max(0, total - comments.length);
  if (!all && hidden + older) {
    const n = hidden + older;
    const where = !older
      ? 'C shows all'
      : hidden
        ? `C shows ${hidden} more, g opens the rest on GitHub`
        : 'g opens them on GitHub';
    out.push({ text: `… ${n} earlier comment${n === 1 ? '' : 's'} (${where})`, tone: 'dim' });
  }
  // Issue comments are what GitHub counts; reviews come on top, so only say so when it's clear.
  if (all && total > comments.length)
    out.push({
      text: `Showing the latest ${comments.length} of ${total} (g opens the rest on GitHub)`,
      tone: 'dim',
    });
  for (const c of shown) {
    out.push({ text: '' });
    const head = commentHeader(c, now);
    if (c.authorIsBot) {
      out.push({ text: `${head}  ·  ${[...line1(c.body)].slice(0, 120).join('')}`, tone: 'dim' });
      continue;
    }
    out.push({ text: head, tone: c.reviewState === 'CHANGES_REQUESTED' ? 'warn' : 'accent' });
    const body = all
      ? { lines: markdownLines(c.body), cut: false }
      : descriptionPreview(c.body, COMMENT_PREVIEW);
    for (const l of body.lines) out.push({ ...l, text: `  ${l.text}` });
    if (body.cut) out.push({ text: '  … (C shows all)', tone: 'dim' });
  }
  if (all && comments.length > COLLAPSED_COMMENTS)
    out.push({ text: '' }, { text: 'C shows fewer', tone: 'dim' });
  return out;
}

function commentHeader(c: WireComment, now: number): string {
  const assoc = c.association && c.association !== 'NONE' ? ` (${line1(c.association).toLowerCase()})` : '';
  return [
    `${c.author ? line1(c.author) : 'ghost'}${assoc}`,
    c.authorIsBot ? 'bot' : '',
    ago(c.createdAt, now),
    c.reviewState ? (REVIEW_STATE[c.reviewState] ?? line1(c.reviewState).toLowerCase()) : '',
    c.path ? `${line1(c.path)}${c.line ? `:${c.line}` : ''}` : '',
  ]
    .filter(Boolean)
    .join('  ·  ');
}

interface Finding {
  severity: string;
  path: string;
  line: number | null;
  issue: string;
}

/** The findings of a stored self-review (the daemon validated it; this only guards the shape). */
function reviewFindings(d: Detail, analysisId: number): Finding[] {
  const out = d.analyses.find((a) => a.id === analysisId)?.output as { findings?: unknown } | undefined;
  if (!Array.isArray(out?.findings)) return [];
  return out.findings.filter(
    (f): f is Finding =>
      typeof f === 'object' &&
      f !== null &&
      typeof (f as Finding).severity === 'string' &&
      typeof (f as Finding).path === 'string' &&
      (typeof (f as Finding).line === 'number' || (f as Finding).line === null) &&
      typeof (f as Finding).issue === 'string',
  );
}

/** Claude's files that no commit or diff has: under a folder the setup step created (ADR 0015). */
const UNCHECKED_LINE: Line = {
  text: "couldn't check for files Claude changed through commands inside the setup's folders",
  tone: 'warn',
};

function uncommittedLine(paths: readonly string[]): Line {
  const shown = paths.slice(0, 3).map(line1).join(', ');
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : '';
  return { text: `not committed (inside a folder the setup created): ${shown}${more}`, tone: 'warn' };
}

/** The item's latest reproduction, validated (records this version can't read are not shown). */
export function reproductionOf(d: Detail) {
  const analysis = d.analyses.find((a) => a.stage === 'reproduce');
  const parsed = analysis && ReproduceRecordSchema.safeParse(analysis.output);
  if (!analysis || !parsed?.success) return null;
  const plan = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
  // The latest plan was written with this reproduction in front of it (`PlanProvenance`).
  const usedByPlan = !!plan && planReproductionId(plan.output) === analysis.id;
  return {
    analysis,
    record: parsed.data,
    /** Made before a plan that didn't use it: it checked a plan that has since been replaced. */
    stale: !!plan && plan.id > analysis.id && !usedByPlan,
    /** Made after the latest plan, which therefore doesn't know the result yet. */
    newerThanPlan: !!plan && plan.id < analysis.id && !usedByPlan,
  };
}

/** A `reproduce.run` result's verdict in words, or null if this client can't read the record. */
export function reproductionVerdictText(record: unknown): string | null {
  const parsed = ReproduceRecordSchema.safeParse(record);
  if (!parsed.success) return null;
  const v = parsed.data.verdict;
  return v === 'confirmed' ? 'Reproduced' : v === 'unconfirmed' ? 'Not confirmed' : 'Could not reproduce';
}

/** Key hints for what makes sense next, mirroring `opencode show`'s "Next" section. */
export function nextSteps(d: Detail): string[] {
  const plan = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
  const next: string[] = [];
  if (!plan) {
    const triaged = d.analyses.some((a) => a.stage === 'triage');
    return [
      'p  plan this item (P with the deep model)',
      ...(triaged ? [] : ['t  quick triage with the cheap model']),
    ];
  }
  if (postableDraft(d)) next.push('a  post the reply (asks first)', 'e  edit the reply    d  discard it');
  if (!d.impl && workable(d) && plan.outputMd?.trim()) {
    const repro = reproductionOf(d);
    if (!repro) next.push('b  reproduce the bug first (Claude writes a failing test)');
    else if (repro.stale) next.push('b  reproduce again (the plan changed)');
    // Refining keeps the user's edits (and gets the reproduction); a new plan would replace them.
    else if (repro.newerThanPlan)
      next.push(
        plan.userEdited
          ? 'r  refine your edited plan with the reproduction result'
          : 'p  plan again with the reproduction result',
      );
    next.push('i  implement the plan locally');
  }
  if (d.impl?.commitSha && (!d.impl.review || d.impl.review.stale)) {
    next.push('w  review the changes (read-only)');
  }
  if (d.impl?.commitSha && workable(d)) next.push('o  push and open the pull request');
  if (d.impl) next.push('v  view the changes');
  next.push('r  refine the plan');
  const proposals = proposedIssues(d).length;
  if (proposals) next.push(`I  file or discard ${proposals} proposed issue${proposals === 1 ? '' : 's'}`);
  if (d.suggestedNotes)
    next.push(`m  review ${d.suggestedNotes} suggested note${d.suggestedNotes === 1 ? '' : 's'}`);
  return next;
}

/** Core's STOPPED_MESSAGE (the dashboard loads only `@opencode/core/rpc`); App.test pins it end to end. */
const STOPPED = 'Stopped by you before Claude finished';

/**
 * Whether the user's stop (X) cut an implement run short after Claude committed: the run then
 * succeeds, and its record says what the stop skipped (a check, a fix round, the self-review).
 */
export function implementStopped(
  o: Pick<Implementation, 'checks' | 'setup' | 'fixStopped' | 'reviewNote'>,
): boolean {
  // fixStopped and reviewNote are core's own text, never a repo's output.
  const byYou = (t?: string | null) =>
    !!t && (t.includes(STOPPED) || /^Stopped by you before fix round \d+\.$/.test(t));
  // Exactly the refusal core records (`stoppedCheck`), never a check's own output.
  const refused = (c: { exitCode: number | null; outputTail: string }) =>
    c.exitCode === null && c.outputTail === `Could not run the check: ${STOPPED}`;
  return (
    byYou(o.fixStopped) ||
    byYou(o.reviewNote) ||
    (o.setup ? refused(o.setup) : false) ||
    (o.checks ?? []).some(refused)
  );
}
