import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ClaudeRunError,
  itemEvents,
  STOPPED_MESSAGE,
  addSuggestedNotes,
  createDraft,
  getDraft,
  normalizeIssue,
  upsertItem,
  defaultConfig,
  getItem,
  getRepo,
  listItems,
  openDb,
  PlanOutputSchema,
  recordEvent,
  setRepoPollState,
  ProfileOutputSchema,
  ReproduceOutputSchema,
  TriageOutputSchema,
  type DbHandle,
  type RequestFn,
  type LinkedItem,
  type runClaude,
  hostExecutor,
} from '@opencode/core';
import { checksHash, draftBodyHash, RpcClient, RpcErrorCode } from '@opencode/core/rpc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapError } from './rpc/errors.js';
import { RpcServer } from './rpc/server.js';
import { DaemonService } from './service.js';

// ---------------------------------------------------------------- fakes

interface GhIssue {
  number: number;
  title: string;
  state: 'open' | 'closed';
  updated_at: string;
  user: { login: string; type: string };
}

let h: DbHandle;
let base: string;
let src: string;
let ghIssues: GhIssue[];
let etag: number;
let ghFail: Error | null;
let svc: DaemonService;
let events: [string, unknown][];
let subscribers: number;
let notifier: ReturnType<typeof vi.fn>;
let runner: ReturnType<typeof vi.fn<typeof runClaude>>;

const issue = (number: number, updated: string, over: Partial<GhIssue> = {}): GhIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'open',
  updated_at: updated,
  user: { login: 'alice', type: 'User' },
  ...over,
});

const posts: [string, Record<string, unknown>][] = [];
const request: RequestFn = async (route, params) => {
  if (ghFail) throw ghFail;
  if (route.startsWith('POST ')) {
    posts.push([route, params]);
    await new Promise((r) => setTimeout(r, 20)); // let a concurrent second call race
    return {
      status: 201,
      headers: {},
      data: { html_url: `https://github.com/Octo/Repo/issues/1#c${posts.length}` },
    };
  }
  if (route === 'GET /repos/{owner}/{repo}') {
    return {
      status: 200,
      headers: {},
      data: { name: 'Repo', owner: { login: 'Octo' }, default_branch: 'main' },
    };
  }
  if (route === 'GET /repos/{owner}/{repo}/issues') {
    const headers = params.headers as Record<string, string> | undefined;
    if (headers?.['if-none-match'] === `"e${etag}"`)
      throw Object.assign(new Error('Not modified'), { status: 304 });
    const data = ghIssues
      .filter((i) => params.state === 'all' || i.state === 'open')
      .map((i) => ({
        ...i,
        html_url: `https://github.com/Octo/Repo/issues/${i.number}`,
        labels: [],
        comments: 0,
      }));
    return { status: 200, headers: { etag: `"e${etag}"` }, data };
  }
  if (route.endsWith('/comments') || route.endsWith('/reviews'))
    return { status: 200, headers: {}, data: [] };
  if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
    const i = ghIssues.find((x) => x.number === params.issue_number)!;
    return { status: 200, headers: {}, data: { ...i, html_url: 'u', labels: [], comments: 0 } };
  }
  throw new Error(`unexpected route ${route}`);
};

const triage = {
  relevant: true,
  category: 'bug',
  difficulty: 'easy',
  summary: 'Crash on start',
  needsComment: false,
  reason: 'x',
};
const plan = {
  summary: 'Fix',
  rootCause: null,
  affectedFiles: [],
  steps: ['a'],
  risks: [],
  testPlan: [],
  effort: 'S',
  openQuestions: [],
  commentDraft: 'On it',
  reviewDraft: null,
};
const profile = {
  summary: 'p',
  languages: [],
  architecture: 'a',
  modules: [],
  commands: { install: null, build: null, test: null, lint: null },
  conventions: [],
  contributing: [],
  gotchas: [],
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], { cwd, encoding: 'utf8' });

function makeService(over: Partial<ConstructorParameters<typeof DaemonService>[0]> = {}) {
  const s = new DaemonService({
    db: h.db,
    config: { ...defaultConfig(), budget: { dailyUsd: 5, perRunUsd: 0.5, implementRunUsd: 1 } },
    request,
    reposDir: join(base, 'repos'),
    version: '1.2.3',
    cloneUrl: () => `file://${src}`,
    runner,
    notifier,
    // No real sandbox in tests: say it's available, and run the commands on the host.
    sandboxCheck: async () => ({ ok: true }),
    sandboxExec: () => hostExecutor,
    ...over,
  });
  s.setEmitter({ notify: (m, p) => events.push([m, p]), subscriberCount: () => subscribers });
  return s;
}
const getRepoRow = (id: number) => getRepo(h.db, id);
const call = (method: string, params?: unknown) =>
  svc.handlers()[method]!(params, { connectionId: 1, client: 't' });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'oc-svc-'));
  src = join(base, 'src');
  mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  git(src, 'config', 'uploadpack.allowFilter', 'true');
  writeFileSync(join(src, 'README.md'), '# demo');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'init');
  h = openDb(':memory:');
  ghIssues = [issue(1, '2026-01-01T00:00:00Z'), issue(2, '2026-01-02T00:00:00Z')];
  etag = 1;
  ghFail = null;
  events = [];
  subscribers = 0;
  notifier = vi.fn(async () => {});
  runner = vi.fn<typeof runClaude>().mockImplementation(async (o) => ({
    sessionId: 's',
    text: '',
    data: (o.schema === TriageOutputSchema
      ? triage
      : o.schema === ProfileOutputSchema
        ? profile
        : o.schema === ReproduceOutputSchema
          ? {
              reproduced: true,
              command: 'echo "config is null"; exit 3',
              failureSignal: 'config is null',
              testFiles: [],
              observed: 'fails',
              notes: '',
            }
          : plan) as never,
    costUsd: 0.01,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
    numTurns: 1,
    durationMs: 1,
    permissionDenials: 0,
    attempts: 1,
  }));
  svc = makeService();
});
afterEach(async () => {
  await svc.stop();
  h.close();
});

