import { z } from 'zod';
import type { RequestFn } from './poller.js';
import { fetchNewest } from './thread.js';
import { GhIssueSchema, parseGitHub } from './types.js';

/** How an issue or PR relates to the one shown: it closes it, mentions it, or is mentioned there. */
export type LinkRelation = 'closes' | 'mentioned-in' | 'mentions';
/** The strongest relation wins when the same item is linked more than one way. */
const STRENGTH: Record<LinkRelation, number> = { closes: 3, 'mentioned-in': 2, mentions: 1 };

/** An issue or PR linked to another one (read-only GitHub data, never stored). */
export interface LinkedItem {
  /** `owner/name` as GitHub spells it. */
  repo: string;
  number: number;
  kind: 'issue' | 'pr';
  title: string;
  state: 'open' | 'closed';
  merged: boolean;
  url: string;
  relation: LinkRelation;
}

/** A reference written in text: `#12`, `owner/repo#12` or a github.com issue or pull URL. */
export interface ItemReference {
  owner: string;
  name: string;
  number: number;
  /** Written after a closing keyword ("Fixes #12"). */
  closes: boolean;
}

const REF =
  /(?:\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+)?(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)|(?<![\w/])([\w.-]+)\/([\w.-]+)#(\d+)|(?<![\w/#&])#(\d+))\b/gi;
/** At most this many references per text: a list of hundreds is not a link. */
const MAX_REFS = 50;

/**
 * The issue and PR references in a description or comment, in order, without duplicates, code
 * (fenced or inline), or references to the item itself (`self`).
 */
export function parseReferences(text: string, owner: string, name: string, self?: number): ItemReference[] {
  const prose = text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
  const out = new Map<string, ItemReference>();
  for (const m of prose.matchAll(REF)) {
    const o = m[2] ?? m[5] ?? owner;
    const n = m[3] ?? m[6] ?? name;
    const number = Number(m[4] ?? m[7] ?? m[8]);
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    const same = o.toLowerCase() === owner.toLowerCase() && n.toLowerCase() === name.toLowerCase();
    if (same && number === self) continue;
    const key = `${o.toLowerCase()}/${n.toLowerCase()}#${number}`;
    const closes = m[1] !== undefined;
    const had = out.get(key);
    if (had) had.closes ||= closes;
    else if (out.size < MAX_REFS)
      out.set(key, { owner: same ? owner : o, name: same ? name : n, number, closes });
  }
  return [...out.values()];
}

const SourceIssue = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  html_url: z.string(),
  pull_request: z.object({ merged_at: z.string().nullable().optional() }).optional(),
  repository: z.object({ full_name: z.string() }).optional(),
});
const CrossReference = z.object({
  event: z.literal('cross-referenced'),
  source: z.object({ issue: SourceIssue }),
});

/** `owner/name` from an issue or pull URL, for a source without its repository. */
const repoOfUrl = (url: string) =>
  /github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\//.exec(url)?.[1] ?? null;

/**
 * Issues and PRs that mentioned this one, from the newest `max` events of its GitHub timeline.
 * The timeline has many event shapes; anything that isn't a well-formed cross-reference is skipped.
 */
export async function fetchCrossReferences(
  request: RequestFn,
  owner: string,
  name: string,
  number: number,
  max = 200,
): Promise<LinkedItem[]> {
  const rows = await fetchNewest(
    request,
    'GET /repos/{owner}/{repo}/issues/{issue_number}/timeline',
    { owner, repo: name, issue_number: number },
    max,
  );
  const events = parseGitHub(z.array(z.unknown()), rows, `${owner}/${name}#${number} timeline`);
  const out: LinkedItem[] = [];
  for (const e of events) {
    const r = CrossReference.safeParse(e);
    if (!r.success) continue;
    const i = r.data.source.issue;
    const repo = i.repository?.full_name ?? repoOfUrl(i.html_url);
    if (!repo) continue;
    out.push({
      repo,
      number: i.number,
      kind: i.pull_request ? 'pr' : 'issue',
      title: i.title,
      state: i.state,
      merged: Boolean(i.pull_request?.merged_at),
      url: i.html_url,
      relation: 'mentioned-in',
    });
  }
  return out;
}

/** One referenced issue or PR, from GitHub (the issues endpoint answers for PRs too). */
export async function fetchLinkedItem(
  request: RequestFn,
  ref: ItemReference,
  relation: LinkRelation,
): Promise<LinkedItem> {
  const res = await request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
    owner: ref.owner,
    repo: ref.name,
    issue_number: ref.number,
  });
  const i = parseGitHub(GhIssueSchema, res.data, `${ref.owner}/${ref.name}#${ref.number}`);
  return {
    repo: repoOfUrl(i.html_url) ?? `${ref.owner}/${ref.name}`,
    number: i.number,
    kind: i.pull_request ? 'pr' : 'issue',
    title: i.title,
    state: i.state,
    merged: Boolean(i.pull_request?.merged_at),
    url: i.html_url,
    relation,
  };
}

/** One entry per linked item (the strongest relation wins), PRs first, then by repo and number. */
export function mergeLinks(links: readonly LinkedItem[]): LinkedItem[] {
  const by = new Map<string, LinkedItem>();
  for (const l of links) {
    const key = `${l.repo.toLowerCase()}#${l.number}`;
    const had = by.get(key);
    if (!had || STRENGTH[l.relation] > STRENGTH[had.relation]) by.set(key, l);
  }
  return [...by.values()].sort(
    (a, b) =>
      (a.kind === b.kind ? 0 : a.kind === 'pr' ? -1 : 1) ||
      a.repo.localeCompare(b.repo, undefined, { sensitivity: 'base' }) ||
      a.number - b.number,
  );
}
