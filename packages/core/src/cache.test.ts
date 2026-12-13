import { describe, expect, it } from 'vitest';
import { computeInputHash, type CacheKeyInput } from './cache.js';

const base: CacheKeyInput = {
  stage: 'plan',
  model: 'sonnet',
  item: { title: 'Crash', bodyHash: 'b1', labels: ['bug', 'ui'], state: 'open', headSha: null },
  comments: [
    { key: 'comment:2', updatedAt: '2026-12-02T00:00:00Z' },
    { key: 'comment:1', updatedAt: '2026-12-01T00:00:00Z' },
  ],
  profile: { commitSha: 'abc', revision: 1 },
  notes: ['prefer small PRs'],
};

describe('computeInputHash', () => {
  it('is stable regardless of label/comment/key order', () => {
    const reordered: CacheKeyInput = {
      notes: base.notes,
      profile: { revision: 1, commitSha: 'abc' },
      comments: [...base.comments].reverse(),
      item: { ...base.item, labels: ['ui', 'bug'] },
      model: 'sonnet',
      stage: 'plan',
    };
    expect(computeInputHash(reordered)).toBe(computeInputHash(base));
    expect(computeInputHash(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when anything that affects the result changes', () => {
    const h = computeInputHash(base);
    const variants: CacheKeyInput[] = [
      { ...base, stage: 'triage' },
      { ...base, model: 'opus' },
      { ...base, item: { ...base.item, bodyHash: 'b2' } },
      { ...base, item: { ...base.item, headSha: 'def' } },
      { ...base, comments: [...base.comments, { key: 'review:3', updatedAt: 'x' }] },
      { ...base, comments: [{ key: 'comment:1', updatedAt: 'edited' }, base.comments[0]!] },
      { ...base, profile: { commitSha: 'abc', revision: 2 } },
      { ...base, profile: null },
      { ...base, notes: [] },
      { ...base, extra: 'make it smaller' },
    ];
    for (const v of variants) expect(computeInputHash(v)).not.toBe(h);
  });

  it("keeps every existing key without instructions, and keys a run by the contributor's instructions", () => {
    // Pinned: a key computed before instructions existed must still match, or every cache misses.
    expect(computeInputHash({ ...base, instructions: undefined })).toBe(computeInputHash(base));
    const a = computeInputHash({ ...base, instructions: 'keep it small' });
    expect(a).not.toBe(computeInputHash(base));
    expect(computeInputHash({ ...base, instructions: 'no new dependencies' })).not.toBe(a);
  });
});
