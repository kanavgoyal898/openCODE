import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultConfig,
  openDb,
  opencodePaths,
  ImplementOutputSchema,
  SelfReviewOutputSchema,
  ProfileOutputSchema,
  ReproduceOutputSchema,
  TriageOutputSchema,
  type DbHandle,
  type RequestFn,
  type runClaude,
  hostExecutor,
} from '@opencode/core';
import { DaemonService, mapError, RpcServer } from '@opencode/daemon';
import { vi } from 'vitest';
import { DaemonControl } from '../daemon.js';

export const issues: Record<string, unknown>[] = [
  {
    number: 1,
    title: 'Crash on start',
    state: 'open',
    updated_at: '2026-01-01T00:00:00Z',
    labels: [{ name: 'bug' }, { name: 'good first issue' }],
  },
  { number: 2, title: 'Docs typo', state: 'open', updated_at: '2026-01-02T00:00:00Z' },
  {
    number: 3,
    title: 'Bump deps',
    state: 'open',
    updated_at: '2026-01-03T00:00:00Z',
    labels: [{ name: 'dependencies' }],
    pull_request: { merged_at: null },
  },
];
export const posted: Record<string, unknown>[] = [];
/** Issue comments by issue number (tests set and clear them). */
export const threadComments: Record<number, Record<string, unknown>[]> = {};
/** Timeline events by issue number, for linked items (tests set and clear them). */
export const timelineEvents: Record<number, Record<string, unknown>[]> = {};
/** Delay before the comments of an issue come back (tests set and clear them). */
export const threadDelayMs: Record<number, number> = {};
const request: RequestFn = async (route, params) => {
  if (route === 'GET /user') return { status: 200, headers: {}, data: { login: 'me' } };
  if (route === 'POST /repos/{owner}/{repo}/forks') {
    return { status: 202, headers: {}, data: { name: 'repo', owner: { login: 'me' } } };
  }
  if (route === 'GET /repos/{owner}/{repo}/pulls') return { status: 200, headers: {}, data: [] };
  if (route === 'POST /repos/{owner}/{repo}/pulls') {
    posted.push(params);
    return { status: 201, headers: {}, data: { number: 5, html_url: 'https://github.com/octo/repo/pull/5' } };
  }
  if (route === 'POST /repos/{owner}/{repo}/issues') {
    posted.push(params);
    return {
      status: 201,
      headers: {},
      data: { number: 42, html_url: 'https://github.com/octo/repo/issues/42' },
    };
  }
  if (route.startsWith('POST ')) {
    posted.push(params);
    return {
      status: 201,
      headers: {},
      data: { html_url: 'https://github.com/octo/repo/issues/1#issuecomment-9' },
    };
  }
  if (route === 'GET /repos/{owner}/{repo}/contributors')
    return { status: 200, headers: { link: '<https://x/?per_page=1&page=7>; rel="last"' }, data: [{}] };
  if (route === 'GET /repos/{owner}/{repo}') {
    return {
      status: 200,
      headers: {},
      // Echo the requested repo in GitHub's canonical (here: lower) case, so tests can watch several.
      data: {
        name: String(params.repo).toLowerCase(),
        owner: { login: String(params.owner).toLowerCase() },
        default_branch: 'main',
        description: 'A test repository',
        stargazers_count: 1234,
        forks_count: 56,
        open_issues_count: 3,
        language: 'TypeScript',
        license: { spdx_id: 'MIT' },
        html_url: `https://github.com/${String(params.owner)}/${String(params.repo)}`,
      },
    };
  }
  const asGitHub = (i: Record<string, unknown>) => ({
    labels: [],
    ...i,
    html_url: `https://github.com/octo/repo/issues/${i.number}`,
    comments: threadComments[i.number as number]?.length ?? 0,
    user: { login: 'a', type: 'User' },
  });
  if (route === 'GET /repos/{owner}/{repo}/issues') {
    return { status: 200, headers: {}, data: issues.map(asGitHub) };
  }
  if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
    const i = issues.find((x) => x.number === params.issue_number);
    if (!i) throw Object.assign(new Error('Not Found'), { status: 404 });
    return { status: 200, headers: {}, data: asGitHub(i) };
  }
  if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') {
    const delay = threadDelayMs[params.issue_number as number];
    if (delay) await new Promise((r) => setTimeout(r, delay));
    return { status: 200, headers: {}, data: threadComments[params.issue_number as number] ?? [] };
  }
  if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/timeline')
    return { status: 200, headers: {}, data: timelineEvents[params.issue_number as number] ?? [] };
  if (route.endsWith('/comments') || route.endsWith('/reviews'))
    return { status: 200, headers: {}, data: [] };
  throw new Error(`unexpected ${route} ${JSON.stringify(params)}`);
};
/** What the fake Claude writes to README.md when it implements (restored by `startFakeDaemon`). */
export const implemented = { readme: '# r\n\nFixed.\n' };
/** What the fake Claude returns per schema; tests may change it (restored by `startFakeDaemon`). */
export const outputs = {
  selfReview: {
    verdict: 'ready',
    summary: 'Carries out the plan.',
    findings: [
      {
        severity: 'should-fix',
        path: 'README.md',
        line: 3,
        issue: 'Wording is vague',
        suggestion: 'Say what was fixed',
      },
    ],
  },
  implement: {
    summary: 'Updated the README',
    changes: [{ path: 'README.md', what: 'note' }],
    tests: { command: null, passed: null, notes: 'no tests' },
    followUps: [],
    prTitle: 'docs: note the fix',
    prBody: 'Closes #1',
  },
  reproduce: {
    reproduced: true,
    command: 'sh repro.sh',
    failureSignal: 'config is null',
    testFiles: [{ path: 'repro.sh', what: 'runs with a null config' }],
    observed: 'It fails on a null config',
    notes: '',
  },
  triage: {
    relevant: true,
    category: 'bug',
    difficulty: 'easy',
    summary: 'Startup crash',
    needsComment: true,
    reason: 'r',
  },
  profile: {
    summary: 'p',
    languages: [],
    architecture: 'a',
    modules: [],
    commands: { install: null, build: null, test: null, lint: null },
    conventions: [],
    contributing: [],
    gotchas: [],
  },
  plan: {
    summary: 'Guard the null config',
    rootCause: 'config is null',
    affectedFiles: [{ path: 'README.md', why: 'x' }],
    steps: ['Add a guard'],
    risks: [],
    testPlan: ['npm test'],
    effort: 'S',
    openQuestions: [],
    commentDraft: 'I can take this.',
    reviewDraft: null,
    suggestedNotes: [] as { scope: 'repo' | 'item'; body: string; why: string }[],
    proposedIssues: [] as { title: string; body: string; evidence: string }[],
  },
};

