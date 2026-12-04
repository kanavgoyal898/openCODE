/** Documents served under the `opencode:` scheme, editable in VS Code and saved via RPC. */
export type DocTarget =
  | { kind: 'profile'; owner: string; name: string }
  | { kind: 'plan'; owner: string; name: string; number: number }
  /** `draftKind: 'pr'` marks a PR description (it gets the Open Pull Request action). */
  | { kind: 'draft'; owner: string; name: string; number: number; draftId: number; draftKind?: 'pr' };

export const SCHEME = 'opencode';
const SEG = /^[A-Za-z0-9._-]+$/;
const seg = (s: string | undefined): s is string => !!s && SEG.test(s) && !/^\.+$/.test(s);

/** `/owner/name/profile.md`, `/owner/name/12/plan.md`, `/owner/name/12/draft-7.md`. */
export function docPath(t: DocTarget): string {
  const base = `/${t.owner}/${t.name}`;
  switch (t.kind) {
    case 'profile':
      return `${base}/profile.md`;
    case 'plan':
      return `${base}/${t.number}/plan.md`;
    case 'draft':
      return `${base}/${t.number}/draft-${t.draftId}${t.draftKind === 'pr' ? '.pr' : ''}.md`;
  }
}

export function parseDocPath(path: string): DocTarget | null {
  const parts = path.split('/').filter(Boolean);
  const [owner, name] = parts;
  if (!seg(owner) || !seg(name)) return null;
  if (parts.length === 3 && parts[2] === 'profile.md') return { kind: 'profile', owner, name };
  if (parts.length !== 4 || !/^[1-9]\d*$/.test(parts[2]!)) return null;
  const number = Number(parts[2]);
  if (parts[3] === 'plan.md') return { kind: 'plan', owner, name, number };
  const d = /^draft-([1-9]\d*)(\.pr)?\.md$/.exec(parts[3]!);
  if (!d) return null;
  return {
    kind: 'draft',
    owner,
    name,
    number,
    draftId: Number(d[1]),
    ...(d[2] ? { draftKind: 'pr' as const } : {}),
  };
}
