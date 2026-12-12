import { z } from 'zod';
import { draftBodyHash, hasDeceptiveChars } from '../rpc/drafts.js';
import { listDrafts, markDraftPosted, type Draft } from '../store/drafts.js';
import { ConflictError } from '../store/errors.js';
import { itemEvents, recordEvent } from '../store/events.js';
import { advanceItemStatus, getItem } from '../store/items.js';
import { getRepo } from '../store/repos.js';
import type { AnalysisDeps } from './analyze.js';
import { currentImplementation } from './implement.js';

/** The PR can't be opened (nothing implemented, push failed, …); the message says why. */
export class OpenPrError extends Error {
  override name = 'OpenPrError';
}

export interface OpenPrInput {
  itemId: number;
  /** `draftBodyHash` of the PR description the user approved (first line = title). */
  bodyHash: string;
  /** Open it as a draft PR. */
  draftPr?: boolean;
}

export interface OpenPrResult {
  url: string;
  number: number;
  /** `owner:branch` (fork) or `branch` (upstream). */
  head: string;
  forked: boolean;
  /** An existing open PR for this branch was updated instead of opening a new one. */
  reused: boolean;
  draft: Draft;
  /** Something the user should know although the PR is open (e.g. an edit made meanwhile). */
  warning?: string;
}

const Login = z.object({ login: z.string() });
const RepoInfo = z.object({
  default_branch: z.string(),
  permissions: z.object({ push: z.boolean() }).partial().optional(),
});
const Fork = z.object({ name: z.string(), owner: Login });
const Pull = z.object({ number: z.number(), html_url: z.url() });

/**
 * Split a PR description draft into title (first line) and body. A lone \r ends a line too, as
 * it does when the CLI and the dashboard show the draft for approval.
 */
