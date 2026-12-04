import { describe, expect, it } from 'vitest';
import { docPath, parseDocPath, type DocTarget } from './uris.js';

describe('opencode: document paths', () => {
  const cases: DocTarget[] = [
    { kind: 'profile', owner: 'octo', name: 'repo' },
    { kind: 'plan', owner: 'octo', name: 'repo.js', number: 12 },
    { kind: 'draft', owner: 'o-1', name: 'r_2', number: 3, draftId: 7 },
    { kind: 'draft', owner: 'o', name: 'r', number: 3, draftId: 8, draftKind: 'pr' },
  ];
  it.each(cases)('round-trips %o', (t) => expect(parseDocPath(docPath(t))).toEqual(t));

  it.each([
    '/octo/profile.md',
    '/../repo/profile.md',
    '/octo/../profile.md',
    '/octo/repo/0/plan.md',
    '/octo/repo/01/plan.md',
    '/octo/repo/1/draft-0.md',
    '/octo/repo/1/draft-x.md',
    '/octo/repo/1/other.md',
    '/octo/repo/1/draft-2.prx.md',
    '/octo/repo/1/plan.md/extra',
    '/oc to/repo/profile.md',
  ])('rejects %s', (p) => expect(parseDocPath(p)).toBeNull());
});
