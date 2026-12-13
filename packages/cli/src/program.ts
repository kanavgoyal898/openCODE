import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  compareVersions,
  fetchLatestVersion,
  releasePackageUrl,
  memoryUsed,
  planReproductionId,
  ReproduceRecordSchema,
  TriageOutputSchema,
  unconfirmedReason,
  type Analysis,
  type CheckCommand,
  type CheckResult,
  type Draft,
  type Item,
  type MemoryNote,
  type Note,
  type Repo,
  type RepoProfile,
} from '@opencode/core';
import {
  checksHash,
  failedCheckKinds,
  draftBodyHash,
  draftText,
  normalizeDraftText,
  PROTOCOL_VERSION,
  RpcError,
  RpcErrorCode,
  showDeceptiveChars,
  type RpcClient,
} from '@opencode/core/rpc';
import { Command, InvalidArgumentError, Option } from 'commander';
import { DaemonControl } from './daemon.js';
import {
  installService,
  isServiceInstalled,
  restartService,
  serviceFile,
  uninstallService,
  type ServiceHost,
} from './service.js';
import { describeError } from './errors.js';
import {
  age,
  ago,
  styles,
  table,
  terminalMarkdown,
  truncate,
  usd,
  revertMessage,
  spendOf,
  limitLines,
  type WireClaudeLimits,
  type Styles,
  sandboxNote,
  showDiff,
} from './format.js';
import type { Io } from './io.js';
import { issueEditText, parseIssueEdit } from './issue-draft.js';
import {
  formatRef,
  isItemRef,
  parseItemRef,
  parseRef,
  parseRepoRef,
  UsageError,
  type ItemRef,
} from './refs.js';

/** Over the wire, dates arrive as ISO strings. */
type Wire<T> = {
  [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K];
};
type WRepo = Wire<Repo>;
type WItem = Wire<Item>;
type WAnalysis = Wire<Analysis>;
type WDraft = Wire<Draft>;
type WNote = Wire<Note>;
type WMemoryNote = Wire<MemoryNote>;

export interface CliOptions {
  version: string;
  control?: DaemonControl;
  /** Injected for tests (default: this machine, real launchctl/systemctl). */
  serviceHost?: ServiceHost;
  /** Injected for tests (default: the Ink dashboard, loaded on first use). */
  dashboard?: (control: DaemonControl) => Promise<void>;
  /** Injected for tests (default: GitHub's latest release and `npm install -g`). */
  updater?: Updater;
}

/** How `opencode update` finds and installs a release. */
export interface Updater {
  /** The latest released version, e.g. `3.6.0`. */
  latest(): Promise<string>;
  /** Install a release package globally. */
  install(url: string): Promise<void>;
  /** Running from a git checkout (not an installed package): npm must not install over it. */
  fromSource: boolean;
  /** `npm` is `npm.cmd` on Windows, which can't be run without a shell: print the command there. */
  platform: NodeJS.Platform;
}

const defaultUpdater = (): Updater => ({
  latest: () => fetchLatestVersion(),
  install: async (url) => {
    await execFileAsync('npm', ['install', '-g', url], { maxBuffer: 16 * 1024 * 1024 });
  },
  fromSource: !fileURLToPath(import.meta.url)
    .split(sep)
    .includes('node_modules'),
  platform: process.platform,
});

const execFileAsync = promisify(execFile);

const ITEM_STATUSES = [
  'backlog',
  'new',
  'triaged',
  'analyzed',
  'approved',
  'implementing',
  'done',
  'ignored',
];
/** Shown under `opencode inbox --help` (and backlog/items). */
const LIST_HELP = `
Columns:
  ●  unseen (you haven't opened it)   *  starred
  STATUS   backlog → new → triaged → analyzed → approved → implementing → done (or ignored)
  LABELS   the item's GitHub labels
  UPDATED  time since the last change on GitHub

Issues and pull requests are listed separately, as on GitHub (--kind shows one of them).
Claude's triage (category, difficulty) is in \`opencode show owner/name#123\`.`;

/** Triage fields the CLI shows (validated loosely: older rows may lack some). */
interface TriageView {
  relevant?: boolean;
  category?: string;
  difficulty?: string;
  summary?: string;
  reason?: string;
}

/** The parts of `implement.get` the CLI shows. */
interface ImplementationView {
  branch: string;
  commitSha: string | null;
  summary?: string;
  tests?: { passed: boolean | null } | null;
  /** The checks openCODE ran itself (absent on records from before it did). */
  checks?: CheckResult[];
}

/** What `inbox` shows by default: things that need a look. */
const INBOX_STATUSES = new Set(['new', 'triaged', 'analyzed', 'approved', 'implementing']);

const int = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError('Expected a positive integer.');
  return n;
};
const csv = (v: string) =>
  v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * Build the `opencode` command tree. Every command is a thin RPC call to the daemon (which is
 * started on demand); output goes through `io` so tests can drive the CLI in-process.
 */
/** `opencode status`'s sandbox line: what approved runs can do on this machine (ADR 0014). */
export function sandboxLine(sb: {
  enabled: boolean;
  available: boolean | null;
  reason?: string;
  fix?: string;
}): string {
  if (!sb.enabled) return "Sandbox: off. Approved runs execute the repository's code as you.";
  if (sb.available === null)
    return 'Sandbox: on (still checking whether this machine can use it; ask again in a moment).';
  if (sb.available)
    return 'Sandbox: on. Approved runs write only in their worktree and reach only package registries.';
  return `Sandbox: on, but this machine can't use it (${sb.reason ?? 'unknown'}), so approved runs are refused. To fix: ${sb.fix ?? 'see the user guide'}.`;
}

