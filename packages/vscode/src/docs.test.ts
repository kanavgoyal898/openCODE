import { describe, expect, it, vi } from 'vitest';
import { DocNotFoundError, readDoc, writeDoc, type Rpc } from './docs.js';

function fakeRpc(over: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = {
    'repos.find': { id: 1 },
    'items.find': { id: 10 },
    'profile.get': { profileMd: '# profile' },
    'analyses.list': [
      { id: 3, stage: 'triage', outputMd: null },
      { id: 2, stage: 'plan', outputMd: '# plan' },
    ],
    'drafts.get': { id: 7, itemId: 10, body: 'hello', status: 'draft' },
    ...over,
  };
  const fn = vi.fn(async (method: string) => (method in data ? data[method] : null));
  return { rpc: fn as unknown as Rpc, fn };
}
const plan = { kind: 'plan', owner: 'o', name: 'r', number: 1 } as const;
const draft = { kind: 'draft', owner: 'o', name: 'r', number: 1, draftId: 7 } as const;

describe('documents over RPC', () => {
  it('reads profile, latest plan and drafts', async () => {
    const { rpc } = fakeRpc();
    expect(await readDoc(rpc, { kind: 'profile', owner: 'o', name: 'r' })).toBe('# profile');
    expect(await readDoc(rpc, plan)).toBe('# plan');
    expect(await readDoc(rpc, draft)).toBe('hello');
  });

  it('maps missing things to DocNotFoundError', async () => {
    await expect(readDoc(fakeRpc({ 'repos.find': null }).rpc, plan)).rejects.toBeInstanceOf(DocNotFoundError);
    await expect(readDoc(fakeRpc({ 'analyses.list': [] }).rpc, plan)).rejects.toBeInstanceOf(
      DocNotFoundError,
    );
    const other = fakeRpc({ 'drafts.get': { id: 7, itemId: 99, body: 'x', status: 'draft' } });
    await expect(readDoc(other.rpc, draft)).rejects.toBeInstanceOf(DocNotFoundError);
  });

  it('saves edits through the matching update method', async () => {
    const { rpc, fn } = fakeRpc();
    await writeDoc(rpc, plan, 'mine');
    expect(fn).toHaveBeenCalledWith('analyses.update', { id: 2, outputMd: 'mine' });
    await writeDoc(rpc, draft, 'edited');
    expect(fn).toHaveBeenCalledWith('drafts.update', { id: 7, body: 'edited' });
    await writeDoc(rpc, { kind: 'profile', owner: 'o', name: 'r' }, 'p');
    expect(fn).toHaveBeenCalledWith('profile.update', { repoId: 1, profileMd: 'p' });
  });

  it('refuses empty saves and edits to posted drafts', async () => {
    await expect(writeDoc(fakeRpc().rpc, draft, '  \n')).rejects.toThrow(/empty/);
    const posted = fakeRpc({ 'drafts.get': { id: 7, itemId: 10, body: 'x', status: 'posted' } });
    await expect(writeDoc(posted.rpc, draft, 'new')).rejects.toThrow(/posted/);
  });
});
