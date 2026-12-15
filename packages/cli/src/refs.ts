/**
 * Thrown for user input the CLI can't make sense of, or a message meant for the user as is
 * (shown without a stack trace or an "Unexpected error" prefix).
 */
export class UsageError extends Error {
  override name = 'UsageError';
}

export interface RepoRef {
  owner: string;
  name: string;
}
export interface ItemRef extends RepoRef {
  number: number;
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;

function repoFrom(owner: string | undefined, name: string | undefined, input: string): RepoRef {
  const ok = (x: string | undefined): x is string => !!x && SEGMENT.test(x) && !/^\.+$/.test(x);
  if (!ok(owner) || !ok(name)) {
    throw new UsageError(`Expected a repository like "owner/name", got "${input}"`);
  }
  return { owner, name: name.replace(/\.git$/, '') };
}

/** Linear-time (a `/\/+$/` regex is polynomial on long runs of slashes). */
function trimTrailingSlashes(s: string): string {
  let end = s.trimEnd().length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
}

/** Strip an optional `https://github.com/` prefix and trailing slash. */
function stripUrl(input: string): string {
  return trimTrailingSlashes(input)
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '');
}

/** `owner/name` or a GitHub repo URL. */
export function parseRepoRef(input: string): RepoRef {
  const [owner, name, ...rest] = stripUrl(input).split('/');
  if (rest.length) throw new UsageError(`Expected a repository like "owner/name", got "${input}"`);
  return repoFrom(owner, name, input);
}

/** `owner/name#12`, `owner/name/12`, or an issue/PR URL. */
export function parseItemRef(input: string): ItemRef {
  const s = stripUrl(input);
  const m = /^([^/#\s]+)\/([^/#\s]+)(?:#|\/(?:issues\/|pull\/|pulls\/)?)(\d+)(?:[/#?].*)?$/.exec(s);
  if (!m) throw new UsageError(`Expected an issue or PR like "owner/name#12", got "${input}"`);
  const number = Number(m[3]);
  if (!Number.isSafeInteger(number) || number <= 0) throw new UsageError(`Invalid number in "${input}"`);
  return { ...repoFrom(m[1], m[2], input), number };
}

/** Either form: an item if it has a number, else a repo. */
export function parseRef(input: string): RepoRef | ItemRef {
  try {
    return parseItemRef(input);
  } catch {
    return parseRepoRef(input);
  }
}

export const isItemRef = (r: RepoRef | ItemRef): r is ItemRef => 'number' in r;
export const formatRef = (r: RepoRef | ItemRef) =>
  `${r.owner}/${r.name}${isItemRef(r) ? `#${r.number}` : ''}`;
