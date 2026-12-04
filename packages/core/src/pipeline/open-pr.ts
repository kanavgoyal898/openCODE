import { z } from 'zod';
import { draftBodyHash, hasDeceptiveChars } from '../rpc/drafts.js';
import { listDrafts, markDraftPosted, type Draft } from '../store/drafts.js';
import { ConflictError } from '../store/errors.js';
import { recordEvent } from '../store/events.js';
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
  draft: Draft;
}

const Login = z.object({ login: z.string() });
const RepoInfo = z.object({
  default_branch: z.string(),
  permissions: z.object({ push: z.boolean() }).partial().optional(),
});
const Fork = z.object({ name: z.string(), owner: Login });
const Pull = z.object({ number: z.number(), html_url: z.url() });

/** Split a PR description draft into title (first line) and body. */
export function splitPrDraft(text: string): { title: string; body: string } {
  const [first = '', ...rest] = text.trim().split('\n');
  return { title: first.replace(/^#+\s*/, '').trim(), body: rest.join('\n').trim() };
}

/**
 * Open a pull request for an item's implementation (the user's approval action, AGENTS.md §6.1):
 * fork the repo if the user can't push to it, push the implementation branch, and open the PR
 * with the approved description. Idempotent: an open PR for the same head is reused, never
 * duplicated. Every step is recorded in `events`.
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
      'The PR description contains control or text-direction characters; edit it first',
    );
  }
  const { title, body } = splitPrDraft(draft.body);
  if (!title) throw new ConflictError('The PR description needs a title on its first line');

  const me = Login.parse((await request('GET /user', {})).data).login;
  const upstream = RepoInfo.parse(
    (await request('GET /repos/{owner}/{repo}', { owner: repo.owner, repo: repo.name })).data,
  );
  const base = { repoId: repo.id, itemId: item.id };
  let target = { owner: repo.owner, name: repo.name };
  const forked = !upstream.permissions?.push;
  if (forked) {
    // Returns the existing fork if there is one.
    const fork = Fork.parse(
      (
        await request('POST /repos/{owner}/{repo}/forks', {
          owner: repo.owner,
          repo: repo.name,
          default_branch_only: true,
        })
      ).data,
    );
    target = { owner: fork.owner.login, name: fork.name };
    if (target.owner.toLowerCase() !== me.toLowerCase()) {
      throw new OpenPrError(`Expected the fork under ${me}, got ${target.owner}/${target.name}`);
    }
    recordEvent(db, { ...base, type: 'repo.forked', detail: { fork: `${target.owner}/${target.name}` } });
  }
  const head = forked ? `${target.owner}:${branch}` : branch;
  const detail = { draftId: draft.id, kind: 'pr', ref, head, commitSha };
  recordEvent(db, { ...base, type: 'pr.opening', detail });

  // A new fork takes a few seconds to become pushable.
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const mirror = deps.mirrorFor(repo);
  for (let attempt = 1; ; attempt++) {
    try {
      await mirror.push(target, commitSha, branch);
      break;
    } catch (err) {
      if (attempt >= (forked ? 6 : 1)) {
        recordEvent(db, {
          ...base,
          type: 'pr.open_failed',
          detail: { ...detail, step: 'push', message: String(err) },
        });
        throw new OpenPrError(
          `Could not push ${branch} to ${target.owner}/${target.name}: ${(err as Error).message}`,
        );
      }
      await sleep(attempt * 2000);
    }
  }

  const findOpen = async () => {
    const res = await request('GET /repos/{owner}/{repo}/pulls', {
      owner: repo.owner,
      repo: repo.name,
      state: 'open',
      head: `${target.owner}:${branch}`,
    });
    return z.array(Pull).parse(res.data)[0];
  };
  let pr = await findOpen();
  if (!pr) {
    try {
      pr = Pull.parse(
        (
          await request('POST /repos/{owner}/{repo}/pulls', {
            owner: repo.owner,
            repo: repo.name,
            title,
            body,
            head,
            base: upstream.default_branch,
            draft: input.draftPr ?? false,
            ...(forked ? { maintainer_can_modify: true } : {}),
            request: { retries: 0 },
          })
        ).data,
      );
    } catch (err) {
      // It may have been created anyway (timeout, race): look again before giving up.
      pr = await findOpen().catch(() => undefined);
      if (!pr) {
        recordEvent(db, {
          ...base,
          type: 'pr.open_failed',
          detail: { ...detail, step: 'create', message: String(err) },
        });
        throw new OpenPrError(`GitHub did not open the PR: ${(err as Error).message}`);
      }
    }
  }
  recordEvent(db, { ...base, type: 'pr.opened', detail: { ...detail, url: pr.html_url, number: pr.number } });
  const posted = markDraftPosted(db, draft.id, pr.html_url, draft.body);
  advanceItemStatus(db, item.id, ['implementing', 'approved'], 'done');
  return { url: pr.html_url, number: pr.number, head, forked, draft: posted };
}