/** Wait until the queue is idle. */
async function settle() {
  for (let i = 0; i < 500 && (svc.queue.stats.running || svc.queue.stats.pending); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ---------------------------------------------------------------- tests

describe('repos.add + polling', () => {
  it('adds with canonical casing; the first poll imports the backlog without spending anything', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number; owner: string };
    expect(repo).toMatchObject({ owner: 'Octo', name: 'Repo', defaultBranch: 'main' });
    await settle();
    expect(listItems(h.db).map((i) => [i.number, i.status])).toEqual([
      [2, 'backlog'],
      [1, 'backlog'],
    ]);
    expect(runner).not.toHaveBeenCalled();
    expect(events.map((e) => e[0])).toContain('repo.polled');
  });

  it('processes only activity after the first poll: triage, plan, drafts, notification', async () => {
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    // Nothing changed: ETag hit, no work.
    expect(await svc.pollOnce(repo.id)).toEqual({ status: 'not-modified', imported: 0, queued: 0 });

    etag++;
    ghIssues.push(issue(3, new Date().toISOString(), { title: 'New crash' }));
    expect(await svc.pollOnce(repo.id)).toMatchObject({ status: 'ok', queued: 1 });
    await settle();
    const item = listItems(h.db).find((i) => i.number === 3)!;
    expect(item.status).toBe('analyzed');
    expect(runner.mock.calls.map((c) => c[0].schema)).toEqual([
      ProfileOutputSchema,
      TriageOutputSchema,
      PlanOutputSchema,
    ]);
    expect(events).toContainEqual([
      'item.analyzed',
      expect.objectContaining({ ref: 'Octo/Repo#3', action: 'planned' }),
    ]);
    expect(notifier).toHaveBeenCalledWith(
      'openCODE · Octo/Repo#3',
      expect.stringContaining('Crash on start'),
    );
    const details = (await call('items.get', { id: item.id })) as { drafts: { body: string }[] };
    expect(details.drafts.map((d) => d.body)).toEqual(['On it']);

    // The user refines the plan; the item then changes on GitHub. Background work keeps the
    // refinement (ADR 0018), and its alert and notification say so.
    await call('analyze.refine', { itemId: item.id, message: 'smaller' });
    const outdated = async () =>
      ((await call('items.get', { id: item.id })) as { planOutdated: boolean }).planOutdated;
    expect(await outdated()).toBe(false);
    events.length = 0;
    notifier.mockClear();
    etag++;
    ghIssues[ghIssues.length - 1] = issue(3, new Date(Date.now() + 60_000).toISOString(), {
      title: 'New crash',
      body: 'Now with logs',
    });
    expect(await svc.pollOnce(repo.id)).toMatchObject({ status: 'ok', queued: 1 });
    await settle();
    const held = 'your refined plan is kept; re-plan or refine to update it';
    expect(events).toContainEqual([
      'item.analyzed',
      expect.objectContaining({ ref: 'Octo/Repo#3', action: 'triaged', planHeld: held }),
    ]);
    expect(notifier).toHaveBeenCalledWith('openCODE · Octo/Repo#3', expect.stringContaining(held));
    // The kept refinement never read the new body: the detail says the item changed after it.
    expect(await outdated()).toBe(true);
  });

  it('posts an approved draft once (drafts.post), and only the reviewed text', async () => {
    posts.length = 0;
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const item = listItems(h.db).find((i) => i.repoId === repo.id)!;
    const draft = createDraft(h.db, { itemId: item.id, type: 'comment', body: 'On it' });
    await expect(
      call('drafts.post', { id: draft.id, bodyHash: draftBodyHash('Other text') }),
    ).rejects.toMatchObject({
      name: 'ConflictError',
    });
    const hash = draftBodyHash('On it');
    const [a, b] = await Promise.allSettled([
      call('drafts.post', { id: draft.id, bodyHash: hash }),
      call('drafts.post', { id: draft.id, bodyHash: hash }),
    ]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(posts).toHaveLength(1);
    expect(posts[0]![1]).toMatchObject({ body: 'On it', issue_number: item.number });
    expect(getDraft(h.db, draft.id)).toMatchObject({ status: 'posted' });
    expect(events.map((e) => e[0])).toContain('item.changed');
  });

  it('serves sidebar summaries (items.triage, items.counts)', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const counts = (await call('items.counts', { repoId: repo.id })) as {
      byStatus: Record<string, number>;
      byKind: Record<'issue' | 'pr', { byStatus: Record<string, number> }>;
    };
    const sum = (b: Record<string, number>) => Object.values(b).reduce((a, n) => a + n, 0);
    expect(sum(counts.byStatus)).toBe(listItems(h.db).length);
    // Per kind (the sidebar's Issues / Pull requests tabs), adding up to the total.
    expect(sum(counts.byKind.issue.byStatus) + sum(counts.byKind.pr.byStatus)).toBe(sum(counts.byStatus));
    expect(await call('items.triage', { itemIds: [] })).toEqual({});
    await expect(async () => call('items.counts', { repoId: 9999 })).rejects.toMatchObject({
      name: 'NotFoundError',
    });
    await expect(async () => call('items.triage', { itemIds: [1], extra: 1 })).rejects.toThrow();
  });

  it('announces user edits to plans, drafts and notes so open views refresh', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const item = listItems(h.db).find((i) => i.repoId === repo.id)!;
    const draft = createDraft(h.db, { itemId: item.id, type: 'comment', body: 'On it' });
    const changedFor = () =>
      events.filter(([m, p]) => m === 'item.changed' && (p as { itemId: number }).itemId === item.id).length;
    let before = changedFor();
    for (const [method, params] of [
      ['drafts.update', { id: draft.id, body: 'Edited' }],
      ['notes.add', { repoId: repo.id, itemId: item.id, body: 'n' }],
      ['drafts.discard', { id: draft.id }],
    ] as const) {
      await call(method, params);
      expect(changedFor(), method).toBe(before + 1);
      before = changedFor();
    }
    // Repo-level notes have no item to refresh.
    await call('notes.add', { repoId: repo.id, body: 'repo note' });
    expect(changedFor()).toBe(before);
  });

  it('leaves alerts to a subscribed client (an open dashboard)', async () => {
    subscribers = 1;
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    etag++;
    ghIssues.push(issue(3, new Date().toISOString()));
    await svc.pollOnce(repo.id);
    await settle();
    expect(notifier).not.toHaveBeenCalled();
  });

  it('records poll failures as events and surfaces them', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    ghFail = new Error('API down');
    await expect(svc.pollOnce(repo.id)).rejects.toThrow('API down');
    expect(events).toContainEqual(['repo.polled', { repoId: repo.id, error: 'API down' }]);
  });

  it('by default runs no Claude on new items: it announces them and still applies the free filters', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    runner.mockClear();
    events.length = 0;
    etag++;
    const now = new Date().toISOString();
    ghIssues.push(issue(3, now, { title: 'New crash' }));
    ghIssues.push(issue(4, now, { title: 'Bump deps', user: { login: 'renovate[bot]', type: 'Bot' } }));
    expect(await svc.pollOnce(repo.id)).toMatchObject({ status: 'ok', queued: 0 });
    await settle();
    expect(runner).not.toHaveBeenCalled(); // no triage, no profile, no cost
    const byNumber = (n: number) => listItems(h.db).find((i) => i.number === n)!;
    expect(byNumber(3)).toMatchObject({ status: 'new', queuedAt: null });
    expect(byNumber(4).status).toBe('ignored'); // the bot filter is free
    const announced = events.filter(([m]) => m === 'item.new');
    expect(announced).toHaveLength(1);
    expect(announced[0]![1]).toMatchObject({ items: [{ ref: 'Octo/Repo#3', title: 'New crash' }] });
    expect(notifier).toHaveBeenCalledWith('openCODE · 1 new in Octo/Repo', '#3 New crash');
    // Asking still works, and a repo can opt in to triage only.
    await call('analyze.triage', { itemId: byNumber(3).id });
    expect(runner).toHaveBeenCalled();
    await call('repos.update', { id: repo.id, patch: { settings: { auto: 'triage' } } });
    runner.mockClear();
    etag++;
    ghIssues.push(issue(5, new Date().toISOString(), { title: 'Another' }));
    await svc.pollOnce(repo.id);
    await settle();
    expect(runner.mock.calls.map((c) => c[0].schema)).toEqual([TriageOutputSchema]); // no plan
  });

  it("a user's request never gets a queued triage-only result, and turning auto off stops queued work", async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    await call('repos.update', { id: repo.id, patch: { settings: { auto: 'triage' } } });
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const inner = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => (await blocked, inner(o)));
    runner.mockClear();
    etag++;
    const now = new Date().toISOString();
    ghIssues.push(
      issue(3, now, { title: 'A' }),
      issue(4, now, { title: 'B' }),
      issue(5, now, { title: 'C' }),
    );
    await svc.pollOnce(repo.id); // three background triage-only jobs, one at a time (same repo)
    const byNumber = (n: number) => listItems(h.db).find((i) => i.number === n)!;
    // Regression: asking to process #4 runs the full pipeline, not the queued triage-only job.
    const asked = call('analyze.process', { itemId: byNumber(4).id }) as Promise<{ action: string }>;
    // Regression: turning auto off stops the background jobs still waiting.
    await call('repos.update', { id: repo.id, patch: { settings: { auto: 'off' } } });
    release();
    runner.mockImplementation(inner);
    expect((await asked).action).toBe('planned');
    await settle();
    const triaged = (n: number) =>
      runner.mock.calls.some(([o]) => o.schema === TriageOutputSchema && o.prompt.includes(`#${n} `));
    expect(triaged(5)).toBe(false); // was still queued when auto went off
    expect(byNumber(5).queuedAt).toBeNull();
  });

  it('refuses a second job the user asks for on an item while one runs or waits, but joins the same one', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const [a, b] = listItems(h.db).filter((i) => i.repoId === repo.id);
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const inner = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => (await blocked, inner(o)));
    // From one client (say `opencode plan`): it runs, or waits for its turn.
    const plan = call('analyze.plan', { itemId: a!.id });
    // Another request for the item, from any client, is refused: its progress would be told
    // apart from the first one's only by the item.
    await expect(
      Promise.resolve().then(() => call('analyze.triage', { itemId: a!.id })),
    ).rejects.toMatchObject({
      name: 'ConflictError',
      message: expect.stringMatching(/^Octo\/Repo#\d+ already has a job you asked for \(plan\)/),
    });
    // The same request joins it, and other items are free.
    const again = call('analyze.plan', { itemId: a!.id });
    const other = call('analyze.triage', { itemId: b!.id });
    release();
    runner.mockImplementation(inner);
    expect(await again).toEqual(await plan);
    await other;
    // Once it ended, the item takes a new one.
    await expect(call('analyze.triage', { itemId: a!.id })).resolves.toBeDefined();
  });

  it('stopping background processing clears its marker, so a restart never resumes it', async () => {
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const inner = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => (await blocked, inner(o)));
    // Activity on both items: one job runs (it waits on Claude), the other waits behind it.
    etag++;
    const now = new Date().toISOString();
    ghIssues[0] = { ...ghIssues[0]!, updated_at: now, title: 'Edited' };
    ghIssues[1] = { ...ghIssues[1]!, updated_at: now, title: 'Edited too' };
    expect(await svc.pollOnce(repo.id)).toMatchObject({ queued: 2 });
    const queued = listItems(h.db).filter((i) => i.queuedAt);
    expect(queued).toHaveLength(2);
    for (const i of queued) expect(await call('jobs.cancel', { itemId: i.id })).toEqual({ stopped: 1 });
    for (const i of queued) expect(getItem(h.db, i.id).queuedAt).toBeNull();
    release();
    runner.mockImplementation(inner);
    await settle();
  });

  it("a stopped job still exiting never clears the marker of newer activity's job", async () => {
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const inner = runner.getMockImplementation()!;
    let reached!: () => void;
    const inClaude = new Promise<void>((r) => (reached = r));
    let exit!: () => void;
    const exiting = new Promise<void>((r) => (exit = r));
    let unblock!: () => void;
    const newer = new Promise<void>((r) => (unblock = r));
    let first = true;
    runner.mockImplementation(async (o) => {
      if (first) {
        // The old job: in Claude when stopped, and the CLI takes a while to die.
        first = false;
        reached();
        await exiting;
        throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
      }
      await newer; // the newer job waits until the test is done looking
      return inner(o);
    });
    etag++;
    ghIssues[0] = { ...ghIssues[0]!, updated_at: new Date().toISOString(), title: 'Edited' };
    expect(await svc.pollOnce(repo.id)).toMatchObject({ queued: 1 });
    const item = listItems(h.db).find((i) => i.queuedAt)!;
    await inClaude;
    expect(await call('jobs.cancel', { itemId: item.id })).toEqual({ stopped: 1 });
    // New activity while the stopped job is still exiting: queued again, behind it.
    etag++;
    ghIssues[0] = { ...ghIssues[0]!, updated_at: new Date(Date.now() + 1000).toISOString(), title: 'Again' };
    expect(await svc.pollOnce(repo.id)).toMatchObject({ queued: 1 });
    exit();
    try {
      // The old job has ended once the newer one reaches Claude.
      await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(2));
      expect(getItem(h.db, item.id).queuedAt).not.toBeNull(); // still marked for the newer job
    } finally {
      unblock();
      runner.mockImplementation(inner);
      await settle();
    }
  });

  it('queued work survives a shutdown before it runs, and only that work is resumed', async () => {
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    // Tracked and backlog items are never resumed automatically.
    ghIssues.push(issue(9, '2026-01-03T00:00:00Z'));
    const tracked = (await call('items.track', { repoId: repo.id, number: 9 })) as {
      id: number;
      queuedAt: unknown;
    };
    expect(tracked.queuedAt).toBeNull();

    // Activity arrives, but the daemon stops before processing it.
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const inner = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => (await blocked, inner(o)));
    etag++;
    ghIssues[0] = { ...ghIssues[0]!, updated_at: new Date().toISOString(), title: 'Edited' };
    expect(await svc.pollOnce(repo.id)).toMatchObject({ queued: 1 });
    const stopping = svc.stop();
    release();
    await stopping;
    runner.mockImplementation(inner);
    runner.mockClear();

    // Restart: exactly the queued item is processed (the running one finished; mark cleared),
    // so set up a fresh pending marker the way a crash would leave it.
    const edited = listItems(h.db).find((i) => i.number === 1)!;
    expect(edited.queuedAt).toBeNull(); // the running job completed during drain
    // A crash right after a poll leaves the durable marker on the changed item.
    const raw = { ...ghIssues[1]!, updated_at: new Date().toISOString(), title: 'Edited 2' };
    upsertItem(h.db, repo.id, normalizeIssue({ ...raw, html_url: 'u', labels: [], comments: 0 }), {
      queue: true,
    });
    const pending = listItems(h.db).find((i) => i.number === 2)!;
    expect(pending.queuedAt).not.toBeNull();

    const auto = defaultConfig();
    svc = makeService({
      tickMs: 3_600_000,
      config: {
        ...auto,
        analysis: { ...auto.analysis, auto: 'plan' },
        budget: { dailyUsd: 5, perRunUsd: 0.5, implementRunUsd: 1 },
      },
    });
    svc.start();
    await settle();
    expect(getItem(h.db, pending.id)).toMatchObject({ status: 'analyzed', queuedAt: null });
    expect(getItem(h.db, tracked.id).status).toBe('new'); // tracked: untouched
    expect(listItems(h.db).filter((i) => i.status === 'backlog')).toHaveLength(0);
  });

  it('resumes analyses held by the daily budget once money is available again', async () => {
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    expect(svc.resumeHeld()).toBe(0); // nothing held: no-op

    // A $0.01 cap runs out during the first analysis, so the rest is held, not dropped.
    await call('config.update', { patch: { budget: { dailyUsd: 0.01 } } });
    etag++;
    ghIssues.push(issue(3, new Date().toISOString(), { title: 'New crash' }));
    await svc.pollOnce(repo.id);
    await settle();
    const held = listItems(h.db).find((i) => i.number === 3)!;
    expect(held).toMatchObject({ status: 'new', queuedAt: expect.any(Date) });
    expect(svc.resumeHeld()).toBe(0); // still out of budget

    // The cap is raised (the same check passes after midnight, when today's spend resets),
    // but a paused repo spends nothing: its items stay held until it is resumed.
    await call('config.update', { patch: { budget: { dailyUsd: 5 } } });
    await call('repos.update', { id: repo.id, patch: { settings: { paused: true } } });
    expect(svc.resumeHeld()).toBe(0);
    await call('repos.update', { id: repo.id, patch: { settings: { paused: null } } });
    expect(svc.resumeHeld()).toBe(1);
    await settle();
    expect(getItem(h.db, held.id)).toMatchObject({ status: 'analyzed', queuedAt: null });
    expect(svc.resumeHeld()).toBe(0); // resumed once, not on every tick
  });

  it("never runs a paused repo's queued work in the background, and runs it once resumed", async () => {
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    await call('repos.update', { id: repo.id, patch: { settings: { paused: true } } });
    runner.mockClear();

    // A manual poll of the paused repo, and a daemon restart, both find the queued item.
    etag++;
    ghIssues.push(issue(7, new Date().toISOString(), { title: 'New crash' }));
    expect(await call('repos.poll', { id: repo.id })).toMatchObject({ queued: 1 });
    await settle();
    svc.start();
    await settle();
    expect(runner).not.toHaveBeenCalled();
    const held = listItems(h.db).find((i) => i.number === 7)!;
    expect(held).toMatchObject({ status: 'new', queuedAt: expect.any(Date) });

    await call('repos.update', { id: repo.id, patch: { settings: { paused: null } } });
    expect(svc.resumeHeld()).toBe(1);
    await settle();
    expect(getItem(h.db, held.id)).toMatchObject({ status: 'analyzed', queuedAt: null });
  });

  it('pausing holds queued background work (keeping its marker) but lets a running job finish', async () => {
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const inner = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => (await blocked, inner(o)));

    // Two new issues: one job runs (stuck in Claude), the other waits behind it (same repo).
    etag++;
    ghIssues.push(issue(7, new Date().toISOString()), issue(8, new Date().toISOString()));
    expect(await svc.pollOnce(repo.id)).toMatchObject({ queued: 2 });
    await call('repos.update', { id: repo.id, patch: { settings: { paused: true } } });
    release();
    await settle();
    const byNumber = (n: number) => listItems(h.db).find((i) => i.number === n)!;
    const statuses = [byNumber(7), byNumber(8)].map((i) => (i.queuedAt ? 'held' : i.status));
    expect(statuses.sort()).toEqual(['analyzed', 'held']);

    await call('repos.update', { id: repo.id, patch: { settings: { paused: null } } });
    expect(svc.resumeHeld()).toBe(1);
    await settle();
    expect([byNumber(7).status, byNumber(8).status]).toEqual(['analyzed', 'analyzed']);
  });

  it('resumes held work at the next local day', async () => {
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    // A $0.01 cap runs out during the first analysis (the profile build), so the rest is held.
    await call('config.update', { patch: { budget: { dailyUsd: 0.01 } } });
    etag++;
    ghIssues.push(issue(4, new Date().toISOString()));
    await svc.pollOnce(repo.id);
    await settle();
    expect(listItems(h.db).find((i) => i.number === 4)!.status).toBe('new');
    expect(svc.resumeHeld()).toBe(0);
    const now = new Date();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 30); // DST-safe
    expect(svc.resumeHeld(tomorrow)).toBe(1);
  });

  it('fetches PR details only for PRs that changed on GitHub since they were stored', async () => {
    let details = 0;
    const withPulls: RequestFn = async (route, params) => {
      if (route !== 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return request(route, params);
      details++;
      return {
        status: 200,
        headers: {},
        data: { number: params.pull_number, draft: false, merged_at: null, head: { sha: 'abc' } },
      };
    };
    svc = makeService({ request: withPulls });
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    expect(details).toBe(0); // the first poll fetches details lazily

    ghIssues.push({ ...issue(5, new Date().toISOString()), pull_request: {} } as GhIssue);
    etag++;
    await svc.pollOnce(repo.id);
    expect(details).toBe(1);
    // Another change: #5 comes back too (the next poll re-reads a little before the last one,
    // and a catch-up re-reads whole pages), but it hasn't changed, so no second details call.
    ghIssues.push(issue(6, new Date().toISOString()));
    etag++;
    await svc.pollOnce(repo.id);
    expect(details).toBe(1);
    await settle();
  });

  it('keeps a merged PR merged when a poll re-reads it unchanged', async () => {
    // The issues API can omit merged_at; only the details call says the PR was merged.
    const withPulls: RequestFn = async (route, params) =>
      route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}'
        ? {
            status: 200,
            headers: {},
            data: {
              number: params.pull_number,
              draft: false,
              merged_at: '2026-01-02T00:00:00Z',
              head: { sha: 'abc' },
            },
          }
        : request(route, params);
    svc = makeService({ request: withPulls });
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    ghIssues.push({
      ...issue(5, new Date().toISOString(), { state: 'closed' }),
      pull_request: {},
    } as GhIssue);
    etag++;
    await svc.pollOnce(repo.id);
    const pr = () => listItems(h.db).find((i) => i.number === 5)!;
    expect(pr().state).toBe('merged');
    ghIssues.push(issue(6, new Date().toISOString())); // #5 is re-read with the same updated_at
    etag++;
    await svc.pollOnce(repo.id);
    expect(pr().state).toBe('merged');
    await settle();
  });

  it('polls no more often than the interval while a catch-up keeps lastPolledAt in the past', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    await svc.pollOnce(repo.id);
    // What a truncated (or retried) poll stores: where the catch-up got to, not the time it ran.
    setRepoPollState(h.db, repo.id, { lastPolledAt: new Date(0) });
    const now = Date.now();
    expect(svc.pollDue(getRepoRow(repo.id), now)).toBe(false);
    expect(svc.pollDue(getRepoRow(repo.id), now + 301_000)).toBe(true); // the 300 s interval
  });

  it('profile.rebuild of an up-to-date profile succeeds with the budget spent; a needed build is refused', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    expect(await call('profile.rebuild', { repoId: repo.id })).toMatchObject({
      decision: { action: 'build' },
    });
    recordEvent(h.db, { type: 'claude.run', costUsd: 5 }); // today's $5 budget is spent
    runner.mockClear();
    expect(await call('profile.rebuild', { repoId: repo.id })).toMatchObject({
      decision: { action: 'skip' },
      costUsd: 0,
    });
    await expect(call('profile.rebuild', { repoId: repo.id, force: true })).rejects.toThrow(/budget/i);
    expect(runner).not.toHaveBeenCalled();
  });

  it('backs off after poll failures instead of retrying every tick', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    ghFail = new Error('rate limited');
    const r = () => getRepoRow(repo.id);
    await svc.pollOnce(repo.id).catch(() => {});
    const now = Date.now();
    expect(svc.pollDue(r(), now)).toBe(false);
    expect(svc.pollDue(r(), now + 299_000)).toBe(false);
    expect(svc.pollDue(r(), now + 301_000)).toBe(true); // interval × 2^0
    await svc.pollOnce(repo.id).catch(() => {});
    expect(svc.pollDue(r(), Date.now() + 301_000)).toBe(false); // now interval × 2
    ghFail = null;
    await svc.pollOnce(repo.id);
    expect(svc.pollDue(r(), Date.now() + 1000)).toBe(false); // success resets backoff
  });

  it("repos.remove waits for the repo's running job and cancels its queued work", async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const [a, b] = listItems(h.db);
    let release!: () => void;
    const blocked = new Promise<void>((res) => (release = res));
    const inner = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => (await blocked, inner(o)));
    const running = call('analyze.triage', { itemId: a!.id }) as Promise<unknown>;
    const queued = call('analyze.triage', { itemId: b!.id }) as Promise<unknown>;
    running.catch(() => {});
    queued.catch(() => {});
    const removed = call('repos.remove', { id: repo.id, purge: true }) as Promise<unknown>;
    await expect(queued).rejects.toThrow(/removed/);
    expect(() => call('analyze.triage', { itemId: a!.id })).toThrow(/being removed/);
    expect(() => call('profile.rebuild', { repoId: repo.id })).toThrow(/being removed/);
    // A scheduler tick that finds the repo due meanwhile skips it instead of throwing (the
    // first tick runs inside start(); later ones run in setInterval, where a throw is uncaught).
    setRepoPollState(h.db, repo.id, { lastPolledAt: new Date(0) });
    expect(() => svc.start()).not.toThrow();
    let done = false;
    void removed.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(done).toBe(false); // still waiting for the running job
    release();
    await removed;
    expect(listItems(h.db)).toEqual([]);
  });

  it("doesn't let a slow or failing sandbox probe hold up status", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      let finish!: (a: { ok: true }) => void;
      svc = makeService({ sandboxCheck: () => new Promise((r) => (finish = r)) });
      const st = call('status');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await st).toMatchObject({ sandbox: { enabled: true, available: null } });
      finish({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(await call('status')).toMatchObject({ sandbox: { enabled: true, available: true } });
    } finally {
      vi.useRealTimers();
    }
    svc = makeService({ sandboxCheck: async () => Promise.reject(new Error('boom')) });
    expect(await call('status')).toMatchObject({
      sandbox: { enabled: true, available: false, reason: expect.stringContaining('boom') },
    });
  });

  it('reports the sandbox: on and usable, unusable with the fix (probed once), or off', async () => {
    expect(await call('status')).toMatchObject({ sandbox: { enabled: true, available: true } });
    const check = vi.fn(async () => ({
      ok: false as const,
      reason: 'socat is not installed',
      fix: 'install socat',
    }));
    svc = makeService({ sandboxCheck: check });
    const want = { enabled: true, available: false, reason: 'socat is not installed', fix: 'install socat' };
    expect(await call('status')).toMatchObject({ sandbox: want });
    expect(await call('status')).toMatchObject({ sandbox: want });
    expect(check).toHaveBeenCalledOnce(); // clients poll status: the probe is kept
    await call('config.update', { patch: { pollIntervalSec: 120 } }); // drops the kept answer
    await Promise.all([call('status'), call('status'), call('status')]);
    expect(check).toHaveBeenCalledTimes(2); // one probe, shared
    await call('config.update', { patch: { sandbox: { enabled: false } } });
    expect(await call('status')).toMatchObject({ sandbox: { enabled: false, available: null } });
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("keeps the Claude plan's usage each run reports, failed runs included", async () => {
    const limits = (used: number) => ({
      windows: [{ name: 'five_hour', usedFraction: used, resetsAt: null, status: 'allowed' }],
      status: 'allowed',
      usingOverage: false,
      observedAt: new Date().toISOString(),
    });
    expect((await call('status')) as { claudeLimits: unknown }).toMatchObject({ claudeLimits: null });
    const plain = runner.getMockImplementation()!;
    runner.mockImplementation(async (o) => ({ ...(await plain(o)), limits: limits(0.25) }));
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const [item] = listItems(h.db);
    await call('analyze.triage', { itemId: item!.id });
    expect(await call('status')).toMatchObject({ claudeLimits: { windows: [{ usedFraction: 0.25 }] } });
    // A failed run still reports usage.
    runner.mockImplementation(async () => {
      throw new ClaudeRunError('boom', 'error_during_execution', 0.01, 's', limits(0.9));
    });
    await expect(call('analyze.plan', { itemId: item!.id })).rejects.toThrow(/boom/);
    expect(await call('cost.summary')).toMatchObject({ claudeLimits: { windows: [{ usedFraction: 0.9 }] } });
  });

  it('applies a new concurrency limit immediately', async () => {
    const spy = vi.spyOn(svc.queue, 'setConcurrency');
    await call('config.update', { patch: { analysis: { concurrency: 4 } } });
    expect(spy).toHaveBeenCalledWith(4);
  });
});