export interface FakeDaemon {
  base: string;
  h: DbHandle;
  server: RpcServer;
  svc: DaemonService;
  control: DaemonControl;
  runner: ReturnType<typeof vi.fn<typeof runClaude>>;
  /**
   * Send the service's notifications (`job.progress`, `item.changed`, ...) to subscribers, as
   * the real daemon does (main.ts). Off by default: most tests refresh only after their actions.
   */
  notifications(): void;
  /** Wait until the job queue is idle; throws if it is still busy after `timeoutMs`. */
  settle(timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

/** How long `settle()` waits for the job queue to go idle before failing the test. */
export const SETTLE_TIMEOUT_MS = 3000;

/**
 * A real daemon service on a real socket, with GitHub and Claude faked (AGENTS.md §5: tests never
 * call either). Clones come from a local git repo; pushes go to a local bare repo.
 */
export async function startFakeDaemon(): Promise<FakeDaemon> {
  const base = mkdtempSync(join(tmpdir(), 'oc-cli-'));
  const src = join(base, 'src');
  mkdirSync(src);
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...a], { cwd: src });
  git('init', '-q', '-b', 'main');
  git('config', 'uploadpack.allowFilter', 'true');
  writeFileSync(join(src, 'README.md'), '# r');
  git('add', '.');
  git('commit', '-qm', 'i');

  const remote = join(base, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const paths = opencodePaths(join(base, 'home'));
  const h = openDb(':memory:');
  implemented.readme = '# r\n\nFixed.\n';
  outputs.plan.commentDraft = 'I can take this.';
  outputs.plan.suggestedNotes = [];
  outputs.plan.proposedIssues = [];
  const runner = vi.fn<typeof runClaude>().mockImplementation(async (o) => {
    if (o.schema === ImplementOutputSchema) writeFileSync(join(o.cwd, 'README.md'), implemented.readme);
    if (o.schema === ReproduceOutputSchema)
      writeFileSync(join(o.cwd, 'repro.sh'), 'echo "config is null"; exit 1\n');
    return {
      sessionId: 's',
      text: '',
      data: (o.schema === ImplementOutputSchema
        ? outputs.implement
        : o.schema === SelfReviewOutputSchema
          ? outputs.selfReview
          : o.schema === ReproduceOutputSchema
            ? outputs.reproduce
            : o.schema === TriageOutputSchema
              ? outputs.triage
              : o.schema === ProfileOutputSchema
                ? outputs.profile
                : outputs.plan) as never,
      costUsd: 0.05,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
      numTurns: 1,
      durationMs: 1,
      permissionDenials: 0,
      attempts: 1,
    };
  });
  const svc = new DaemonService({
    db: h.db,
    config: defaultConfig(),
    configPath: paths.config,
    request,
    reposDir: paths.repos,
    version: '9.9.9',
    cloneUrl: () => `file://${src}`,
    pushUrl: () => remote,
    runner,
    // No real sandbox in tests: say it's available, and run the commands on the host.
    sandboxCheck: async () => ({ ok: true }),
    sandboxExec: () => hostExecutor,
  });
  const server = new RpcServer(svc.handlers(), { daemonVersion: '9.9.9', mapError });
  await server.listen(paths.socket);
  const control = new DaemonControl({ client: 'cli/test', paths });
  return {
    base,
    h,
    server,
    svc,
    control,
    runner,
    notifications: () =>
      svc.setEmitter({
        notify: (method, params) => server.notify(method, params),
        subscriberCount: () => server.subscriberCount,
      }),
    settle: async (timeoutMs = SETTLE_TIMEOUT_MS) => {
      // Fail here rather than let the test go on against a busy queue and fail somewhere
      // confusing later. Stays under vitest's default 5 s test timeout.
      const deadline = Date.now() + timeoutMs;
      while (svc.queue.stats.running || svc.queue.stats.pending) {
        if (Date.now() > deadline) {
          const { running, pending } = svc.queue.stats;
          throw new Error(
            `job queue still busy after ${timeoutMs} ms (${running} running, ${pending} pending)`,
          );
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    stop: async () => {
      await svc.stop();
      await server.close();
      h.close();
    },
  };
}