export function buildProgram(io: Io, opts: CliOptions): { program: Command; done: () => void } {
  const color = io.isTTY && !io.env.NO_COLOR;
  const s: Styles = styles(color);
  const control = opts.control ?? new DaemonControl({ client: `cli/${opts.version}`, env: io.env });
  let client: RpcClient | null = null;
  const rpc = async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    client ??= await control.connect({
      autostart: true,
      onStart: () => io.err(s.dim('Starting the openCODE daemon…')),
    });
    return client.call<T>(method, params);
  };
  const out = (text = '') => io.out(text);
  const json = (v: unknown) => out(JSON.stringify(v, null, 2));

  // ------------------------------------------------------------ ref resolution

  const repoByRef = async (ref: string): Promise<WRepo> => {
    const r = parseRepoRef(ref);
    const repo = await rpc<WRepo | null>('repos.find', r);
    if (!repo)
      throw new UsageError(`${formatRef(r)} is not watched. Add it with \`opencode add ${formatRef(r)}\`.`);
    return repo;
  };
  const itemByRef = async (ref: string): Promise<{ repo: WRepo; item: WItem; ref: ItemRef }> => {
    const r = parseItemRef(ref);
    const repo = await repoByRef(`${r.owner}/${r.name}`);
    const item = await rpc<WItem | null>('items.find', { repoId: repo.id, number: r.number });
    if (!item) {
      throw new UsageError(
        `${formatRef(r)} isn't known yet. Fetch it with \`opencode track ${formatRef(r)}\`.`,
      );
    }
    return { repo, item, ref: r };
  };
  /**
   * A draft by id (`7`, `#7`) or by item (`owner/name#12`, `owner/name/12`, a URL). An item means
   * its one open reply (comment or review), or with `pr` its open PR description. Refuses to guess:
   * no match or several matches is an error that lists the draft ids.
   */
  const draftByArg = async (arg: string, o: { pr?: boolean } = {}): Promise<WDraft> => {
    const id = /^#?\d+$/.test(arg.trim()) ? Number(arg.trim().replace(/^#/, '')) : undefined;
    if (id !== undefined) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new UsageError(`Not a draft id: ${arg}`);
      const d = await rpc<WDraft>('drafts.get', { id });
      if (o.pr && d.type !== 'pr')
        throw new UsageError(`Draft #${d.id} is a ${d.type}, not a PR description.`);
      return d;
    }
    try {
      parseItemRef(arg);
    } catch {
      throw new UsageError(`Expected a draft id (e.g. 7) or an item (e.g. owner/name#12), not "${arg}".`);
    }
    const found = await itemByRef(arg);
    const ref = formatRef(found.ref);
    const open = await rpc<WDraft[]>('drafts.list', { itemId: found.item.id, status: 'draft' });
    // Proposed issues (`issue` drafts) are about other code, never this item's reply.
    const replies = open.filter((d) => d.type === 'comment' || d.type === 'review');
    const prs = open.filter((d) => d.type === 'pr');
    // A bare item always means its reply, never the PR description (that takes --pr), so a
    // command can't quietly act on the other kind of draft.
    const candidates = o.pr ? prs : replies;
    if (candidates.length === 1) return candidates[0]!;
    const what = o.pr ? 'PR description draft' : 'reply draft';
    if (!candidates.length) {
      const hint = o.pr
        ? found.item.kind === 'pr'
          ? 'Pull requests have no PR description draft of their own.'
          : `Run \`opencode implement ${ref}\` first.`
        : prs.length
          ? `It has a PR description draft: add --pr to use it.`
          : `Run \`opencode plan ${ref}\` to write one, or \`opencode drafts ${ref} --status posted\` for earlier ones.`;
      throw new UsageError(`${ref} has no ${what}. ${hint}`);
    }
    throw new UsageError(
      `${ref} has ${candidates.length} ${what}s (${candidates.map((d) => `#${d.id} ${d.type}`).join(', ')}). Pass the draft id instead.`,
    );
  };
  const scopeByRef = async (ref: string) => {
    const r = parseRef(ref);
    if (isItemRef(r)) {
      const { repo, item } = await itemByRef(ref);
      return { repo, item };
    }
    return { repo: await repoByRef(ref), item: undefined };
  };

  // ------------------------------------------------------------ rendering helpers

  /**
   * Text from GitHub or Claude, made safe for a terminal: control characters (escape sequences,
   * carriage returns) and bidi overrides become visible `\u{…}` escapes, so they can't restyle,
   * hide or overwrite other output.
   */
  const clean = (text: string) => showDeceptiveChars(text.replace(/\r\n?/g, '\n'));
  // Escapes first: JS `\s` also matches U+FEFF, which must be shown, not collapsed into a space.
  const line1 = (text: string) => clean(text).replace(/\s+/g, ' ').trim();

  /** `opencode memory`: the profile, then suggestions to review, then the notes in use. */
  const memoryReport = (
    repo: WRepo,
    profile: Wire<RepoProfile> | null,
    notes: readonly WMemoryNote[],
    o: { all: boolean },
  ): string[] => {
    const where = (n: WMemoryNote) => (n.itemNumber === null ? '' : `#${n.itemNumber}`);
    const lines = [s.bold(`Memory for ${repo.owner}/${repo.name}`), ''];
    lines.push(
      profile
        ? `Profile   rev ${profile.revision} at ${profile.commitSha.slice(0, 12)}${profile.userEdited ? ' · edited by you' : ''} · ${Math.ceil(profile.profileMd.length / 1000)}k chars  ${s.dim(`opencode profile show|edit ${repo.owner}/${repo.name}`)}`
        : `Profile   ${s.dim('none yet (built on the first plan, or `opencode profile rebuild`)')}`,
    );
    const suggested = notes.filter((n) => n.status === 'suggested');
    const active = notes.filter((n) => n.status === 'active');
    const dismissed = notes.filter((n) => n.status === 'dismissed');
    lines.push(
      '',
      s.bold(`Suggested by Claude (${suggested.length})`) + s.dim('  not used until you accept them'),
    );
    if (!suggested.length) lines.push(s.dim('  none'));
    for (const n of suggested) {
      const from = n.fromStage
        ? `from the ${n.fromStage} of ${n.itemNumber === null ? 'an item' : `#${n.itemNumber}`}`
        : '';
      lines.push(
        `  #${n.id}  ${n.itemId ? `item ${where(n)}` : 'repo'}  ${line1(n.body)}`,
        s.dim(`        ${from}`),
      );
    }
    if (suggested.length)
      lines.push(s.dim('  opencode note accept <id> [--edit] · opencode note dismiss <id>'));
    lines.push(
      '',
      s.bold(`Notes in use (${active.length})`) + s.dim('  added to every prompt for their repo or item'),
    );
    if (!active.length) lines.push(s.dim('  none · opencode note add <repo|item> <text>'));
    for (const n of active)
      lines.push(
        `  #${n.id}  ${n.itemId ? `item ${where(n)}` : 'repo'}  ${line1(n.body)}${n.source === 'claude' ? s.dim('  (suggested by Claude)') : ''}`,
      );
    if (dismissed.length) {
      lines.push('', s.dim(`Dismissed: ${dismissed.length}${o.all ? '' : ' (--all lists them)'}`));
      if (o.all) for (const n of dismissed) lines.push(s.dim(`  #${n.id}  ${line1(n.body)}`));
    }
    return lines;
  };
  /** `lint passed · test failed`, coloured; from the checks openCODE ran itself. */
  const checksSummary = (checks: readonly CheckResult[]) =>
    checks
      .map((c) =>
        c.exitCode === 0
          ? s.green(`${c.kind} passed`)
          : s.red(`${c.kind} ${c.timedOut ? 'timed out' : c.exitCode === null ? "couldn't run" : 'failed'}`),
      )
      .join(' · ');
  /** One line per check, plus the end of the output of each failed one. */
  const showChecks = (checks: readonly CheckResult[]) => {
    for (const c of checks) {
      const secs = Math.max(1, Math.round(c.durationMs / 1000));
      out(`  ${checksSummary([c])}  ${s.dim(`${line1(c.command)} · ${secs}s`)}`);
      if (c.exitCode !== 0 && c.outputTail.trim()) {
        const lastLines = clean(c.outputTail).trimEnd().split('\n').slice(-20);
        for (const l of lastLines) out(s.dim(`    ${l}`));
      }
    }
  };
  /** Stored triage output, validated (older or malformed rows are skipped, not trusted). */
  const triageOf = (output: unknown): TriageView | undefined => {
    const parsed = TriageOutputSchema.partial().safeParse(output);
    return parsed.success ? parsed.data : undefined;
  };
  /** A stored reproduction, validated (older or foreign records are simply not shown). */
  const reproOf = (output: unknown) => {
    const parsed = ReproduceRecordSchema.safeParse(output);
    return parsed.success ? parsed.data : undefined;
  };
  const verdictText = (r: NonNullable<ReturnType<typeof reproOf>>) =>
    r.verdict === 'confirmed'
      ? s.green('reproduced')
      : r.verdict === 'unconfirmed'
        ? s.yellow(`not confirmed: ${unconfirmedReason(r, r.run)}`)
        : s.dim('could not reproduce');
  /** The reproduction's verdict, command, real result and the end of its output. */
  const reproLines = (r: NonNullable<ReturnType<typeof reproOf>>): string[] => {
    const out = [`  ${line1(r.observed)}`];
    if (r.command) {
      const result = !r.run
        ? 'not run'
        : r.run.timedOut
          ? 'timed out'
          : r.run.exitCode === null
            ? "couldn't run"
            : `exit ${r.run.exitCode}`;
      out.push(`  ${s.cyan(line1(r.command))} ${s.dim(`(${result})`)}`);
    }
    for (const f of r.testFiles) out.push(s.dim(`  + ${line1(f.path)}: ${line1(f.what)}`));
    if (r.run?.outputTail.trim()) {
      for (const l of clean(r.run.outputTail).trimEnd().split('\n').slice(-8)) out.push(s.dim(`    ${l}`));
    }
    return out;
  };
  /** Same colours as the dashboard: yellow new, blue analysed, purple in progress, green done. */
  const statusColor = (st: string) =>
    st === 'new' || st === 'triaged'
      ? s.yellow(st)
      : st === 'analyzed'
        ? s.blue(st)
        : st === 'approved' || st === 'implementing'
          ? s.magenta(st)
          : st === 'done'
            ? s.green(st)
            : s.dim(st);
  const difficultyColor = (d: string) =>
    d === 'easy' ? s.green(d) : d === 'medium' ? s.yellow(d) : d === 'hard' ? s.red(d) : d;
  const triageText = (t: TriageView | undefined) => {
    if (!t) return '';
    if (t.relevant === false) return s.dim('not relevant');
    return [t.category && line1(t.category), t.difficulty && difficultyColor(line1(t.difficulty))]
      .filter(Boolean)
      .join(' · ');
  };
  const marks = (i: WItem) =>
    (i.seen || !INBOX_STATUSES.has(i.status) ? ' ' : s.yellow('●')) + (i.starred ? s.yellow('*') : ' ');
  const labelsText = (labels: string[]) => truncate(labels.map(line1).join(', '), 30);
  const itemTable = (items: WItem[], repos: Map<number, WRepo>) =>
    table(
      items.map((i) => {
        const repo = repos.get(i.repoId);
        return [
          marks(i),
          s.cyan(`${repo ? `${repo.owner}/${repo.name}` : '?'}#${i.number}`),
          statusColor(i.status),
          labelsText(i.labels),
          s.dim(age(i.ghUpdatedAt)),
          line1(i.title),
        ];
      }),
      ['', 'ITEM', 'STATUS', 'LABELS', 'UPDATED', 'TITLE'].map((h) => s.dim(h)),
      { maxWidth: io.columns },
    );
  /** The `opencode show` card: header, triage, plan, implementation, drafts, notes, next steps. */
  const showCard = (
    d: {
      item: WItem;
      repo: WRepo;
      analyses: WAnalysis[];
      drafts: WDraft[];
      notes: WNote[];
      suggestedNotes?: number;
    },
    impl: ImplementationView | null,
    ref: string,
  ): string => {
    const lines: string[] = [];
    const section = (title: string, meta = '') => {
      lines.push('');
      lines.push(`${s.bold(title)}${meta ? `  ${s.dim(meta)}` : ''}`);
    };
    const indent = (text: string) => text.split('\n').map((l) => (l ? `  ${l}` : l));
    const { item } = d;
    lines.push(`${s.cyan(`${d.repo.owner}/${d.repo.name}#${item.number}`)}: ${s.bold(line1(item.title))}`);
    lines.push(
      [
        item.kind === 'pr' ? 'Pull request' : 'Issue',
        item.state,
        statusColor(item.status) + (item.starred ? ` ${s.yellow('*')}` : ''),
        item.author ? `by ${line1(item.author)}` : '',
        item.ghUpdatedAt ? `updated ${ago(item.ghUpdatedAt)}` : '',
      ]
        .filter(Boolean)
        .join(s.dim(' · ')),
    );
    // GitHub labels as tags, like the label pills on GitHub.
    if (item.labels.length) lines.push(item.labels.map((l) => s.magenta(`[${line1(l)}]`)).join(' '));
    if (item.htmlUrl) lines.push(s.dim(line1(item.htmlUrl)));

    const triage = d.analyses.find((a) => a.stage === 'triage');
    const t = triage && triageOf(triage.output);
    if (triage && t) {
      section(
        'Triage',
        [t.relevant === false ? 'not relevant' : 'relevant', triage.model, usd(triage.costUsd)].join(' · '),
      );
      const badges = triageText(t);
      if (badges) lines.push(`  ${badges}`);
      if (t.summary) lines.push(`  ${line1(t.summary)}`);
      if (t.reason) lines.push(s.dim(`  ${line1(t.reason)}`));
    }

    const plan = d.analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
    if (plan) {
      const rawEffort = (plan.output as { effort?: unknown } | null)?.effort;
      const effort = typeof rawEffort === 'string' ? line1(rawEffort) : undefined;
      section(
        'Plan',
        [
          effort && `effort ${effort}`,
          plan.model,
          usd(plan.costUsd),
          ago(plan.createdAt),
          plan.userEdited && 'edited by you',
        ]
          .filter(Boolean)
          .join(' · '),
      );
      lines.push(...indent(terminalMarkdown(clean((plan.outputMd ?? '').trim()), s, color)));
    } else {
      section('Plan');
      lines.push(s.dim(`  No plan yet. Run \`opencode plan ${ref}\`.`));
    }

    const reproduction = d.analyses.find((a) => a.stage === 'reproduce');
    const repro = reproduction && reproOf(reproduction.output);
    if (reproduction && repro) {
      section(
        'Reproduction',
        [reproduction.model, usd(reproduction.costUsd), ago(reproduction.createdAt)].join(' · '),
      );
      lines.push(`  ${verdictText(repro)}`, ...reproLines(repro));
    }

    if (impl) {
      const tests = impl.checks?.length
        ? checksSummary(impl.checks)
        : impl.tests?.passed === true
          ? s.green("tests passed (Claude's report)")
          : impl.tests?.passed === false
            ? s.red("tests failed (Claude's report)")
            : s.dim('no checks run');
      section('Implementation', line1(impl.branch));
      lines.push(
        `  ${impl.commitSha ? `commit ${impl.commitSha.slice(0, 7)}` : s.yellow('nothing committed')} · ${tests}`,
      );
      if (impl.summary) lines.push(`  ${line1(impl.summary)}`);
    }

    const open = d.drafts.filter((x) => x.status === 'draft');
    const closed = d.drafts.length - open.length;
    if (open.length || closed) {
      section('Drafts', closed ? `${closed} posted or discarded` : '');
      for (const x of open) {
        lines.push(
          `  ${s.cyan(`#${x.id}`)} ${x.type}${x.userEdited ? s.dim(' (edited)') : ''}: ${truncate(line1(x.type === 'issue' && x.title ? x.title : x.body), 80)}`,
        );
      }
    }
    if (d.notes.length) {
      section('Notes');
      for (const n of d.notes) lines.push(`  ${s.cyan(`#${n.id}`)} ${line1(n.body)}`);
    }
    // What the latest plan was given from the repo's memory, and suggestions waiting for review.
    const used = memoryUsed(plan?.output);
    const repoRef = `${d.repo.owner}/${d.repo.name}`;
    if (used || d.suggestedNotes) {
      section('Memory');
      if (used)
        lines.push(
          `  Plan used: ${used.profileRevision === null ? 'no profile' : `profile rev ${used.profileRevision}`}, ${used.noteIds.length ? `notes ${used.noteIds.map((i) => `#${i}`).join(' ')}` : 'no notes'}`,
        );
      if (d.suggestedNotes)
        lines.push(
          `  ${s.yellow(`${d.suggestedNotes} suggested note${d.suggestedNotes === 1 ? '' : 's'}`)} to review: opencode memory ${repoRef}`,
        );
    }

    const next: string[] = [];
    if (!plan) next.push(`opencode plan ${ref}`);
    else {
      // Replies only: a proposed issue (`issue` draft) is never the item's reply.
      const replies = open.filter((x) => x.type === 'comment' || x.type === 'review');
      // The item ref is easier to type; fall back to the id when the item has several replies.
      if (replies[0]) next.push(`opencode draft post ${replies.length === 1 ? ref : replies[0].id}`);
      // Same preconditions as the implement pipeline, so Next never suggests a command that fails.
      const workable =
        item.kind === 'issue' && item.state === 'open' && item.status !== 'done' && item.status !== 'ignored';
      if (!repro && !impl && workable && plan.outputMd?.trim()) next.push(`opencode reproduce ${ref}`);
      // A reproduction made after the plan: planning again lets the plan use the real result. An
      // edited plan is refined instead, so the user's edits are kept.
      const planRepro = planReproductionId(plan?.output);
      if (
        repro &&
        reproduction &&
        plan &&
        !impl &&
        workable &&
        reproduction.id > plan.id &&
        planRepro !== reproduction.id
      )
        next.push(
          plan.userEdited ? `opencode refine ${ref} "use the reproduction result"` : `opencode plan ${ref}`,
        );
      if (!impl && workable && plan.outputMd?.trim()) next.push(`opencode implement ${ref}`);
      if (impl?.commitSha && workable) next.push(`opencode pr ${ref}`);
      if (impl) next.push(`opencode changes ${ref}`);
    }
    if (next.length) {
      section('Next');
      for (const n of next) lines.push(`  ${n}`);
    }
    return lines.join('\n');
  };
  const confirm = async (question: string, yes: boolean | undefined, what = 'delete') => {
    if (yes) return;
    if (!io.isTTY) throw new UsageError(`Refusing to ${what} without confirmation; pass --yes.`);
    if (!(await io.confirm(question))) throw new UsageError('Cancelled.');
  };
  const showPlanResult = async (
    res: {
      analysis: WAnalysis;
      cached: boolean;
      costUsd: number;
      drafts?: WDraft[];
      suggestions?: unknown[];
    },
    item: { id: number; ref: string },
  ) => {
    // Escapes shown visibly: Claude writes the plan after reading untrusted issue text.
    out(clean(res.analysis.outputMd ?? JSON.stringify(res.analysis.output, null, 2)));
    out();
    out(
      s.dim(
        res.cached
          ? 'From cache: $0 (nothing changed since the last run)'
          : `Claude cost: ${usd(res.costUsd)}`,
      ),
    );
    suggestedHint(res, item.ref);
    if (!res.drafts?.length) return;
    // Same rule as `draftByArg`: the item ref works when it has exactly one open reply.
    const replies = (await rpc<WDraft[]>('drafts.list', { itemId: item.id, status: 'draft' })).filter(
      (d) => d.type === 'comment' || d.type === 'review',
    );
    for (const d of res.drafts) {
      const target =
        (d.type === 'comment' || d.type === 'review') && replies.length === 1 ? item.ref : `${d.id}`;
      out(s.dim(`Draft #${d.id} (${d.type}) created; edit with \`opencode draft edit ${target}\``));
    }
  };
  const running = (what: string) => io.err(s.dim(`${what}… (this can take a few minutes)`));
  /** `owner/name` of any ref form (`o/n#1`, `o/n/1`, a GitHub URL). */
  const repoOf = (ref: string) => {
    const r = parseRef(ref);
    return `${r.owner}/${r.name}`;
  };
  /** After a run: Claude's new suggested notes, which wait for the user (ADR 0009). */
  const suggestedHint = (res: { suggestions?: unknown[] }, ref: string) => {
    const n = res.suggestions?.length ?? 0;
    if (n)
      out(
        s.yellow(
          `Claude suggested ${n} note${n === 1 ? '' : 's'} to remember; review with \`opencode memory ${repoOf(ref)}\`.`,
        ),
      );
  };

  // ------------------------------------------------------------ program

  const program = new Command('opencode')
    .description('Watch GitHub repos and get Claude-drafted plans for new issues and PRs (draft-only).')
    .version(opts.version)
    .option('--debug', 'show full error details')
    .configureOutput({ writeOut: (t) => io.out(t.trimEnd()), writeErr: (t) => io.err(t.trimEnd()) })
    .exitOverride()
    .showHelpAfterError();

  program
    .command('dashboard')
    .alias('ui')
    .description(
      'full-screen dashboard: browse items, read plans, review and post drafts (also: `opencode` alone)',
    )
    .action(async () => {
      if (!io.isTTY) throw new UsageError('The dashboard needs an interactive terminal.');
      if (opts.dashboard) return opts.dashboard(control);
      // Loaded on demand so the one-shot commands don't pay for React and Ink.
      const { runDashboard } = await import('./dashboard/index.js');
      await runDashboard({ control, version: opts.version, env: io.env });
    });

  // status / daemon
  program
    .command('status')
    .description('daemon, queue and budget status')
    .option('--json')
    .action(async (o: { json?: boolean }) => {
      const st = await rpc<{
        version: string;
        pid: number;
        startedAt: string;
        queue: { running: number; pending: number; active: string[] };
        budget: { spentUsd: number; limitUsd: number | null };
        claudeLimits?: WireClaudeLimits | null;
        repos: number;
        /** Absent from daemons before the sandbox. */
        sandbox?: { enabled: boolean; available: boolean | null; reason?: string; fix?: string };
      }>('status');
      if (o.json) return json(st);
      out(`${s.bold('openCODE daemon')} ${st.version} · pid ${st.pid} · up since ${ago(st.startedAt)}`);
      out(`Repos watched: ${st.repos}`);
      out(
        `Queue: ${st.queue.running} running, ${st.queue.pending} pending${st.queue.active.length ? ` (${st.queue.active.join(', ')})` : ''}`,
      );
      out(`Claude spend today: ${spendOf(st.budget.spentUsd, st.budget.limitUsd)}`);
      limitLines(st.claudeLimits).forEach((l) => out(l));
      if (st.sandbox) out(sandboxLine(st.sandbox));
    });

  const daemon = program.command('daemon').description('manage the background daemon');
  const serviceHost = (): ServiceHost =>
    opts.serviceHost ?? {
      platform: process.platform,
      homedir: homedir(),
      uid: process.getuid?.() ?? 0,
      exec: async (cmd, args) => (await execFileAsync(cmd, args)).stdout,
    };
  /** With the service installed, start through it so the daemon stays supervised. */
  const startSupervised = async (): Promise<number> => {
    await restartService(serviceHost());
    for (let i = 0; i < 60; i++) {
      const p = await control.probe();
      if (p) return p.pid;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new UsageError(`The daemon service did not come up; see ${control.outFile}`);
  };
  program
    .command('update')
    .description('install the latest openCODE release and restart the daemon')
    .option('--check', 'only say whether a newer version is out')
    .option('-y, --yes', 'install without asking')
    .action(async (o: { check?: boolean; yes?: boolean }) => {
      const u = opts.updater ?? defaultUpdater();
      const latest = await u.latest();
      if (compareVersions(latest, opts.version) <= 0)
        return out(`openCODE ${opts.version} is the latest version.`);
      out(`openCODE ${latest} is out (you have ${opts.version}).`);
      if (o.check) return;
      if (u.fromSource)
        throw new UsageError(
          'This openCODE runs from a git checkout; update it with `git pull && npm ci && npm run build`.',
        );
      const url = releasePackageUrl(latest);
      if (u.platform === 'win32')
        throw new UsageError(`Install it with: npm install -g ${url}\nthen run: opencode daemon restart`);
      out(`This runs: npm install -g ${url}`);
      await confirm(`Install openCODE ${latest}?`, o.yes, 'install an update');
      // Stop the daemon first: npm must not replace files under a running process. If it is still
      // finishing a job, stop() says so and nothing is installed.
      const wasRunning = !!(await control.probe());
      if (wasRunning) {
        out('Stopping the daemon…');
        await control.stop();
      }
      out('Installing…');
      try {
        await u.install(url);
      } catch (err) {
        // The daemon starts again on demand, on the version still installed.
        throw new UsageError(`npm could not install openCODE ${latest}: ${describeError(err)}`);
      }
      out(`Installed openCODE ${latest}.`);
      if (!wasRunning) return;
      if (isServiceInstalled(serviceHost()))
        return out(`Restarted the daemon service (pid ${await startSupervised()}).`);
      out(`Restarted the daemon (pid ${(await control.start()).pid}).`);
    });
  daemon
    .command('start')
    .description('start the daemon in the background')
    .action(async () => {
      const running = await control.probe();
      if (running) return out(`Already running (pid ${running.pid}).`);
      if (isServiceInstalled(serviceHost()))
        return out(`Started the service (pid ${await startSupervised()}).`);
      out(`Started (pid ${(await control.start()).pid}).`);
    });
  daemon
    .command('stop')
    .description('stop the daemon (running analyses finish first)')
    .action(async () => {
      out((await control.stop()) ? 'Stopped.' : 'Not running.');
    });
  daemon
    .command('restart')
    .description('restart the daemon (e.g. after upgrading openCODE)')
    .action(async () => {
      await control.stop();
      if (isServiceInstalled(serviceHost()))
        return out(`Restarted the service (pid ${await startSupervised()}).`);
      out(`Started (pid ${(await control.start()).pid}).`);
    });
  daemon
    .command('status')
    .description('is the daemon running?')
    .action(async () => {
      const p = await control.probe();
      const svc = isServiceInstalled(serviceHost()) ? ' Installed as a login service.' : '';
      out(
        (p
          ? `Running (pid ${p.pid}, version ${p.version}, protocol v${PROTOCOL_VERSION}).`
          : 'Not running.') + svc,
      );
    });
  daemon
    .command('install')
    .description('run the daemon at login (launchd on macOS, systemd --user on Linux)')
    .action(async () => {
      const host = serviceHost();
      serviceFile(host); // unsupported platform: fail before touching the running daemon
      if (await control.stop()) out('Stopped the running daemon; the service takes over.');
      const file = await installService(
        {
          nodePath: process.execPath,
          daemonBin: control.daemonBin,
          path: io.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          opencodeHome: io.env.OPENCODE_HOME?.trim() || undefined,
          logFile: control.outFile,
        },
        host,
      );
      out(`Installed ${file}. The daemon now starts at login and restarts if it crashes.`);
      out(s.dim('It uses the PATH of this shell to find git, gh and claude; re-run install if those move.'));
    });
  daemon
    .command('uninstall')
    .description('stop running the daemon at login (and stop it)')
    .action(async () => {
      const removed = await uninstallService(serviceHost());
      await control.stop(); // also a daemon started outside the service
      out(removed ? 'Uninstalled; the daemon is stopped.' : 'Not installed.');
    });
  daemon
    .command('logs')
    .description('show the end of the daemon log')
    .option('-n, --lines <n>', 'number of lines', int, 40)
    .action((o: { lines: number }) => {
      // Log lines carry error messages, which can quote GitHub or Claude text.
      out(clean(control.tail(control.logFile, o.lines)) || s.dim(`(no log yet at ${control.logFile})`));
    });

  // repos
  program
    .command('add <repo>')
    .description('watch a repository (owner/name or URL); existing open items become backlog')
    .option('--labels <labels>', 'only items with one of these labels (comma-separated)', csv)
    .addOption(
      new Option(
        '--auto <mode>',
        'what runs on new or updated items without you asking (default: the config, `off` unless changed)',
      ).choices(['off', 'triage', 'plan']),
    )
    .option('--lazy', 'deprecated: with --auto plan, stop after triage')
    .action(
      async (ref: string, o: { labels?: string[]; auto?: 'off' | 'triage' | 'plan'; lazy?: boolean }) => {
        const r = parseRepoRef(ref);
        const settings = { ...(o.auto ? { auto: o.auto } : {}), ...(o.lazy ? { lazy: true } : {}) };
        const repo = await rpc<WRepo>('repos.add', {
          ...r,
          ...(o.labels ? { filters: { labels: o.labels } } : {}),
          ...(Object.keys(settings).length ? { settings } : {}),
        });
        out(
          `Watching ${s.bold(`${repo.owner}/${repo.name}`)}. The first poll is running; open items land in the backlog (not analysed automatically).`,
        );
      },
    );
  program
    .command('remove <repo>')
    .alias('rm')
    .description('stop watching a repository and delete its data')
    .option('--purge', 'also delete the local git mirror')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(async (ref: string, o: { purge?: boolean; yes?: boolean }) => {
      const repo = await repoByRef(ref);
      await confirm(`Remove ${repo.owner}/${repo.name} and all its items, plans, drafts and notes?`, o.yes);
      await rpc('repos.remove', { id: repo.id, purge: o.purge ?? false });
      out(`Removed ${repo.owner}/${repo.name}.`);
    });
  program
    .command('repos')
    .description('list watched repositories')
    .option('--json')
    .action(async (o: { json?: boolean }) => {
      const repos = await rpc<WRepo[]>('repos.list');
      if (o.json) return json(repos);
      if (!repos.length) return out('No repositories yet. Add one with `opencode add owner/name`.');
      const counts = await Promise.all(
        repos.map((r) =>
          // Counts are extra: a repo removed meanwhile or a slow call leaves its row without them.
          rpc<{
            byStatus: Record<string, number>;
            unseen: number;
            byKind?: Record<'issue' | 'pr', { open?: number }>;
          }>('items.counts', { repoId: r.id }).catch(() => null),
        ),
      );
      out(
        table(
          repos.map((r, i) => {
            const c = counts[i];
            // Open on GitHub, per kind: the numbers on GitHub's Issues / Pull requests tabs.
            const open = (kind: 'issue' | 'pr') => {
              const n = c?.byKind?.[kind]?.open;
              if (n === undefined) return '';
              return `${n} ${kind === 'pr' ? (n === 1 ? 'PR' : 'PRs') : n === 1 ? 'issue' : 'issues'}`;
            };
            return [
              s.bold(`${r.owner}/${r.name}`),
              r.settings.paused ? s.yellow('paused') : s.green('watching'),
              open('issue'),
              open('pr'),
              c ? (c.unseen ? s.yellow(`${c.unseen} new`) : s.dim('0 new')) : '',
              c ? s.dim(`${c.byStatus.backlog ?? 0} backlog`) : '',
              s.dim(`polled ${ago(r.lastPolledAt)}`),
              [
                r.settings.auto ? `auto: ${r.settings.auto}` : '',
                r.settings.lazy ? 'lazy' : '',
                r.filters.labels?.length ? `labels: ${r.filters.labels.join(',')}` : '',
              ]
                .filter(Boolean)
                .join(' · '),
            ];
          }),
          ['REPO', 'STATE', 'ISSUES', 'PRS', 'NEW', 'BACKLOG', 'POLLED', 'OPTIONS'].map((h) => s.dim(h)),
        ),
      );
    });
  program
    .command('repo')
    .description('change per-repo settings')
    .command('set <repo>')
    .description('update settings for one repository')
    .option('--poll <seconds>', 'poll interval (≥ 60)', int)
    .addOption(
      new Option(
        '--auto <mode>',
        'what runs on new or updated items without you asking: off, triage, plan, or default (the config)',
      ).choices(['off', 'triage', 'plan', 'default']),
    )
    .option('--lazy', 'deprecated: with --auto plan, stop after triage')
    .option('--no-lazy', 'deprecated: undo --lazy')
    .option('--pause', 'stop polling')
    .option('--resume', 'resume polling')
    .option('--labels <labels>', 'label filter (comma-separated)', csv)
    .option('--clear-labels', 'remove the label filter')
    .addOption(new Option('--model-triage <model>'))
    .addOption(new Option('--model-plan <model>'))
    .addOption(new Option('--model-deep <model>'))
    .option(
      '--test-cmd <command>',
      'test command openCODE runs after implementing ("" = none, "auto" = the profile\'s)',
    )
    .option(
      '--lint-cmd <command>',
      'lint command openCODE runs after implementing ("" = none, "auto" = the profile\'s)',
    )
    .option(
      '--setup-cmd <command>',
      'setup command (installs dependencies) openCODE runs in the sandbox before a reproduction or implementation ("" = none, "auto" = the profile\'s install command)',
    )
    .action(async (ref: string, o: Record<string, unknown>) => {
      const repo = await repoByRef(ref);
      const settings: Record<string, unknown> = {};
      if (o.poll !== undefined) settings.pollIntervalSec = o.poll;
      if (o.auto !== undefined) settings.auto = o.auto === 'default' ? null : o.auto;
      if (o.lazy !== undefined) settings.lazy = o.lazy;
      if (o.pause) settings.paused = true;
      if (o.resume) settings.paused = null;
      const models: Record<string, unknown> = {};
      if (o.modelTriage) models.triage = o.modelTriage;
      if (o.modelPlan) models.plan = o.modelPlan;
      if (o.modelDeep) models.deep = o.modelDeep;
      if (Object.keys(models).length) settings.models = models;
      const checks: Record<string, string | null> = {};
      for (const [kind, v] of [
        ['test', o.testCmd],
        ['lint', o.lintCmd],
        ['setup', o.setupCmd],
      ] as const) {
        if (typeof v === 'string') checks[kind] = v.trim() === 'auto' ? null : v.trim();
      }
      if (Object.keys(checks).length) settings.checks = checks;
      const filters: Record<string, unknown> = {};
      if (o.labels) filters.labels = o.labels;
      if (o.clearLabels) filters.labels = null;
      if (!Object.keys(settings).length && !Object.keys(filters).length)
        throw new UsageError('Nothing to change.');
      await rpc('repos.update', { id: repo.id, patch: { settings, filters } });
      out(`Updated ${repo.owner}/${repo.name}.`);
    });
  program
    .command('poll [repo]')
    .description('poll now (one repo, or all)')
    .action(async (ref?: string) => {
      const repos = ref ? [await repoByRef(ref)] : await rpc<WRepo[]>('repos.list');
      for (const r of repos) {
        const res = await rpc<{ status: string; imported: number; queued: number }>('repos.poll', {
          id: r.id,
        });
        out(
          `${r.owner}/${r.name}: ${res.status === 'not-modified' ? 'no changes' : `${res.imported} new/updated, ${res.queued} queued for analysis`}`,
        );
      }
    });

  // items
  const listCmd = (name: string, description: string, defaultStatuses: Set<string> | null) =>
    program
      .command(`${name} [repo]`)
      .description(description)
      .addOption(new Option('--status <status>', 'only this status').choices(ITEM_STATUSES))
      .addOption(new Option('--kind <kind>').choices(['issue', 'pr']))
      .option('--starred', 'only starred items')
      .option('--unseen', 'only items you have not opened')
      .option('--limit <n>', 'maximum rows per section (issues, pull requests; total with --json)', int, 50)
      .option('--json')
      .action(
        async (
          ref: string | undefined,
          o: {
            status?: string;
            kind?: string;
            starred?: boolean;
            unseen?: boolean;
            limit: number;
            json?: boolean;
          },
        ) => {
          const repos = new Map((await rpc<WRepo[]>('repos.list')).map((r) => [r.id, r]));
          const repoId = ref ? (await repoByRef(ref)).id : undefined;
          // Filter by status on the server so newer items of other statuses can't crowd these out.
          const status = o.status ?? (defaultStatuses ? [...defaultStatuses] : undefined);
          const list = (kind?: string) =>
            rpc<WItem[]>('items.list', {
              ...(repoId ? { repoId } : {}),
              ...(status ? { status } : {}),
              ...(kind ? { kind } : {}),
              ...(o.starred ? { starred: true } : {}),
              ...(o.unseen ? { unseen: true } : {}),
              limit: o.limit,
            });
          if (o.json) return json(await list(o.kind));
          // Issues and pull requests are listed apart, like GitHub's two tabs. Each is fetched on
          // its own, so one kind can't crowd the other out of the limit.
          const kinds = (o.kind ? [o.kind] : ['issue', 'pr']) as ('issue' | 'pr')[];
          const sections = await Promise.all(kinds.map(async (kind) => ({ kind, items: await list(kind) })));
          const shown = sections.filter((x) => x.items.length);
          if (!shown.length) return out(s.dim('Nothing here.'));
          shown.forEach(({ kind, items }, n) => {
            if (n) out();
            out(s.bold(`${kind === 'pr' ? 'Pull requests' : 'Issues'} (${items.length})`));
            out(itemTable(items, repos));
          });
          const all = shown.flatMap((x) => x.items);
          const unseen = all.filter((i) => i.seen === false && INBOX_STATUSES.has(i.status)).length;
          const cut = shown.some((x) => x.items.length === o.limit);
          const more = cut ? ` · showing the first ${o.limit} of each (use --limit)` : '';
          const count = (kind: string) => all.filter((i) => i.kind === kind).length;
          out(
            s.dim(
              `\n${count('issue')} issue${count('issue') === 1 ? '' : 's'} · ${count('pr')} pull request${count('pr') === 1 ? '' : 's'}${unseen ? ` · ${unseen} unseen` : ''}${more} · --help explains the columns`,
            ),
          );
        },
      )
      .addHelpText('after', LIST_HELP);
  listCmd('inbox', 'items that need a look (new, triaged, analysed, in progress)', INBOX_STATUSES);
  listCmd('backlog', 'items that were already open when the repo was added', new Set(['backlog']));
  listCmd('items', 'all items, any status', null);

  program
    .command('show <item>')
    .description('item details: triage, latest plan, drafts and notes')
    .option('--json')
    .action(async (ref: string, o: { json?: boolean }) => {
      const { item } = await itemByRef(ref);
      const d = await rpc<{
        item: WItem;
        repo: WRepo;
        analyses: WAnalysis[];
        drafts: WDraft[];
        notes: WNote[];
      }>('items.get', { id: item.id });
      if (!d.item.seen) await rpc('items.update', { id: item.id, patch: { seen: true } });
      if (o.json) return json(d);
      const implementation = await rpc<{ record: ImplementationView } | null>('implement.get', {
        itemId: item.id,
      }).catch((err: unknown) => {
        // Only an older daemon without the method means "no implementation"; anything else is real.
        if (err instanceof RpcError && err.code === RpcErrorCode.MethodNotFound) return null;
        throw err;
      });
      out(showCard(d, implementation?.record ?? null, formatRef(parseItemRef(ref))));
    });
  program
    .command('track <item>')
    .description('fetch a specific issue or PR now (e.g. one from the backlog or outside filters)')
    .action(async (ref: string) => {
      const r = parseItemRef(ref);
      const repo = await repoByRef(`${r.owner}/${r.name}`);
      const item = await rpc<WItem>('items.track', { repoId: repo.id, number: r.number });
      out(`Tracking ${formatRef(r)}: ${line1(item.title)}`);
    });
  program
    .command('set <item>')
    .description('change an item’s status, star, or seen mark')
    .addOption(new Option('--status <status>').choices(ITEM_STATUSES))
    .option('--star')
    .option('--unstar')
    .option('--unseen', 'mark it as not seen yet (it shows as new again)')
    .option('--seen', 'mark it as seen')
    .action(
      async (
        ref: string,
        o: { status?: string; star?: boolean; unstar?: boolean; seen?: boolean; unseen?: boolean },
      ) => {
        const { item } = await itemByRef(ref);
        const patch: Record<string, unknown> = {};
        if (o.status) patch.status = o.status;
        if (o.star) patch.starred = true;
        if (o.unstar) patch.starred = false;
        if (o.seen && o.unseen) throw new UsageError('Pass --seen or --unseen, not both.');
        if (o.seen) patch.seen = true;
        if (o.unseen) patch.seen = false;
        if (!Object.keys(patch).length) throw new UsageError('Nothing to change.');
        await rpc('items.update', { id: item.id, patch });
        out('Updated.');
      },
    );
  for (const [name, status] of [
    ['ignore', 'ignored'],
    ['done', 'done'],
  ] as const) {
    program
      .command(`${name} <item>`)
      .description(`mark an item as ${status}`)
      .action(async (ref: string) => {
        const { item } = await itemByRef(ref);
        await rpc('items.update', { id: item.id, patch: { status } });
        out(`Marked ${status}.`);
      });
  }

  // analysis
  program
    .command('triage <item>')
    .description('quick triage (cheap model; cached)')
    .action(async (ref: string) => {
      const { item } = await itemByRef(ref);
      running('Triaging');
      const r = await rpc<{
        output: { relevant: boolean; category: string; difficulty: string; summary: string; reason: string };
        cached: boolean;
        costUsd: number;
      }>('analyze.triage', { itemId: item.id });
      out(
        `${s.bold(r.output.relevant ? 'Relevant' : 'Not relevant')} · ${r.output.category} · ${r.output.difficulty}`,
      );
      out(clean(r.output.summary));
      out(s.dim(clean(r.output.reason)));
      out(s.dim(r.cached ? 'From cache: $0' : `Claude cost: ${usd(r.costUsd)}`));
    });
  program
    .command('plan <item>')
    .description('plan of action + draft comment/review (cached; nothing is posted)')
    .option('--deep', 'use the deep model tier (Opus by default; costs more)')
    .option('--edit', 'edit the latest plan in $EDITOR instead (your version is kept)')
    .option('--revert', 'undo your latest edit of the plan (the text before it comes back)')
    .option('--undo', 'undo the latest refinement (the plan it refined is current again)')
    .option('-y, --yes', 'do not ask for confirmation (--revert, --undo)')
    .action(
      async (
        ref: string,
        o: { deep?: boolean; edit?: boolean; revert?: boolean; undo?: boolean; yes?: boolean },
      ) => {
        const { item, ref: r } = await itemByRef(ref);
        if ([o.edit, o.revert, o.undo].filter(Boolean).length > 1)
          throw new UsageError('Pass only one of --edit, --revert and --undo.');
        if (o.revert || o.undo) {
          const analyses = await rpc<WAnalysis[]>('analyses.list', { itemId: item.id });
          const latest = analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
          if (!latest) throw new UsageError('No plan yet.');
          if (o.undo) {
            if (latest.stage !== 'refine')
              throw new UsageError('The latest plan is not a refinement; nothing to undo.');
            await confirm(
              `Delete refinement #${latest.id} of ${formatRef(r)} so the version before it is current again?`,
              o.yes,
              'undo',
            );
            const res = await rpc<{ current: WAnalysis }>('analyses.undoRefine', { id: latest.id });
            return out(
              `Undone. Plan #${res.current.id} (${res.current.stage}) is current again; drafts are kept as they are.`,
            );
          }
          const versions = latest.versions ?? [];
          if (!latest.userEdited && !versions.length) throw new UsageError('The plan has no edit to revert.');
          const prev = versions.at(-1);
          await confirm(
            `Replace your current plan of ${formatRef(r)} with ${prev ? (prev.userEdited ? 'your previous edit' : "Claude's version") : "Claude's original (rendered again from its stored output)"}?`,
            o.yes,
            'revert',
          );
          // Pinned to the text the question was about: a newer edit is never replaced unseen.
          const res = await rpc<WAnalysis>('analyses.revert', {
            id: latest.id,
            currentHash: draftBodyHash(latest.outputMd ?? ''),
          });
          return out(`Reverted: ${revertMessage(res, 'Revert again')}`);
        }
        if (o.edit) {
          const analyses = await rpc<WAnalysis[]>('analyses.list', { itemId: item.id });
          const latest = analyses.find((a) => a.stage === 'plan' || a.stage === 'refine');
          if (!latest?.outputMd) throw new UsageError('No plan to edit yet.');
          const edited = await io.edit(latest.outputMd, `plan-${item.number}.md`);
          if (edited === latest.outputMd) return out('No changes.');
          await rpc('analyses.update', { id: latest.id, outputMd: edited });
          return out('Saved your plan. Automatic re-plans will keep it; `opencode refine` builds on it.');
        }
        running(o.deep ? 'Planning with the deep model' : 'Planning');
        await showPlanResult(await rpc('analyze.plan', { itemId: item.id, tier: o.deep ? 'deep' : 'plan' }), {
          id: item.id,
          ref: formatRef(r),
        });
      },
    );
  program
    .command('refine <item> <message...>')
    .description('revise the latest plan with your instructions (resumes the same Claude session)')
    .action(async (ref: string, message: string[]) => {
      const { item, ref: r } = await itemByRef(ref);
      running('Refining');
      await showPlanResult(await rpc('analyze.refine', { itemId: item.id, message: message.join(' ') }), {
        id: item.id,
        ref: formatRef(r),
      });
    });
  // ------------------------------------------------------------ implementation (approved)
  interface WImplementation {
    analysis: WAnalysis;
    record: {
      branch: string;
      worktree: string;
      baseSha: string;
      commitSha: string | null;
      summary: string;
      tests: { command: string | null; passed: boolean | null; notes: string };
      followUps: string[];
      checks?: CheckResult[];
      fixRounds?: { round: number; costUsd: number; reason?: 'checks' | 'review' }[];
      fixStopped?: string | null;
      review?: {
        verdict: 'ready' | 'needs-changes';
        mustFix: number;
        fixedInRound: number | null;
        stale?: boolean;
      } | null;
      reviewNote?: string | null;
    };
  }
  const showImplementation = (r: WImplementation['record'], diffStat: string) => {
    out(clean(r.summary));
    out('');
    out(`Branch:   ${r.branch}${r.commitSha ? ` @ ${r.commitSha.slice(0, 12)}` : ' (no changes)'}`);
    out(`Worktree: ${r.worktree}`);
    if (r.checks?.length) {
      out('Checks (run by openCODE):');
      showChecks(r.checks);
    } else if (r.commitSha) {
      out(`Checks:   ${s.dim('none: no test or lint command is known (see `opencode repo set --help`)')}`);
    }
    const n = r.fixRounds?.length ?? 0;
    if (n) {
      const cost = usd(r.fixRounds!.reduce((t, x) => t + x.costUsd, 0));
      const why = r.fixRounds!.some((x) => x.reason === 'review')
        ? 'failing checks and review findings'
        : 'failing checks';
      out(s.dim(`Claude had ${n} fix round${n === 1 ? '' : 's'} for ${why} (${cost}).`));
    }
    if (r.fixStopped) out(s.yellow(`! ${line1(r.fixStopped)}`));
    if (r.review) {
      const verdict =
        r.review.verdict === 'ready'
          ? s.green('ready')
          : s.yellow(`needs changes (${r.review.mustFix} must-fix)`);
      const fixed = r.review.fixedInRound
        ? s.dim(` · addressed in fix round ${r.review.fixedInRound}`)
        : r.review.stale
          ? s.dim(' · of an earlier version of the change')
          : '';
      const hint =
        r.review.stale || r.review.fixedInRound
          ? '(review the current change: opencode changes <item> --review)'
          : '(details, free: opencode changes <item> --review)';
      out(`Self-review: ${verdict}${fixed} ${s.dim(hint)}`);
    }
    if (r.reviewNote) out(s.yellow(`! ${line1(r.reviewNote)}`));
    if (r.tests.command) {
      const said = r.tests.passed === null ? 'not run' : r.tests.passed ? 'passed' : 'failed';
      out(s.dim(`Claude reported: ${line1(r.tests.command)} ${said}`));
    }
    if (diffStat.trim()) out(`\n${clean(diffStat.trimEnd())}`);
    for (const f of r.followUps) out(s.yellow(`! ${line1(f)}`));
  };
  const listChecks = (checks: readonly CheckCommand[]) =>
    checks.map((c) => `  ${c.kind}: ${line1(c.command)} ${s.dim(`(${c.source})`)}`).join('\n');
  program
    .command('check <item>')
    .description(
      "run the repo's test and lint commands, and a kept reproduction test, on the item's implementation (no Claude, no cost)",
    )
    .option('-y, --yes', 'do not ask for confirmation')
    .action(async (ref: string, o: { yes?: boolean }) => {
      const { repo, item } = await itemByRef(ref);
      // Exactly what the daemon will run: the repo's checks and the implementation's reproduction test.
      const { commands: checks } = await rpc<{ commands: CheckCommand[]; fixRounds: number }>(
        'implement.checks',
        { itemId: item.id, purpose: 'check' },
      );
      if (!checks.some((c) => c.kind !== 'setup')) {
        throw new UsageError(
          `No test, lint or reproduction check is known for ${repo.owner}/${repo.name}. Set one with \`opencode repo set ${repo.owner}/${repo.name} --test-cmd "<command>"\`.`,
        );
      }
      const setup = checks.filter((c) => c.kind === 'setup');
      if (setup.length) out(`First openCODE installs the dependencies:\n${listChecks(setup)}`);
      out(listChecks(checks.filter((c) => c.kind !== 'setup')));
      out(s.dim(sandboxNote((await rpc<{ sandbox: { enabled: boolean } }>('config.get')).sandbox.enabled)));
      await confirm('Run these commands in the worktree on your machine?', o.yes, 'run the checks');
      running('Running checks');
      const res = await rpc<{ checks: CheckResult[] }>('implement.check', {
        itemId: item.id,
        checksHash: checksHash(checks),
      });
      showChecks(res.checks);
      // A failed check exits non-zero, so scripts can rely on `opencode check`.
      const failed = failedCheckKinds(res.checks).length;
      const total = res.checks.filter((c) => c.kind !== 'setup').length;
      if (failed) throw new UsageError(`${failed} of ${total} checks failed.`);
    });
  program
    .command('reproduce <item>')
    .alias('repro')
    .description(
      'confirm a bug before fixing it: Claude writes and runs a failing test in a throwaway worktree',
    )
    .option('--deep', 'use the deep model tier (costs more)')
    .option('--force', 'run again even if this plan was already reproduced against the same code')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(async (ref: string, o: { deep?: boolean; force?: boolean; yes?: boolean }) => {
      const { item, ref: r } = await itemByRef(ref);
      // Refuse before asking to run anything (the daemon checks again).
      const label = `${r.owner}/${r.name}#${item.number}`;
      if (item.kind !== 'issue')
        throw new UsageError(`${label} is a pull request; only issues can be reproduced.`);
      if (item.state !== 'open') throw new UsageError(`${label} is ${item.state}; nothing to reproduce.`);
      if (item.status === 'done' || item.status === 'ignored') {
        throw new UsageError(`${label} is marked ${item.status}; change its status first to reproduce it.`);
      }
      const { analyses } = await rpc<{ analyses: WAnalysis[] }>('items.get', { id: item.id });
      if (!analyses.some((a) => (a.stage === 'plan' || a.stage === 'refine') && a.outputMd?.trim())) {
        throw new UsageError(`${label} has no plan yet. Plan it first: \`opencode plan ${ref}\`.`);
      }
      // The setup step the daemon will run first, pinned below with `checksHash`.
      const { commands: setup } = await rpc<{ commands: CheckCommand[] }>('implement.checks', {
        itemId: item.id,
        purpose: 'reproduce',
      });
      out(
        s.dim(
          'Claude gets the approved plan (not the issue text), writes a failing test, and runs it. ' +
            'openCODE then runs its command again to check. The worktree is removed afterwards; the test is kept as a diff.',
        ),
      );
      if (setup.length) out(`First openCODE installs the dependencies:\n${listChecks(setup)}`);
      out(s.dim(sandboxNote((await rpc<{ sandbox: { enabled: boolean } }>('config.get')).sandbox.enabled)));
      await confirm(
        `Let Claude write files and run commands (including ${r.owner}/${r.name}'s own build and test scripts) ` +
          `in a throwaway worktree on your machine? Nothing is pushed or posted.`,
        o.yes,
        'reproduce',
      );
      running(o.deep ? 'Reproducing with the deep model' : 'Reproducing');
      const res = await rpc<{
        analysis: WAnalysis;
        record: unknown;
        cached: boolean;
        costUsd: number;
        suggestions?: unknown[];
      }>('reproduce.run', {
        itemId: item.id,
        tier: o.deep ? 'deep' : 'plan',
        force: o.force ?? false,
        checksHash: checksHash(setup), // refused if it changes before the run
      });
      const repro = reproOf(res.record);
      if (!repro) throw new UsageError('The daemon returned a reproduction this version cannot read.');
      out(verdictText(repro));
      for (const l of reproLines(repro)) out(l);
      out('');
      out(
        s.dim(
          res.cached
            ? 'From cache: $0 (this plan was already tried against the same code; --force runs it again)'
            : `Claude cost: ${usd(res.costUsd)}`,
        ),
      );
      suggestedHint(res, ref);
    });
  program
    .command('implement <item>')
    .description('carry out the approved plan in a local worktree on opencode/<kind>-<n> (nothing is pushed)')
    .option('--deep', 'use the deep model tier (costs more)')
    .option('--restart', 'discard the current implementation and start over')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(async (ref: string, o: { deep?: boolean; restart?: boolean; yes?: boolean }) => {
      const { item, ref: r } = await itemByRef(ref);
      // Exactly what the daemon will run afterwards, including a confirmed reproduction's test.
      const { commands: checks, fixRounds } = await rpc<{ commands: CheckCommand[]; fixRounds: number }>(
        'implement.checks',
        { itemId: item.id, purpose: 'implement' },
      );
      const setup = checks.filter((c) => c.kind === 'setup');
      const after = checks.filter((c) => c.kind !== 'setup');
      if (setup.length) out(`First openCODE installs the dependencies:\n${listChecks(setup)}`);
      out(
        after.length
          ? `Afterwards openCODE runs these checks itself:\n${listChecks(after)}`
          : s.dim(
              'No test or lint command is known, so openCODE runs no checks afterwards (see `opencode repo set --help`).',
            ),
      );
      out(s.dim(sandboxNote((await rpc<{ sandbox: { enabled: boolean } }>('config.get')).sandbox.enabled)));
      if (after.length && fixRounds) {
        out(
          s.dim(
            `If a check fails, Claude gets its output and tries to fix it (up to ${fixRounds} round${fixRounds === 1 ? '' : 's'}, same cap).`,
          ),
        );
      }
      await confirm(
        `Let Claude edit files and run commands (including ${r.owner}/${r.name}'s own build and test scripts) ` +
          `in a separate worktree on your machine? Nothing is pushed or posted.`,
        o.yes,
        'implement',
      );
      running(o.deep ? 'Implementing with the deep model' : 'Implementing');
      const res = await rpc<{
        output: WImplementation['record'];
        diffStat: string;
        costUsd: number;
        prDraft: WDraft | null;
        suggestions?: unknown[];
      }>('implement.run', {
        itemId: item.id,
        tier: o.deep ? 'deep' : 'plan',
        restart: o.restart ?? false,
        checksHash: checksHash(checks), // refused if they change before the run
      });
      showImplementation(res.output, res.diffStat);
      out('');
      out(s.dim(`Cost: ${usd(res.costUsd)}`));
      out(
        res.output.commitSha
          ? `Review it with \`opencode changes ${ref} --diff\` or open ${res.output.worktree}.` +
              (res.prDraft ? ` PR description: draft #${res.prDraft.id}.` : '')
          : 'Claude made no changes.',
      );
      suggestedHint(res, ref);
    });
  program
    .command('pr <item>')
    .description('approve the implementation: push it (forking if needed) and open a pull request')
    .option('--draft', 'open it as a draft pull request')
    .option('-y, --yes', 'do not ask for confirmation (the description is still printed first)')
    .action(async (ref: string, o: { draft?: boolean; yes?: boolean }) => {
      const { item, repo } = await itemByRef(ref);
      if (item.kind === 'pr') {
        throw new UsageError(
          `${ref} is a pull request: push its implementation to that PR's branch yourself (see \`opencode changes ${ref}\`).`,
        );
      }
      const cur = await rpc<WImplementation | null>('implement.get', { itemId: item.id });
      if (!cur?.record.commitSha) {
        throw new UsageError(`Nothing to open for ${ref}. Run \`opencode implement ${ref}\` first.`);
      }
      const [d] = await rpc<WDraft[]>('drafts.list', { itemId: item.id, type: 'pr', status: 'draft' });
      if (!d) throw new UsageError(`${ref} has no PR description draft; re-run the implementation.`);
      out(
        s.dim(
          `Pull request from ${cur.record.branch} (${cur.record.commitSha.slice(0, 12)}) into ${repo.owner}/${repo.name}`,
        ),
      );
      out(clean(d.body));
      out('');
      out(s.dim(`Edit the description first with \`opencode draft edit ${ref} --pr\`.`));
      await confirm(
        `Push ${cur.record.branch} (to your fork, created if needed) and open this ${o.draft ? 'draft ' : ''}PR publicly?`,
        o.yes,
        'open a PR',
      );
      const r = await rpc<{ url: string; forked: boolean; reused: boolean; warning?: string }>('pr.open', {
        itemId: item.id,
        bodyHash: draftBodyHash(d.body),
        draft: o.draft ?? false,
      });
      out(`${r.reused ? 'Updated the open PR' : 'Opened'}${r.forked ? ' from your fork' : ''}: ${r.url}`);
      if (r.warning) io.err(s.yellow(r.warning));
    });
  program
    .command('changes <item>')
    .description("show an item's implementation (branch, checks, review, diff), or discard it")
    .option('--diff', 'print the full diff')
    .option('--review', 'review the committed change with a read-only run (free if already reviewed)')
    .option('--force', 'with --review: review again even if this change was reviewed')
    .option('--discard', 'delete the worktree and its local branch')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(
      async (
        ref: string,
        o: { diff?: boolean; discard?: boolean; yes?: boolean; review?: boolean; force?: boolean },
      ) => {
        const { item } = await itemByRef(ref);
        const cur = await rpc<WImplementation | null>('implement.get', { itemId: item.id });
        if (!cur)
          throw new UsageError(`No implementation for ${ref}. Run \`opencode implement ${ref}\` first.`);
        if (o.discard) {
          await confirm(`Delete the worktree and branch ${cur.record.branch}?`, o.yes);
          await rpc('implement.discard', { itemId: item.id });
          return out('Discarded.');
        }
        if (o.force && !o.review) throw new UsageError('--force only goes with --review.');
        if (o.diff)
          return out(
            showDiff((await rpc<{ diff: string }>('implement.diff', { itemId: item.id })).diff.trimEnd()),
          );
        if (o.review) {
          running('Reviewing the change');
          const r = await rpc<{ analysis: WAnalysis; cached: boolean; costUsd: number }>('implement.review', {
            itemId: item.id,
            force: o.force ?? false,
          });
          out(clean(r.analysis.outputMd ?? '').trimEnd());
          out('');
          return out(
            s.dim(
              r.cached ? 'Cached: this change was reviewed before (no cost).' : `Cost: ${usd(r.costUsd)}`,
            ),
          );
        }
        showImplementation(cur.record, '');
      },
    );
  program
    .command('process <item>')
    .description('run the automatic pipeline now (filters → triage → plan if relevant)')
    .action(async (ref: string) => {
      const { item } = await itemByRef(ref);
      running('Processing');
      const r = await rpc<{ action: string; reason?: string; planHeld?: string }>('analyze.process', {
        itemId: item.id,
      });
      out(
        r.action === 'filtered'
          ? `Skipped: ${r.reason}`
          : r.planHeld
            ? `Triaged; ${r.planHeld}`
            : `Done: ${r.action}.`,
      );
    });
  program
    .command('history <item>')
    .description('all stored analyses of an item, with model and cost')
    .option('--json')
    .option('--delete <id>', 'delete one stored analysis (the next run calls Claude again)', int)
    .option('-y, --yes', 'do not ask for confirmation (--delete)')
    .action(async (ref: string, o: { json?: boolean; delete?: number; yes?: boolean }) => {
      const { item } = await itemByRef(ref);
      const list = await rpc<WAnalysis[]>('analyses.list', { itemId: item.id });
      if (o.delete !== undefined) {
        const a = list.find((x) => x.id === o.delete);
        if (!a)
          throw new UsageError(`${ref} has no analysis #${o.delete} (see \`opencode history ${ref}\`).`);
        if (a.stage === 'implement')
          throw new UsageError(`Discard an implementation with \`opencode changes ${ref} --discard\`.`);
        await confirm(
          `Delete ${a.stage} #${a.id}${a.userEdited ? ' (edited by you)' : ''} of ${ref}? Its ${usd(a.costUsd)} stays in the spend history.`,
          o.yes,
        );
        await rpc('analyses.delete', { id: a.id });
        return out(`Deleted ${a.stage} #${a.id}.`);
      }
      if (o.json) return json(list);
      if (!list.length) return out(s.dim('No analyses yet.'));
      out(
        table(
          list.map((a) => [
            `#${a.id}`,
            a.stage,
            a.model ?? '',
            usd(a.costUsd),
            a.userEdited
              ? `edited${a.versions?.length ? ` (${a.versions.length} earlier version${a.versions.length === 1 ? '' : 's'})` : ''}`
              : '',
            s.dim(ago(a.createdAt)),
          ]),
          ['id', 'stage', 'model', 'cost', '', 'when'],
        ),
      );
    });
  program
    .command('cache')
    .description('manage cached analyses')
    .command('clear <ref>')
    .description('forget cached analyses of an item or a whole repo (forces fresh runs)')
    .option('--include-edited', 'also delete plans you edited')
    .action(async (ref: string, o: { includeEdited?: boolean }) => {
      const { repo, item } = await scopeByRef(ref);
      const r = await rpc<{ deleted: number }>(
        'cache.clear',
        item
          ? { itemId: item.id, includeUserEdited: o.includeEdited }
          : { repoId: repo.id, includeUserEdited: o.includeEdited },
      );
      out(`Deleted ${r.deleted} cached analys${r.deleted === 1 ? 'is' : 'es'}.`);
    });

  // drafts
  program
    .command('drafts [item]')
    .description('list drafts (comments, reviews and proposed issues waiting for your approval)')
    .addOption(new Option('--status <status>').choices(['draft', 'posted', 'discarded']).default('draft'))
    .option('--json')
    .action(async (ref: string | undefined, o: { status: string; json?: boolean }) => {
      const itemId = ref ? (await itemByRef(ref)).item.id : undefined;
      const list = await rpc<WDraft[]>('drafts.list', { ...(itemId ? { itemId } : {}), status: o.status });
      if (o.json) return json(list);
      if (!list.length) return out(s.dim('No drafts.'));
      out(
        table(
          list.map((d) => [
            `#${d.id}`,
            d.type,
            d.userEdited ? 'edited' : '',
            // A proposed issue by its title, which is what would be filed first.
            truncate(line1(d.type === 'issue' && d.title ? d.title : d.body), 80),
          ]),
        ),
      );
    });
  const draft = program.command('draft').description('view or change one draft');
  draft
    .command('show')
    .argument('<draft>', 'a draft id (7) or an item (owner/name#12)')
    .option('--pr', 'with an item: its pull request description instead of its reply')
    .action(async (arg: string, o: { pr?: boolean }) => {
      const d = await draftByArg(arg, o);
      out(s.dim(`Draft #${d.id} · ${d.type} · ${d.status}${d.userEdited ? ' · edited' : ''}`));
      // Escapes shown visibly: drafts are written after reading untrusted issue text.
      if (d.type === 'issue') out(`Title: ${line1(d.title ?? '')}`);
      out(clean(d.body));
    });
  draft
    .command('edit')
    .argument('<draft>', 'a draft id (7) or an item (owner/name#12)')
    .description('edit in $EDITOR (or pass --body); your text is what will be posted')
    .option('--body <text>')
    .option('--title <text>', 'a proposed issue: its title')
    .option('--pr', 'with an item: its pull request description instead of its reply')
    .action(async (arg: string, o: { body?: string; title?: string; pr?: boolean }) => {
      const d = await draftByArg(arg, o);
      if (d.type === 'issue') {
        // A proposed issue: title on the first line, then the body (ADR 0013).
        const current = { title: d.title ?? '', body: d.body };
        const next =
          o.body !== undefined || o.title !== undefined
            ? { title: o.title ?? current.title, body: o.body ?? current.body }
            : parseIssueEdit(await io.edit(issueEditText(current.title, current.body), `issue-${d.id}.md`));
        if (!next.title.trim() || !next.body.trim())
          throw new UsageError(
            'A proposed issue needs a title (the first line) and a body; use `opencode draft discard` to drop it.',
          );
        if (next.title === current.title && next.body === current.body) return out('No changes.');
        await rpc('drafts.update', { id: d.id, body: next.body, title: next.title });
        return out('Saved. Nothing is filed until you run `opencode draft post`.');
      }
      if (o.title !== undefined)
        throw new UsageError(`Draft #${d.id} is a ${d.type}; only proposed issues have a title.`);
      const body = o.body ?? (await io.edit(d.body, `draft-${d.id}.md`));
      if (!body.trim())
        throw new UsageError('A draft cannot be empty; use `opencode draft discard` to drop it.');
      if (normalizeDraftText(body) === d.body) return out('No changes.');
      await rpc('drafts.update', { id: d.id, body });
      out('Saved. Re-plans will not replace your edited draft.');
    });
  draft
    .command('discard')
    .argument('<draft>', 'a draft id (7) or an item (owner/name#12)')
    .option('--pr', 'with an item: its pull request description instead of its reply')
    .action(async (arg: string, o: { pr?: boolean }) => {
      const d = await draftByArg(arg, o);
      await rpc('drafts.discard', { id: d.id });
      out(`Discarded draft #${d.id}.`);
    });
  draft
    .command('post')
    .argument('<draft>', 'a draft id (7) or an item (owner/name#12)')
    .description('approve a draft and post it to GitHub (a comment, a review on a PR, or a proposed issue)')
    .option('-y, --yes', 'post without asking (the text is still printed first)')
    .option('--force', 'post even though an earlier attempt may already have reached GitHub')
    .action(async (arg: string, o: { yes?: boolean; force?: boolean }) => {
      const d = await draftByArg(arg);
      if (d.status !== 'draft') throw new UsageError(`Draft #${d.id} is already ${d.status}.`);
      if (d.type === 'pr') {
        throw new UsageError(`Draft #${d.id} is a pull request description; it is used when opening a PR.`);
      }
      if (d.type === 'issue') {
        // A proposed issue (ADR 0013): show where it goes, exactly what is filed, and open issues
        // that look like it, then file it only on approval.
        const { repo } = await rpc<{ item: WItem; repo: WRepo }>('items.get', { id: d.itemId });
        const where = `${repo.owner}/${repo.name}`;
        out(s.dim(`Draft #${d.id} → a new issue in ${where}`));
        // One line, escapes visible: exactly the title GitHub gets (titles can't hold line breaks).
        out(`Title: ${line1(d.title ?? '')}`);
        out('');
        out(clean(d.body));
        out('');
        // Only issues openCODE has fetched are compared; it doesn't search GitHub, so say so.
        const dups = await rpc<WItem[]>('drafts.duplicates', { id: d.id });
        if (!dups.length) {
          out(
            s.dim(
              `No open issue openCODE has fetched from ${where} has a similar title (GitHub was not searched).`,
            ),
          );
          out('');
        } else {
          out(s.yellow('Possible duplicates, open issues openCODE has fetched with a similar title:'));
          for (const i of dups)
            out(`  #${i.number} ${line1(i.title)}${i.htmlUrl ? s.dim(`  ${i.htmlUrl}`) : ''}`);
          out('');
        }
        await confirm(`File this issue publicly in ${where} on GitHub?`, o.yes, 'file an issue');
        // The hash pins the title and body shown above: if either changed, nothing is filed.
        const r = await rpc<{ url: string }>('drafts.post', {
          id: d.id,
          bodyHash: draftBodyHash(draftText(d)),
          force: o.force ?? false,
        });
        return out(`Filed: ${r.url}`);
      }
      const { item, repo } = await rpc<{ item: WItem; repo: WRepo }>('items.get', { id: d.itemId });
      const ref = `${repo.owner}/${repo.name}#${item.number}`;
      const what = d.type === 'review' ? 'a review' : 'a comment';
      out(s.dim(`Draft #${d.id} → ${what} on ${ref}${item.state === 'open' ? '' : ` (${item.state})`}`));
      // Escapes shown visibly: a terminal must never render text other than what gets posted.
      out(clean(d.body));
      out('');
      await confirm(`Post this publicly to ${ref} on GitHub?`, o.yes, 'post');
      // The hash pins the exact text shown above: if it changed meanwhile, nothing is posted.
      const r = await rpc<{ url: string }>('drafts.post', {
        id: d.id,
        bodyHash: draftBodyHash(d.body),
        force: o.force ?? false,
      });
      out(`Posted: ${r.url}`);
    });
  draft
    .command('rm')
    .argument('<draft>', 'a draft id (7) or an item (owner/name#12)')
    .option('--pr', 'with an item: its pull request description instead of its reply')
    .option('-y, --yes')
    .action(async (arg: string, o: { pr?: boolean; yes?: boolean }) => {
      const d = await draftByArg(arg, o);
      await confirm(`Delete draft #${d.id} (${d.type})?`, o.yes);
      await rpc('drafts.delete', { id: d.id });
      out('Deleted.');
    });

  // notes
  program
    .command('notes <ref>')
    .description('notes for a repo or item (they are added to every Claude prompt)')
    .action(async (ref: string) => {
      const { repo, item } = await scopeByRef(ref);
      const list = await rpc<WNote[]>('notes.list', {
        repoId: repo.id,
        ...(item ? { itemId: item.id } : {}),
      });
      if (!list.length) return out(s.dim('No notes.'));
      out(table(list.map((n) => [`#${n.id}`, n.itemId ? 'item' : 'repo', line1(n.body)])));
    });
  const note = program.command('note').description('add, edit or remove a note');
  note.command('add <ref> <text...>').action(async (ref: string, text: string[]) => {
    const { repo, item } = await scopeByRef(ref);
    const n = await rpc<WNote>('notes.add', {
      repoId: repo.id,
      itemId: item?.id ?? null,
      body: text.join(' '),
    });
    out(`Added note #${n.id}.`);
  });
  note
    .command('edit')
    .argument('<id>', 'note id', int)
    .argument('<text...>')
    .action(async (id: number, text: string[]) => {
      await rpc('notes.update', { id, body: text.join(' ') });
      out('Updated.');
    });
  note
    .command('rm')
    .argument('<id>', 'note id', int)
    .action(async (id: number) => {
      await rpc('notes.delete', { id });
      out('Deleted.');
    });
  note
    .command('accept')
    .description("accept Claude's suggested note: from now on it goes into prompts")
    .argument('<id>', 'note id', int)
    .option('--edit', 'edit the text in $EDITOR first')
    .action(async (id: number, o: { edit?: boolean }) => {
      let body: string | undefined;
      if (o.edit) {
        const n = await findNote(id);
        body = (await io.edit(`${n.body}\n`, `note-${id}.md`)).trim();
        if (!body) throw new UsageError('Empty note; nothing accepted.');
      }
      await rpc('notes.accept', { id, ...(body !== undefined ? { body } : {}) });
      out(`Accepted note #${id}; it is used from the next run.`);
    });
  note
    .command('dismiss')
    .description("dismiss Claude's suggested note (it won't be suggested again)")
    .argument('<id>', 'note id', int)
    .action(async (id: number) => {
      await rpc('notes.dismiss', { id });
      out(`Dismissed note #${id}.`);
    });

  /** A note by id, in any repo and status (for `note accept --edit`). */
  async function findNote(id: number): Promise<WMemoryNote> {
    for (const r of await rpc<WRepo[]>('repos.list', {})) {
      const m = await rpc<{ notes: WMemoryNote[] }>('memory.get', { repoId: r.id });
      const n = m.notes.find((x) => x.id === id);
      if (n) return n;
    }
    throw new UsageError(`No note #${id}.`);
  }

  program
    .command('memory <repo>')
    .description('what Claude remembers about a repo: profile, notes, and suggestions to review')
    .option('--all', 'also list dismissed suggestions')
    .option('--json')
    .action(async (ref: string, o: { all?: boolean; json?: boolean }) => {
      const repo = await repoByRef(ref);
      const m = await rpc<{ profile: Wire<RepoProfile> | null; notes: WMemoryNote[] }>('memory.get', {
        repoId: repo.id,
      });
      if (o.json) return json(m);
      out(memoryReport(repo, m.profile, m.notes, { all: o.all ?? false }).join('\n'));
    });

  // profile
  const profile = program.command('profile').description('the cached repo profile Claude starts from');
  profile.command('show <repo>').action(async (ref: string) => {
    const repo = await repoByRef(ref);
    const p = await rpc<Wire<RepoProfile> | null>('profile.get', { repoId: repo.id });
    if (!p)
      return out(s.dim('No profile yet; it is built on the first plan (or `opencode profile rebuild`).'));
    out(clean(p.profileMd));
    out(
      s.dim(
        `\nrev ${p.revision} at ${p.commitSha.slice(0, 12)}${p.userEdited ? ' · edited by you' : ''} · ${usd(p.costUsd)}`,
      ),
    );
  });
  profile.command('edit <repo>').action(async (ref: string) => {
    const repo = await repoByRef(ref);
    const p = await rpc<Wire<RepoProfile> | null>('profile.get', { repoId: repo.id });
    if (!p) throw new UsageError('No profile yet; build one with `opencode profile rebuild`.');
    const edited = await io.edit(p.profileMd, `${repo.name}-profile.md`);
    if (edited === p.profileMd) return out('No changes.');
    await rpc('profile.update', { repoId: repo.id, profileMd: edited });
    out('Saved. Automatic refreshes will not overwrite your version.');
  });
  profile
    .command('rebuild <repo>')
    .option('--force', 'replace even a profile you edited')
    .action(async (ref: string, o: { force?: boolean }) => {
      const repo = await repoByRef(ref);
      running('Building the repo profile');
      const r = await rpc<{ decision: { action: string; reason?: string }; costUsd: number }>(
        'profile.rebuild',
        {
          repoId: repo.id,
          force: o.force ?? false,
        },
      );
      out(`${r.decision.action}${r.decision.reason ? `: ${r.decision.reason}` : ''} (${usd(r.costUsd)})`);
    });
  profile
    .command('rm <repo>')
    .option('-y, --yes')
    .action(async (ref: string, o: { yes?: boolean }) => {
      const repo = await repoByRef(ref);
      await confirm(`Delete the profile of ${repo.owner}/${repo.name}?`, o.yes);
      await rpc('profile.delete', { repoId: repo.id });
      out('Deleted.');
    });

  // cost / config / db
  program
    .command('cost')
    .description('Claude spend and budget')
    .action(async () => {
      const c = await rpc<{
        today: number;
        last7Days: number;
        budget: { limitUsd: number | null; remainingUsd: number | null };
        claudeLimits?: WireClaudeLimits | null;
      }>('cost.summary');
      out(
        c.budget.remainingUsd === null
          ? `Today: ${spendOf(c.today, null)}`
          : `Today: ${spendOf(c.today, c.budget.limitUsd)} (${usd(c.budget.remainingUsd)} left)`,
      );
      out(`Last 7 days: ${usd(c.last7Days)}`);
      limitLines(c.claudeLimits).forEach((l) => out(l));
    });
  const config = program.command('config').description('global settings (~/.opencode/config.json)');
  config.command('get [key]').action(async (key?: string) => {
    let v: unknown = await rpc('config.get');
    for (const k of key ? key.split('.') : []) v = (v as Record<string, unknown> | undefined)?.[k];
    if (v === undefined) throw new UsageError(`Unknown setting: ${key}`);
    out(typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v));
  });
  config
    .command('set <key> <value>')
    .description('e.g. `budget.dailyUsd 10` (or `off`), `analysis.auto triage`, `models.plan sonnet`')
    .action(async (key: string, raw: string) => {
      let value: unknown = raw;
      try {
        value = JSON.parse(raw);
      } catch {
        // plain string
      }
      const patch: Record<string, unknown> = {};
      const keys = key.split('.');
      let cur = patch;
      keys.forEach((k, i) => {
        if (i === keys.length - 1) cur[k] = value;
        else cur = (cur[k] = {}) as Record<string, unknown>;
      });
      const next = await rpc<Record<string, unknown>>('config.update', { patch });
      // The daemon drops keys the schema doesn't know (e.g. the removed `notifications.vscode`),
      // so check the setting exists instead of claiming success.
      let v: unknown = next;
      for (const k of keys) v = (v as Record<string, unknown> | undefined)?.[k];
      if (v === undefined) throw new UsageError(`Unknown setting: ${key} (nothing changed)`);
      out(`Set ${key} = ${JSON.stringify(value)}`);
    });
  const db = program.command('db').description('raw access to the database');
  db.command('path').action(() => out(control.paths.db));
  db.command('export')
    .description('write a JSON backup (stdout, or --out)')
    .option('--repo <repo...>', 'only these repositories')
    .option('-o, --out <file>')
    .action(async (o: { repo?: string[]; out?: string }) => {
      const repoIds = o.repo
        ? await Promise.all(o.repo.map(async (r) => (await repoByRef(r)).id))
        : undefined;
      const data = JSON.stringify(await rpc('db.export', repoIds ? { repoIds } : {}), null, 2);
      if (o.out) {
        writeFileSync(o.out, `${data}\n`, { mode: 0o600 });
        io.err(`Wrote ${o.out}`);
      } else out(data);
    });
  db.command('import <file>')
    .description('restore a JSON backup (all or nothing)')
    .addOption(
      new Option('--on-conflict <policy>', 'when a repo exists')
        .choices(['fail', 'skip', 'replace'])
        .default('fail'),
    )
    .action(async (file: string, o: { onConflict: string }) => {
      let data: unknown;
      try {
        data = JSON.parse(readFileSync(file, 'utf8'));
      } catch (err) {
        throw new UsageError(`Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
      const r = await rpc<{ inserted: Record<string, number>; skipped: string[]; replaced: string[] }>(
        'db.import',
        {
          data,
          onConflict: o.onConflict,
        },
      );
      out(
        `Imported: ${Object.entries(r.inserted)
          .map(([k, v]) => `${v} ${k}`)
          .join(', ')}`,
      );
      if (r.skipped.length) out(`Skipped (already present): ${r.skipped.join(', ')}`);
      if (r.replaced.length) out(`Replaced: ${r.replaced.join(', ')}`);
    });

  return {
    program,
    done: () => {
      client?.close();
      client = null;
    },
  };
}

/** Run the CLI; returns the process exit code. */
export async function runCli(argv: string[], io: Io, opts: CliOptions): Promise<number> {
  const { program, done } = buildProgram(io, opts);
  // `opencode` alone opens the dashboard in a terminal, and prints help otherwise.
  if (argv.length === 0) argv = [io.isTTY ? 'dashboard' : '--help'];
  try {
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (err) {
    // commander already printed help/version/usage errors
    const ce = err as { code?: string; exitCode?: number };
    if (typeof ce.code === 'string' && ce.code.startsWith('commander.')) return ce.exitCode ?? 1;
    io.err(describeError(err, argv.includes('--debug')));
    return 1;
  } finally {
    done();
  }
}
