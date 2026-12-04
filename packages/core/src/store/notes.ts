import { and, asc, eq, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { notes } from '../db/schema.js';
import { ConflictError, must } from './errors.js';
import { getItem } from './items.js';
import { getRepo } from './repos.js';

export type Note = typeof notes.$inferSelect;

const Body = z.string().trim().min(1).max(20_000);

export function addNote(db: Db, input: { repoId: number; itemId?: number | null; body: string }): Note {
  const body = Body.parse(input.body);
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    getRepo(t, input.repoId);
    if (input.itemId != null && getItem(t, input.itemId).repoId !== input.repoId) {
      throw new ConflictError(`Item ${input.itemId} does not belong to repo ${input.repoId}`);
    }
    return tx
      .insert(notes)
      .values({ repoId: input.repoId, itemId: input.itemId ?? null, body })
      .returning()
      .get();
  });
}

/**
 * Notes for a repo. With `itemId`, returns repo-wide notes plus that item's notes, which is the
 * set injected into the item's prompts.
 */
export function listNotes(db: Db, q: { repoId: number; itemId?: number }): Note[] {
  const scope =
    q.itemId === undefined
      ? eq(notes.repoId, q.repoId)
      : and(eq(notes.repoId, q.repoId), or(isNull(notes.itemId), eq(notes.itemId, q.itemId)));
  return db.select().from(notes).where(scope).orderBy(asc(notes.id)).all();
}

export function updateNote(db: Db, id: number, body: string): Note {
  return must(
    db
      .update(notes)
      .set({ body: Body.parse(body) })
      .where(eq(notes.id, id))
      .returning()
      .get(),
    'note',
    id,
  );
}

export function deleteNote(db: Db, id: number): Note {
  return must(db.delete(notes).where(eq(notes.id, id)).returning().get(), 'note', id);
}
