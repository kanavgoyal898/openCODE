import { z } from 'zod';
import type { Db } from '../db/client.js';
import { draftBodyHash } from '../rpc/drafts.js';
import { getDraft, markDraftPosted, type Draft } from '../store/drafts.js';
import { ConflictError } from '../store/errors.js';
import { lastDraftPostEvent, recordEvent } from '../store/events.js';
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
 * Post an approved draft to GitHub: a comment on the issue/PR, or a COMMENT review on a PR.
 * This is the only code path that writes to GitHub (AGENTS.md §6.1); it runs only for an
 * explicit user approval, and every attempt is recorded in `events`.
 *
 * Never double-posts silently: the request is not retried, and an attempt whose outcome is
 * unknown (crash, network error, 5xx) blocks later posts of the draft until `force`.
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
  const item = getItem(db, draft.itemId);
  const repo = getRepo(db, item.repoId);
  const ref = `${repo.owner}/${repo.name}#${item.number}`;
  if (draft.type === 'review' && item.kind !== 'pr') {
    throw new ConflictError(`${ref} is an issue; only pull requests can be reviewed`);
  }

  const last = lastDraftPostEvent(db, draft.id);
  // Anything but a definite rejection means GitHub may have it (posting, ambiguous failure, or
  // posted but not recorded on the draft).
  const unfinished = !!last && !(last.type === 'draft.post_failed' && last.detail.ambiguous === false);
  if (unfinished && !input.force) {
    throw new ConflictError(
      `An earlier attempt to post draft ${draft.id} did not finish, so it may already be on GitHub. ` +
        `Check ${item.htmlUrl ?? ref}; post again with force only if it is not there.`,
    );
  }

  const base = { repoId: repo.id, itemId: item.id };
  const detail = { draftId: draft.id, kind: draft.type, ref, bodyHash: input.bodyHash };
  recordEvent(db, { ...base, type: 'draft.posting', detail });

  let url: string;
  try {
    const common = { owner: repo.owner, repo: repo.name, request: { retries: 0 } };
    const res =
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
    url = PostedSchema.parse(res.data).html_url;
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

  // Log first: the post happened, whatever happens to the draft row next.
  recordEvent(db, { ...base, type: 'draft.posted', detail: { ...detail, url } });
  try {
    return { draft: markDraftPosted(db, draft.id, url, draft.body), url };
  } catch (err) {
    throw new ConflictError(`Posted to ${url}, but the draft changed meanwhile and was left as is`, {
      cause: err,
    });
  }
}
