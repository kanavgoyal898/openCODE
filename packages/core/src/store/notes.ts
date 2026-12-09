import { and, asc, eq, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { alias } from 'drizzle-orm/sqlite-core';
import { analyses, events, items, notes, NOTE_STATUSES } from '../db/schema.js';

export { NOTE_STATUSES };
import { ConflictError, must } from './errors.js';
import { recordEvent } from './events.js';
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
export function listNotes(
  db: Db,
  q: { repoId: number; itemId?: number; status?: NoteStatus | 'all' },
): Note[] {
  const scope =
    q.itemId === undefined
      ? eq(notes.repoId, q.repoId)
      : and(eq(notes.repoId, q.repoId), or(isNull(notes.itemId), eq(notes.itemId, q.itemId)));
  // Only active notes by default: that is what prompts and cache keys see (ADR 0009).
  const status = q.status ?? 'active';
  const where = status === 'all' ? scope : and(scope, eq(notes.status, status));
  return db.select().from(notes).where(where).orderBy(asc(notes.id)).all();
}

export type NoteStatus = (typeof NOTE_STATUSES)[number];

/** Longest suggested note kept, and most suggestions waiting per repo. */
export const SUGGESTION_MAX_CHARS = 400;
export const SUGGESTIONS_PER_REPO = 20;

/** Whitespace-insensitive, case-insensitive form used to spot a note that already exists. */
const normalize = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Store Claude's suggested notes from a run as `suggested` (never used until the user accepts
 * them). Skips any that match an existing note in any status, so a dismissed suggestion never
 * comes back, and keeps at most `SUGGESTIONS_PER_REPO` waiting. Returns the ones stored.
 */
export function addSuggestedNotes(
  db: Db,
  input: {
    repoId: number;
    itemId: number;
    analysisId: number | null;
    suggestions: readonly { scope: 'repo' | 'item'; body: string }[];
  },
): Note[] {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const existing = t
      .select({ body: notes.body, status: notes.status })
      .from(notes)
      .where(eq(notes.repoId, input.repoId))
      .all();
    const seen = new Set(existing.map((n) => normalize(n.body)));
    // The original wording of suggestions the user accepted with edits.
    for (const e of t
      .select({ detail: events.detail })
      .from(events)
      .where(and(eq(events.repoId, input.repoId), eq(events.type, 'note.accepted')))
      .all()) {
      if (typeof e.detail.original === 'string') seen.add(normalize(e.detail.original));
    }
    let waiting = existing.filter((n) => n.status === 'suggested').length;
    const out: Note[] = [];
    for (const s of input.suggestions) {
      const body = s.body.replace(/\s+/g, ' ').trim().slice(0, SUGGESTION_MAX_CHARS);
      if (!body || seen.has(normalize(body)) || waiting >= SUGGESTIONS_PER_REPO) continue;
      seen.add(normalize(body));
      waiting++;
      out.push(
        t
          .insert(notes)
          .values({
            repoId: input.repoId,
            itemId: s.scope === 'item' ? input.itemId : null,
            body,
            status: 'suggested',
            source: 'claude',
            analysisId: input.analysisId,
          })
          .returning()
          .get(),
      );
    }
    return out;
  });
}

/** Store a run's `suggestedNotes` (at most 3 per run) for the user to review. */
export function keepSuggestions(
  db: Db,
  at: { repoId: number; itemId: number; analysisId: number },
  output: { suggestedNotes?: readonly { scope: 'repo' | 'item'; body: string }[] },
): Note[] {
  return addSuggestedNotes(db, { ...at, suggestions: (output.suggestedNotes ?? []).slice(0, 3) });
}

/** A waiting suggestion is decided with accept or dismiss, so the decision is recorded (ADR 0009). */
function refuseSuggestion(db: Db, id: number, what: 'edit' | 'delete') {
  const cur = db.select({ status: notes.status }).from(notes).where(eq(notes.id, id)).get();
  if (cur?.status === 'suggested')
    throw new ConflictError(
      `Note ${id} is a suggestion: ${what === 'edit' ? 'accept it with --edit' : 'dismiss it'} instead`,
    );
}

/** Accept a suggestion, optionally with the user's edited text: from now on it is used. */
export function acceptNote(db: Db, id: number, body?: string): Note {
  return reviewSuggestion(db, id, 'active', body);
}

/** Dismiss a suggestion: it is kept (so it isn't suggested again) but never used. */
export function dismissNote(db: Db, id: number): Note {
  return reviewSuggestion(db, id, 'dismissed');
}

/** The user's decision on a suggestion, recorded in `events` (ADR 0009). */
function reviewSuggestion(db: Db, id: number, status: 'active' | 'dismissed', body?: string): Note {
  const text = body === undefined ? undefined : Body.parse(body);
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const cur = must(t.select().from(notes).where(eq(notes.id, id)).get(), 'note', id);
    if (cur.status !== 'suggested')
      throw new ConflictError(`Note ${id} is not a suggestion waiting for review`);
    const set = { status, ...(text !== undefined ? { body: text } : {}) };
    const note = must(t.update(notes).set(set).where(eq(notes.id, id)).returning().get(), 'note', id);
    recordEvent(t, {
      type: status === 'active' ? 'note.accepted' : 'note.dismissed',
      repoId: note.repoId,
      itemId: note.itemId,
      detail: {
        noteId: id,
        analysisId: note.analysisId,
        edited: text !== undefined && text !== cur.body,
        // Claude's wording, so the same suggestion isn't offered again after an edit.
        ...(text !== undefined && text !== cur.body ? { original: cur.body } : {}),
      },
    });
    return note;
  });
}

export function updateNote(db: Db, id: number, body: string): Note {
  refuseSuggestion(db, id, 'edit');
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
  refuseSuggestion(db, id, 'delete');
  return must(db.delete(notes).where(eq(notes.id, id)).returning().get(), 'note', id);
}

/** A note with where it came from: the item it is on, and the run that suggested it. */
export interface MemoryNote extends Note {
  /** The item a note is on, or (for a repo-wide suggestion) the item whose run suggested it. */
  itemNumber: number | null;
  /** The stage of the run that suggested it (Claude's notes only). */
  fromStage: string | null;
}

/**
 * Everything a repo remembers, for review: every note in every status (oldest first), each with
 * the item it concerns and the run that suggested it. Profile details come from `getProfile`.
 */
export function repoMemory(db: Db, repoId: number): MemoryNote[] {
  getRepo(db, repoId);
  const own = alias(items, 'own_item');
  const from = alias(items, 'from_item');
  return db
    .select({ note: notes, ownNumber: own.number, fromNumber: from.number, fromStage: analyses.stage })
    .from(notes)
    .leftJoin(own, eq(own.id, notes.itemId))
    .leftJoin(analyses, eq(analyses.id, notes.analysisId))
    .leftJoin(from, eq(from.id, analyses.itemId))
    .where(eq(notes.repoId, repoId))
    .orderBy(asc(notes.id))
    .all()
    .map((r) => ({ ...r.note, itemNumber: r.ownNumber ?? r.fromNumber, fromStage: r.fromStage }));
}
