import { z } from 'zod';
import type { Db } from '../db/client.js';
import { draftBodyHash, hasDeceptiveChars } from '../rpc/drafts.js';
import { findDraft, getDraft, markDraftPosted, type Draft } from '../store/drafts.js';
import { ConflictError } from '../store/errors.js';
import { lastPostEvent, recordEvent } from '../store/events.js';
import { getItem } from '../store/items.js';
import { getRepo } from '../store/repos.js';
import type { RequestFn } from './poller.js';

/** GitHub rejected (or never confirmed) a post. */
export class PostError extends Error {
  override name = 'PostError';
  constructor(
    message: string,
    /** True when GitHub may have received it anyway (network error, 5xx). */
    readonly ambiguous: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** An earlier post for this item may already be on GitHub; pass `force` after checking. */
export class PostBlockedError extends ConflictError {
  override name = 'PostBlockedError';
}

export interface PostDraftInput {
  draftId: number;
  /** `draftBodyHash` of the text the user approved. */
  bodyHash: string;
  /** Post even though an earlier attempt may have reached GitHub. */
  force?: boolean;
}

export interface PostDraftResult {
  draft: Draft;
  url: string;
}

const PostedSchema = z.object({ html_url: z.url() });

/**
 * Whether the last post attempt of this kind on this item may have reached GitHub without being
 * recorded on a draft. Keyed by item and kind, not draft id: a re-plan can replace the draft
 * (new id) while the earlier attempt's outcome is still unknown.
 */
function unfinishedAttempt(db: Db, itemId: number, kind: Draft['type']): boolean {
  const last = lastPostEvent(db, itemId, kind);
  if (!last) return false;
  if (last.type === 'draft.post_failed') return last.detail.ambiguous !== false;
  if (last.type === 'draft.posted') {
    const id = last.detail.draftId;
    return !(typeof id === 'number' && findDraft(db, id)?.status === 'posted');
  }
  return true; // 'draft.posting' with no outcome: crashed mid-post
}

/**
 * Post an approved draft to GitHub: a comment on the issue/PR, or a COMMENT review on a PR.
 * This is the only code path that writes to GitHub (AGENTS.md §6.1); it runs only for an
 * explicit user approval, and every attempt is recorded in `events`.
 *
 * Never double-posts silently: the request is not retried, and an attempt whose outcome is
 * unknown (crash, network error, 5xx) blocks later posts on the item until `force`.
 */
export async function postDraft(db: Db, request: RequestFn, input: PostDraftInput): Promise<PostDraftResult> {
  const draft = getDraft(db, input.draftId);
  if (draft.status !== 'draft') throw new ConflictError(`Draft ${draft.id} is already ${draft.status}`);
  if (draft.type === 'pr') {
    throw new ConflictError(`Draft ${draft.id} is a pull request description; it is used when opening a PR`);
  }
  if (draftBodyHash(draft.body) !== input.bodyHash) {
    throw new ConflictError(
      `Draft ${draft.id} changed since you reviewed it; review it again before posting`,
    );
  }
  if (hasDeceptiveChars(draft.body)) {
    throw new ConflictError(
      `Draft ${draft.id} contains control or text-direction characters that could hide what it says; edit it first`,
    );
  }
  const item = getItem(db, draft.itemId);
  const repo = getRepo(db, item.repoId);
  const ref = `${repo.owner}/${repo.name}#${item.number}`;
  if (draft.type === 'review' && item.kind !== 'pr') {
    throw new ConflictError(`${ref} is an issue; only pull requests can be reviewed`);
  }
  if (!input.force && unfinishedAttempt(db, item.id, draft.type)) {
    throw new PostBlockedError(
      `An earlier attempt to post a ${draft.type} on ${ref} did not finish, so it may already be on GitHub. ` +
        `Check ${item.htmlUrl ?? ref}; post again with force only if it is not there.`,
    );
  }

  const base = { repoId: repo.id, itemId: item.id };
  const detail = { draftId: draft.id, kind: draft.type, ref, bodyHash: input.bodyHash };
  recordEvent(db, { ...base, type: 'draft.posting', detail });

  let res: Awaited<ReturnType<RequestFn>>;
  try {
    const common = { owner: repo.owner, repo: repo.name, request: { retries: 0 } };
    res =
      draft.type === 'review'
        ? await request('POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews', {
            ...common,
            pull_number: item.number,
            body: draft.body,
            event: 'COMMENT',
          })
        : await request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            ...common,
            issue_number: item.number,
            body: draft.body,
          });
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    // A 4xx is a definite rejection; anything else may have been applied.
    const ambiguous = !(typeof status === 'number' && status >= 400 && status < 500);
    const message = err instanceof Error ? err.message : String(err);
    recordEvent(db, {
      ...base,
      type: 'draft.post_failed',
      detail: { ...detail, status, ambiguous, message },
    });
    throw new PostError(
      ambiguous
        ? `Posting to ${ref} failed (${message}); it may have been posted anyway. Check GitHub before retrying.`
        : `GitHub rejected the post to ${ref}: ${message}`,
      ambiguous,
      { cause: err },
    );
  }

  // GitHub accepted it: from here on it counts as posted, whatever the response looks like.
  const parsed = PostedSchema.safeParse(res.data);
  const url = parsed.success
    ? parsed.data.html_url
    : (item.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}`);
  recordEvent(db, { ...base, type: 'draft.posted', detail: { ...detail, url } });
  try {
    return { draft: markDraftPosted(db, draft.id, url, draft.body), url };
  } catch (err) {
    throw new ConflictError(`Posted to ${url}, but the draft was edited meanwhile and was left as is`, {
      cause: err,
    });
  }
}