describe('handlers', () => {
  it('runs user analyses through the queue and exposes CRUD + cost', async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const [item] = listItems(h.db);
    const res = (await call('analyze.plan', { itemId: item!.id })) as { cached: boolean };
    expect(res.cached).toBe(false);
    expect(((await call('analyze.plan', { itemId: item!.id })) as { cached: boolean }).cached).toBe(true);
    expect(await call('cache.clear', { itemId: item!.id })).toEqual({ deleted: 1 });
    const note = (await call('notes.add', { repoId: repo.id, body: 'be nice' })) as { id: number };
    expect(await call('notes.list', { repoId: repo.id })).toEqual([expect.objectContaining({ id: note.id })]);
    expect(await call('profile.get', { repoId: repo.id })).toMatchObject({ repoId: repo.id });
    const cost = (await call('cost.summary')) as { today: number };
    expect(cost.today).toBeCloseTo(0.02); // profile + plan
    const exported = (await call('db.export', {})) as { repos: unknown[] };
    expect(exported.repos).toHaveLength(1);
    expect(await call('status')).toMatchObject({
      version: '1.2.3',
      repos: 1,
      queue: { running: 0, pending: 0 },
    });
  });

  it('jobs.cancel stops a running plan: the run is killed, its cost counted, and the stop recorded', async () => {
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const [item] = listItems(h.db);
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    runner.mockClear();
    runner.mockImplementationOnce(
      (o) =>
        new Promise((_, rej) => {
          started();
          // As the real runner does once stopped mid-reply: counted at its cap.
          o.signal?.addEventListener('abort', () =>
            rej(new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0.3, null)),
          );
        }),
    );
    const plan = call('analyze.plan', { itemId: item!.id });
    await running;
    expect(await call('jobs.cancel', { itemId: item!.id })).toEqual({ stopped: 1 });
    await expect(plan).rejects.toThrow(/Stopped by you/);
    expect(itemEvents(h.db, item!.id, 'job.cancelled')).toHaveLength(1);
    // The job's first run (its profile build) was stopped: counted at its cap, and nothing after it started.
    expect(((await call('cost.summary')) as { today: number }).today).toBeCloseTo(0.3);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(getItem(h.db, item!.id).status).not.toBe('analyzed');
    // Nothing left to stop: says so, and records nothing.
    expect(await call('jobs.cancel', { itemId: item!.id })).toEqual({ stopped: 0 });
    expect(itemEvents(h.db, item!.id, 'job.cancelled')).toHaveLength(1);
  });

  it("announces each phase of an item's job as job.progress", async () => {
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const [item] = listItems(h.db);
    events.length = 0;
    await call('analyze.plan', { itemId: item!.id });
    const progress = events.filter(([m]) => m === 'job.progress').map(([, p]) => p);
    // `user`: the user asked for it (a client shows only its own jobs' phases).
    expect(progress).toEqual([
      { itemId: item!.id, phase: 'starting', user: true },
      { itemId: item!.id, phase: 'building the repo profile', user: true },
      { itemId: item!.id, phase: 'Claude is working', user: true },
      { itemId: item!.id, phase: 'done', user: true },
    ]);
    // queue.changed says which items run a job of the user's.
    expect(events).toContainEqual(['queue.changed', expect.objectContaining({ userItems: [item!.id] })]);
    // A job that fails, or is stopped, ends with its own last phase.
    events.length = 0;
    runner.mockRejectedValueOnce(new Error('claude is down'));
    await expect(call('analyze.triage', { itemId: item!.id, instructions: 'again' })).rejects.toThrow();
    expect(events.filter(([m]) => m === 'job.progress').at(-1)).toEqual([
      'job.progress',
      { itemId: item!.id, phase: 'failed', user: true },
    ]);
    // Background work on the item says so.
    await call('config.update', { patch: { analysis: { auto: 'plan' } } }); // opt in (ADR 0008)
    events.length = 0;
    await svc.processJob(item!.id, 'background');
    const bg = events.filter(([m]) => m === 'job.progress').map(([, p]) => p as { user: boolean });
    expect(bg.length).toBeGreaterThan(0);
    expect(bg.every((p) => p.user === false)).toBe(true);
  });

  it('a job stopped by the user ends with stopped, even when it returns', async () => {
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const [item] = listItems(h.db);
    await call('analyze.triage', { itemId: item!.id }); // the profile is built
    const real = runner.getMockImplementation()!;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    // Claude finishes just as the stop arrives: the job keeps the result and returns.
    runner.mockImplementationOnce(async (o) => {
      started();
      await new Promise((r) => o.signal?.addEventListener('abort', r));
      return real(o);
    });
    events.length = 0;
    const plan = call('analyze.plan', { itemId: item!.id });
    await running;
    await call('jobs.cancel', { itemId: item!.id });
    await plan;
    expect(events.filter(([m]) => m === 'job.progress').at(-1)).toEqual([
      'job.progress',
      { itemId: item!.id, phase: 'stopped', user: true },
    ]);
  });

  it('a progress notification that fails never fails the job', async () => {
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const [item] = listItems(h.db);
    svc.setEmitter({
      notify: (m) => {
        if (m === 'job.progress') throw new Error('the socket closed');
      },
      subscriberCount: () => 1,
    });
    await expect(call('analyze.plan', { itemId: item!.id })).resolves.toMatchObject({ cached: false });
  });

  it('jobs.cancel drops a queued plan with the same stop a running one ends with', async () => {
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const [a, b] = listItems(h.db);
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    let finish!: () => void;
    const plain = runner.getMockImplementation()!;
    runner.mockImplementationOnce(async (o) => {
      started();
      await new Promise<void>((r) => (finish = r));
      return plain(o);
    });
    const first = call('analyze.plan', { itemId: a!.id });
    await running;
    const queued = call('analyze.plan', { itemId: b!.id }); // waits behind the first in the repo
    expect(await call('jobs.cancel', { itemId: b!.id })).toEqual({ stopped: 1 });
    // A stop, as the dashboard shows it ("Last run stopped"), not an internal error.
    await expect(queued).rejects.toMatchObject({ name: 'ClaudeRunError', subtype: 'cancelled' });
    finish();
    await first;
  });

  it("passes the user's one-off instructions to triage and plan, and never merges two different requests", async () => {
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const [item] = listItems(h.db);
    await call('analyze.triage', { itemId: item!.id, instructions: 'Is it a regression?' });
    expect(runner.mock.calls.at(-1)![0].prompt).toContain('<contributor_instructions>\nIs it a regression?');
    // Asked at the same time: never one shared answer. The second is refused while the first
    // runs (one job the user asked for per item), and is its own job once that ended.
    type Planned = { analysis: { id: number; output: { instructions?: string } } };
    const first = call('analyze.plan', { itemId: item!.id, instructions: 'No new dependencies' });
    await expect(
      Promise.resolve().then(() => call('analyze.plan', { itemId: item!.id, instructions: 'Keep it small' })),
    ).rejects.toMatchObject({ name: 'ConflictError' });
    const a = (await first) as Planned;
    const b = (await call('analyze.plan', { itemId: item!.id, instructions: 'Keep it small' })) as Planned;
    expect(a!.analysis.id).not.toBe(b!.analysis.id);
    expect([a!.analysis.output.instructions, b!.analysis.output.instructions]).toEqual([
      'No new dependencies',
      'Keep it small',
    ]);
    await expect(
      call('analyze.plan', { itemId: item!.id, instructions: 'x'.repeat(4001) }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/longer than 4000 characters/),
    });
  });

  it("reviews Claude's suggested notes: accept (edited), dismiss, list by status, memory.get", async () => {
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const item = listItems(h.db).find((i) => i.repoId === repo.id)!;
    const [a, b] = addSuggestedNotes(h.db, {
      repoId: repo.id,
      itemId: item.id,
      analysisId: null,
      suggestions: [
        { scope: 'repo', body: 'Tests need NODE_ENV=test' },
        { scope: 'item', body: 'Only v2 is affected' },
      ],
    });
    expect(await call('notes.list', { repoId: repo.id })).toEqual([]); // nothing in use yet
    expect(await call('notes.list', { repoId: repo.id, status: 'suggested' })).toHaveLength(2);
    expect(((await call('items.get', { id: item.id })) as { suggestedNotes: number }).suggestedNotes).toBe(2);
    events.length = 0;
    expect(
      await call('notes.accept', { id: a!.id, body: 'Tests need NODE_ENV=test (CI too)' }),
    ).toMatchObject({
      status: 'active',
      body: 'Tests need NODE_ENV=test (CI too)',
    });
    expect(events).toContainEqual(['repo.changed', { repoId: repo.id }]); // a repo-wide note
    await call('notes.dismiss', { id: b!.id });
    expect(events).toContainEqual(['item.changed', { itemId: item.id, repoId: repo.id }]);
    await expect(async () => call('notes.dismiss', { id: b!.id })).rejects.toMatchObject({
      name: 'ConflictError',
    });
    await expect(async () => call('notes.list', { repoId: repo.id, status: 'nope' })).rejects.toMatchObject({
      name: 'ZodError',
    });
    const memory = (await call('memory.get', { repoId: repo.id })) as {
      profile: unknown;
      notes: { status: string; itemNumber: number | null }[];
    };
    expect(memory.notes.map((n) => [n.status, n.itemNumber])).toEqual([
      ['active', null],
      ['dismissed', item.number],
    ]);
  });

  it('validates and persists config updates (ignoring prototype keys)', async () => {
    const configPath = join(base, 'config.json');
    svc = makeService({ configPath });
    const next = (await call('config.update', {
      patch: JSON.parse('{"budget":{"dailyUsd":2},"__proto__":{"polluted":true}}'),
    })) as { budget: { dailyUsd: number; perRunUsd: number } };
    expect(next.budget).toEqual({ dailyUsd: 2, perRunUsd: 0.5, implementRunUsd: 1 });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).budget.dailyUsd).toBe(2);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(() => call('config.update', { patch: { pollIntervalSec: 5 } })).toThrow();
  });

  it('keeps edits made to the config file while it runs when it saves an update', async () => {
    const configPath = join(base, 'config.json');
    svc = makeService({ configPath });
    await call('config.update', { patch: { budget: { dailyUsd: 2 } } });
    const file = JSON.parse(readFileSync(configPath, 'utf8'));
    file.budget.dailyUsd = 7; // the user edits the file by hand
    writeFileSync(configPath, JSON.stringify(file));
    const next = (await call('config.update', { patch: { dashboard: { reposWidth: 36 } } })) as {
      budget: { dailyUsd: number };
    };
    expect(next.budget.dailyUsd).toBe(7);
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    expect([saved.budget.dailyUsd, saved.dashboard.reposWidth]).toEqual([7, 36]);
  });

  it("fetches an item's conversation once per GitHub update, and totals its spend", async () => {
    let fetches = 0;
    let failNext = false;
    const counting: RequestFn = async (route, params) => {
      if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') {
        fetches++;
        if (failNext) {
          failNext = false;
          throw new Error('GitHub is down');
        }
        await new Promise((r) => setTimeout(r, 10)); // let a concurrent request share this fetch
        const comment = {
          id: 9,
          body: 'Can I take this?',
          created_at: '2026-01-03T00:00:00Z',
          updated_at: '2026-01-03T00:00:00Z',
          user: { login: 'bob', type: 'User' },
          author_association: 'CONTRIBUTOR',
        };
        return { status: 200, headers: {}, data: [comment] };
      }
      return request(route, params);
    };
    svc = makeService({ request: counting });
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const item = listItems(h.db).find((i) => i.number === 1)!;

    const [a, b] = await Promise.all([
      call('items.thread', { id: item.id }),
      call('items.thread', { id: item.id }),
    ]);
    expect(a).toEqual([
      expect.objectContaining({ author: 'bob', association: 'CONTRIBUTOR', body: 'Can I take this?' }),
    ]);
    expect(b).toEqual(a);
    expect(fetches).toBe(1);
    await call('items.thread', { id: item.id });
    expect(fetches).toBe(1); // cached

    // A new comment bumps the issue's updated_at on GitHub: fetch again.
    const gh = issue(1, '2026-02-01T00:00:00Z');
    upsertItem(h.db, repo.id, normalizeIssue({ ...gh, html_url: 'u', labels: [], comments: 1 }));
    await call('items.thread', { id: item.id });
    expect(fetches).toBe(2);

    // A failure isn't cached.
    upsertItem(
      h.db,
      repo.id,
      normalizeIssue({ ...gh, updated_at: '2026-03-01T00:00:00Z', html_url: 'u', labels: [], comments: 1 }),
    );
    failNext = true;
    await expect(call('items.thread', { id: item.id })).rejects.toThrow('GitHub is down');
    await call('items.thread', { id: item.id });
    expect(fetches).toBe(4);

    // Entries expire, so a paused repo (no polls, no updated_at change) still sees new comments.
    const later = Date.now() + 5 * 60_000 + 1;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await call('items.thread', { id: item.id });
      expect(fetches).toBe(5);
      await call('items.thread', { id: item.id });
      expect(fetches).toBe(5);
    } finally {
      clock.mockRestore();
    }

    expect(() => call('items.thread', { id: 999 })).toThrow();
    expect(() => call('items.thread', { id: item.id, max: 500 })).toThrow();

    // Spend counts every recorded run for the item, including failed ones.
    recordEvent(h.db, { type: 'claude.run', repoId: repo.id, itemId: item.id, costUsd: 0.25 });
    recordEvent(h.db, { type: 'claude.run_failed', repoId: repo.id, itemId: item.id, costUsd: 0.5 });
    recordEvent(h.db, { type: 'claude.run', repoId: repo.id, costUsd: 9 }); // another item's profile
    const got = (await call('items.get', { id: item.id })) as { spentUsd: number };
    expect(got.spentUsd).toBeCloseTo(0.75);
  });

  it('links an item to the issues and PRs that mention it or that it mentions', async () => {
    ghIssues[0] = issue(1, '2026-01-01T00:00:00Z', {
      body: 'Fixes #2. See other/lib#3, other/lib#4 and `#7`.',
    });
    let timelines = 0;
    let comments = 0;
    const remote: number[] = [];
    const linking: RequestFn = async (route, params) => {
      if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/timeline') {
        timelines++;
        const source = {
          number: 9,
          title: 'Fix the crash',
          state: 'closed',
          html_url: 'https://github.com/other/app/pull/9',
          pull_request: { merged_at: '2026-01-05T00:00:00Z' },
          repository: { full_name: 'other/app' },
        };
        return {
          status: 200,
          headers: {},
          data: [{ event: 'labeled' }, { event: 'cross-referenced', source: { issue: source } }],
        };
      }
      if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') {
        comments++;
        const c = {
          id: 1,
          body: 'Related: other/lib#5, and #2 again',
          created_at: '2026-01-03T00:00:00Z',
          updated_at: '2026-01-03T00:00:00Z',
          user: { login: 'bob', type: 'User' },
          author_association: 'NONE',
        };
        return { status: 200, headers: {}, data: [c] };
      }
      if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}' && params.owner === 'other') {
        const n = params.issue_number as number;
        remote.push(n);
        if (n === 4) throw Object.assign(new Error('Not Found'), { status: 404 });
        return {
          status: 200,
          headers: {},
          data: {
            ...issue(n, '2026-01-01T00:00:00Z', { title: `Lib ${n}` }),
            html_url: `https://github.com/other/lib/issues/${n}`,
            labels: [],
            comments: 0,
          },
        };
      }
      return request(route, params);
    };
    svc = makeService({ request: linking });
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    // The item has a comment, so its thread is read for references too.
    upsertItem(h.db, repo.id, normalizeIssue({ ...ghIssues[0]!, html_url: 'u', labels: [], comments: 1 }));
    const item = listItems(h.db).find((i) => i.number === 1)!;
    await call('items.thread', { id: item.id }); // the dashboard's comments
    const links = (await call('items.links', { id: item.id })) as LinkedItem[];
    expect(
      links.map(
        (l) => `${l.kind} ${l.repo}#${l.number} ${l.relation} ${l.state}${l.merged ? ' merged' : ''}`,
      ),
    ).toEqual([
      'pr other/app#9 mentioned-in closed merged',
      'issue Octo/Repo#2 closes open', // from the local store, no request
      'issue other/lib#3 mentions open',
      'issue other/lib#5 mentions open', // from a comment
    ]); // other/lib#4 is gone; `#7` is code
    expect(links[1]!.title).toBe('Issue 2');
    expect(remote.sort()).toEqual([3, 4, 5]);
    expect(comments).toBe(1); // shared with items.thread
    await call('items.links', { id: item.id });
    expect(timelines).toBe(1); // cached
  });

  it('looks up at most five referenced items on GitHub, and does not cache a failure', async () => {
    const refs = Array.from({ length: 12 }, (_, i) => `x/y#${i + 1}`).join(' ');
    ghIssues[0] = issue(1, '2026-01-01T00:00:00Z', { body: refs });
    let fetched = 0;
    let commentReads = 0;
    let failTimeline = true;
    const many: RequestFn = async (route, params) => {
      if (route.endsWith('/comments')) commentReads++;
      if (route.endsWith('/timeline')) {
        if (failTimeline) {
          failTimeline = false;
          throw new Error('GitHub is down');
        }
        return { status: 200, headers: {}, data: [] };
      }
      if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}' && params.owner === 'x') {
        fetched++;
        const n = params.issue_number as number;
        return {
          status: 200,
          headers: {},
          data: {
            ...issue(n, '2026-01-01T00:00:00Z'),
            html_url: `https://github.com/x/y/issues/${n}`,
            labels: [],
            comments: 0,
          },
        };
      }
      return request(route, params);
    };
    svc = makeService({ request: many });
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const item = listItems(h.db).find((i) => i.number === 1)!;
    await expect(call('items.links', { id: item.id })).rejects.toThrow('GitHub is down');
    expect(fetched).toBe(0);
    const links = (await call('items.links', { id: item.id })) as LinkedItem[];
    expect(links).toHaveLength(5);
    expect(fetched).toBe(5);
    expect(commentReads).toBe(0); // an issue without comments: no thread request
  });

  it('serves repository details for the dashboard, shared and cached', async () => {
    let repoFetches = 0;
    const counting: RequestFn = async (route, params) => {
      if (route === 'GET /repos/{owner}/{repo}') {
        repoFetches++;
        return {
          status: 200,
          headers: {},
          data: {
            name: 'Repo',
            owner: { login: 'Octo' },
            default_branch: 'main',
            description: 'A tool',
            stargazers_count: 1500,
            forks_count: 20,
            open_issues_count: 3,
            html_url: 'https://github.com/Octo/Repo',
          },
        };
      }
      if (route === 'GET /repos/{owner}/{repo}/contributors')
        return { status: 200, headers: { link: '<https://x/?page=12>; rel="last"' }, data: [{}] };
      return request(route, params);
    };
    svc = makeService({ request: counting });
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    const before = repoFetches; // repos.add looked the repo up once
    const [a, b] = await Promise.all([
      call('repos.details', { id: repo.id }),
      call('repos.details', { id: repo.id }),
    ]);
    expect(a).toMatchObject({ description: 'A tool', stars: 1500, forks: 20, contributors: 12 });
    expect(b).toEqual(a);
    expect(repoFetches - before).toBe(1); // shared, then cached
    await call('repos.details', { id: repo.id });
    expect(repoFetches - before).toBe(1);
    await expect(async () => call('repos.details', { id: 999 })).rejects.toThrow('repo 999 not found');
  });

  it('does not cache a failed repository details fetch', async () => {
    let fail = true;
    const flaky: RequestFn = async (route, params) => {
      if (route === 'GET /repos/{owner}/{repo}' && params.per_page === undefined && fail && svcReady) {
        fail = false;
        throw new Error('GitHub is down');
      }
      if (route === 'GET /repos/{owner}/{repo}/contributors') return { status: 204, headers: {}, data: '' };
      if (route === 'GET /repos/{owner}/{repo}' && svcReady)
        return {
          status: 200,
          headers: {},
          data: { stargazers_count: 1, forks_count: 0, open_issues_count: 0, html_url: 'u' },
        };
      return request(route, params);
    };
    let svcReady = false;
    svc = makeService({ request: flaky });
    const repo = (await call('repos.add', { owner: 'octo', name: 'repo' })) as { id: number };
    await settle();
    svcReady = true;
    await expect(call('repos.details', { id: repo.id })).rejects.toThrow('GitHub is down');
    await expect(call('repos.details', { id: repo.id })).resolves.toMatchObject({
      stars: 1,
      contributors: null,
    });
  });

  it('reproduces a planned issue on request, checking the command itself', async () => {
    await call('repos.add', { owner: 'octo', name: 'repo' });
    await settle();
    const item = listItems(h.db).find((i) => i.number === 1)!;
    // What a client does: fetch the setup step it shows, and pin it.
    const pin = async () =>
      checksHash(
        (
          (await call('implement.checks', { itemId: item.id, purpose: 'reproduce' })) as {
            commands: { kind: string; command: string }[];
          }
        ).commands,
      );
    await expect(call('reproduce.run', { itemId: item.id, checksHash: await pin() })).rejects.toMatchObject({
      name: 'ReproduceError',
    });
    await call('analyze.plan', { itemId: item.id });
    events = [];
    const r = (await call('reproduce.run', { itemId: item.id, checksHash: await pin() })) as {
      record: { verdict: string; run: { exitCode: number } };
      cached: boolean;
    };
    expect(r.record).toMatchObject({ verdict: 'confirmed', run: { exitCode: 3 } }); // really ran
    expect(events).toContainEqual(['item.changed', { itemId: item.id, repoId: item.repoId }]);
    expect(
      ((await call('reproduce.run', { itemId: item.id, checksHash: await pin() })) as { cached: boolean })
        .cached,
    ).toBe(true);
    expect(() => call('reproduce.run', { itemId: item.id, checksHash: 'x', restart: true })).toThrow(); // strict params
    // Regression: a forced or deep request is its own job, not the other's result. At the same
    // time the second is refused (one job the user asked for per item); after it, it runs.
    const reproRuns = () => runner.mock.calls.filter(([o]) => o.schema === ReproduceOutputSchema).length;
    const before = reproRuns();
    const hash = await pin();
    const forced = call('reproduce.run', { itemId: item.id, checksHash: hash, force: true });
    await expect(
      Promise.resolve().then(() =>
        call('reproduce.run', { itemId: item.id, checksHash: hash, tier: 'deep', force: true }),
      ),
    ).rejects.toMatchObject({ name: 'ConflictError' });
    await forced;
    await call('reproduce.run', { itemId: item.id, checksHash: hash, tier: 'deep', force: true });
    expect(reproRuns()).toBe(before + 2);
    // A setup step that changed since the user confirmed it is refused, and a pin is required.
    await call('repos.update', { id: item.repoId, patch: { settings: { checks: { setup: 'npm ci' } } } });
    await expect(
      call('reproduce.run', { itemId: item.id, checksHash: hash, force: true }),
    ).rejects.toMatchObject({
      name: 'ConflictError',
    });
    expect(() => call('reproduce.run', { itemId: item.id })).toThrow();
  });

  it('maps errors over real RPC: invalid params, not found', async () => {
    const sock = join(mkdtempSync(join(tmpdir(), 'oc-s-')), 'd.sock');
    const server = new RpcServer(svc.handlers(), { daemonVersion: '1.2.3', mapError });
    await server.listen(sock);
    const c = await RpcClient.connect(sock, { client: 'test' });
    try {
      await expect(c.call('items.get', { id: 'x' })).rejects.toMatchObject({
        code: RpcErrorCode.InvalidParams,
      });
      await expect(c.call('items.get', { id: 999 })).rejects.toMatchObject({
        code: RpcErrorCode.NotFound,
        type: 'NotFoundError',
      });
      await expect(c.call('repos.list', { extra: 1 })).rejects.toMatchObject({
        code: RpcErrorCode.InvalidParams,
      });
      expect(await c.call('repos.list')).toEqual([]);
    } finally {
      c.close();
      await server.close();
    }
  });
});