export function splitPrDraft(text: string): { title: string; body: string } {
  const [first = '', ...rest] = text.trim().split(/\r\n?|\n/);
  return { title: first.replace(/^#+\s*/, '').trim(), body: rest.join('\n').trim() };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Open a pull request for an item's implementation (the user's approval action, AGENTS.md §6.1):
 * fork the repo if the user can't push to it, push the implementation branch (never over a
 * branch openCODE didn't push), and open the PR with the approved description. Idempotent: an
 * open PR for the same head is updated, never duplicated. Every step is recorded in `events`.
 */
export async function openPullRequest(
  deps: AnalysisDeps & { sleep?: (ms: number) => Promise<void> },
  input: OpenPrInput,
): Promise<OpenPrResult> {
  const { db, request } = deps;
  const item = getItem(db, input.itemId);
  const repo = getRepo(db, item.repoId);
  const ref = `${repo.owner}/${repo.name}#${item.number}`;
  if (item.kind === 'pr') {
    throw new OpenPrError(
      `${ref} is a pull request: its implementation builds on that PR's branch, so push it there yourself ` +
        `(\`opencode changes ${ref}\` shows the worktree).`,
    );
  }
  const cur = currentImplementation(deps, item.id);
  if (!cur?.record.commitSha) throw new OpenPrError(`Nothing to open for ${ref}: implement it first.`);
  const { commitSha, branch } = cur.record;
  const draft = listDrafts(db, { itemId: item.id, type: 'pr', status: 'draft' })[0];
  if (!draft) throw new OpenPrError(`${ref} has no PR description draft; re-run the implementation.`);
  if (draftBodyHash(draft.body) !== input.bodyHash) {
    throw new ConflictError(
      `The PR description changed since you reviewed it; review it again before opening`,
    );
  }
  if (hasDeceptiveChars(draft.body)) {
    throw new ConflictError(
      'The PR description contains control or text-direction characters, or a lone carriage return; edit it first (saving an edit removes a lone carriage return)',
    );
  }
  const { title, body } = splitPrDraft(draft.body);
  if (!title) throw new ConflictError('The PR description needs a title on its first line');

  const base = { repoId: repo.id, itemId: item.id };
  const detail: Record<string, unknown> = { draftId: draft.id, kind: 'pr', ref, commitSha };
  const fail = (step: string, err: unknown): never => {
    recordEvent(db, { ...base, type: 'pr.open_failed', detail: { ...detail, step, message: message(err) } });
    if (err instanceof OpenPrError || err instanceof ConflictError) throw err;
    throw new OpenPrError(`Opening the PR for ${ref} failed while ${step}: ${message(err)}`, { cause: err });
  };

  // 1. Where to push: upstream if the user may, else their fork.
  let target = { owner: repo.owner, name: repo.name };
  let forked: boolean;
  let defaultBranch: string;
  try {
    const me = Login.parse((await request('GET /user', {})).data).login;
    const upstream = RepoInfo.parse(
      (await request('GET /repos/{owner}/{repo}', { owner: repo.owner, repo: repo.name })).data,
    );
    defaultBranch = upstream.default_branch;
    forked = !upstream.permissions?.push;
    if (forked) {
      const res = await request('POST /repos/{owner}/{repo}/forks', {
        owner: repo.owner,
        repo: repo.name,
        default_branch_only: true,
      });
      const fork = Fork.parse(res.data); // the existing fork, if there is one
      target = { owner: fork.owner.login, name: fork.name };
      if (target.owner.toLowerCase() !== me.toLowerCase()) {
        throw new OpenPrError(`Expected the fork under ${me}, got ${target.owner}/${target.name}`);
      }
      recordEvent(db, { ...base, type: 'repo.forked', detail: { fork: `${target.owner}/${target.name}` } });
    }
  } catch (err) {
    return fail('finding where to push', err);
  }
  const head = forked ? `${target.owner}:${branch}` : branch;
  detail.head = head;
  recordEvent(db, { ...base, type: 'pr.opening', detail });

  // 2. Push, never over someone else's branch: the remote tip must be absent or one we pushed.
  const mirror = deps.mirrorFor(repo);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const ours = new Set(
    itemEvents(db, item.id, 'pr.pushed')
      .filter((e) => e.detail.head === head)
      .map((e) => e.detail.commitSha),
  );
  for (let attempt = 1; ; attempt++) {
    try {
      const remoteTip = await mirror.remoteBranchSha(target, branch);
      if (remoteTip && remoteTip !== commitSha && !ours.has(remoteTip)) {
        throw new OpenPrError(
          `${target.owner}/${target.name} already has a branch ${branch} that openCODE didn't push; ` +
            `it was left untouched. Delete or rename it on GitHub, then try again.`,
        );
      }
      if (remoteTip !== commitSha) await mirror.push(target, commitSha, branch, remoteTip);
      recordEvent(db, { ...base, type: 'pr.pushed', detail: { head, commitSha } });
      break;
    } catch (err) {
      // A new fork takes a few seconds to become pushable.
      if (err instanceof OpenPrError || attempt >= (forked ? 6 : 1)) return fail('pushing', err);
      await sleep(attempt * 2000);
    }
  }

  // 3. Open the PR, or update the open one for this branch to the approved text.
  let pr: z.infer<typeof Pull> | undefined;
  let reused = false;
  const findOpen = async () =>
    z.array(Pull).parse(
      (
        await request('GET /repos/{owner}/{repo}/pulls', {
          owner: repo.owner,
          repo: repo.name,
          state: 'open',
          head: `${target.owner}:${branch}`,
        })
      ).data,
    )[0];
  try {
    pr = await findOpen();
    if (pr) {
      reused = true;
      await request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner: repo.owner,
        repo: repo.name,
        pull_number: pr.number,
        title,
        body,
      });
    } else {
      try {
        pr = Pull.parse(
          (
            await request('POST /repos/{owner}/{repo}/pulls', {
              owner: repo.owner,
              repo: repo.name,
              title,
              body,
              head,
              base: defaultBranch,
              draft: input.draftPr ?? false,
              ...(forked ? { maintainer_can_modify: true } : {}),
              request: { retries: 0 },
            })
          ).data,
        );
      } catch (err) {
        // It may have been created anyway (timeout, race): look again before giving up.
        pr = await findOpen().catch(() => undefined);
        if (!pr) throw new OpenPrError(`GitHub did not open the PR: ${message(err)}`, { cause: err });
      }
    }
  } catch (err) {
    return fail('opening the PR', err);
  }

  // 4. Record. The PR exists now, so this must not fail on a later edit of the draft.
  recordEvent(db, {
    ...base,
    type: 'pr.opened',
    detail: { ...detail, url: pr.html_url, number: pr.number, reused },
  });
  advanceItemStatus(db, item.id, ['implementing', 'approved'], 'done');
  let posted = draft;
  let warning: string | undefined;
  try {
    posted = markDraftPosted(db, draft.id, pr.html_url, draft.body);
  } catch {
    warning =
      'The PR description was edited while the PR was being opened; GitHub has the version you approved.';
  }
  return { url: pr.html_url, number: pr.number, head, forked, reused, draft: posted, warning };
}
