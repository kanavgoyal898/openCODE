import type { DocTarget } from './uris.js';

export type Rpc = <T = unknown>(method: string, params?: unknown) => Promise<T>;

/** A document doesn't exist (yet); the FileSystemProvider maps it to FileNotFound. */
export class DocNotFoundError extends Error {
  override name = 'DocNotFoundError';
}

interface Repo {
  id: number;
}
interface Item {
  id: number;
}
interface Analysis {
  id: number;
  stage: string;
  outputMd: string | null;
}
interface Draft {
  id: number;
  itemId: number;
  body: string;
  status: string;
}

async function repoOf(rpc: Rpc, t: DocTarget): Promise<Repo> {
  const repo = await rpc<Repo | null>('repos.find', { owner: t.owner, name: t.name });
  if (!repo) throw new DocNotFoundError(`${t.owner}/${t.name} is not watched`);
  return repo;
}
async function itemOf(rpc: Rpc, t: Extract<DocTarget, { number: number }>): Promise<Item> {
  const repo = await repoOf(rpc, t);
  const item = await rpc<Item | null>('items.find', { repoId: repo.id, number: t.number });
  if (!item) throw new DocNotFoundError(`${t.owner}/${t.name}#${t.number} is not tracked`);
  return item;
}
async function latestPlan(rpc: Rpc, itemId: number): Promise<Analysis | undefined> {
  const list = await rpc<Analysis[]>('analyses.list', { itemId });
  return list.find((a) => (a.stage === 'plan' || a.stage === 'refine') && a.outputMd);
}

/** Current text of a document. */
export async function readDoc(rpc: Rpc, t: DocTarget): Promise<string> {
  switch (t.kind) {
    case 'profile': {
      const p = await rpc<{ profileMd: string } | null>('profile.get', { repoId: (await repoOf(rpc, t)).id });
      if (!p) throw new DocNotFoundError('No profile yet');
      return p.profileMd;
    }
    case 'plan': {
      const plan = await latestPlan(rpc, (await itemOf(rpc, t)).id);
      if (!plan) throw new DocNotFoundError('No plan yet');
      return plan.outputMd!;
    }
    case 'draft': {
      const item = await itemOf(rpc, t);
      const d = await rpc<Draft>('drafts.get', { id: t.draftId });
      if (d.itemId !== item.id) throw new DocNotFoundError('Draft does not belong to this item');
      return d.body;
    }
  }
}

/**
 * Save a document. Saves are user edits: the daemon marks them as such, and later automatic
 * runs never overwrite them (AGENTS.md §6.4).
 */
export async function writeDoc(rpc: Rpc, t: DocTarget, text: string): Promise<void> {
  if (!text.trim()) throw new Error('Refusing to save an empty document');
  switch (t.kind) {
    case 'profile':
      await rpc('profile.update', { repoId: (await repoOf(rpc, t)).id, profileMd: text });
      return;
    case 'plan': {
      const plan = await latestPlan(rpc, (await itemOf(rpc, t)).id);
      if (!plan) throw new DocNotFoundError('No plan yet');
      await rpc('analyses.update', { id: plan.id, outputMd: text });
      return;
    }
    case 'draft': {
      const item = await itemOf(rpc, t);
      const d = await rpc<Draft>('drafts.get', { id: t.draftId });
      if (d.itemId !== item.id) throw new DocNotFoundError('Draft does not belong to this item');
      if (d.status !== 'draft') throw new Error(`This draft is ${d.status} and can no longer be edited`);
      await rpc('drafts.update', { id: d.id, body: text });
      return;
    }
  }
}
