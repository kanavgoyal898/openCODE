import { sha256 } from './util/hash.js';

/**
 * Bump when prompts or output schemas change in a way that should invalidate cached analyses.
 * (Changing it re-runs Claude for every item on next access.)
 */
export const PROMPT_VERSION = 1;

export interface CacheKeyInput {
  stage: string;
  model: string;
  item: {
    title: string;
    bodyHash: string | null;
    labels: string[];
    state: string;
    headSha: string | null;
  };
  /** Comment identity (`kind:id`) + last edit time; reactions etc. don't affect it. */
  comments: { key: string; updatedAt: string }[];
  profile: { commitSha: string; revision: number } | null;
  /** Bodies of the notes injected into the prompt. */
  notes: string[];
  /** Free-form extra input, e.g. the user's refine message. */
  extra?: string;
  /** The contributor's one-off instructions for this run (ADR 0017); absent keeps older keys. */
  instructions?: string;
}

/** Recursively sort object keys so hashing is independent of property order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

/**
 * Deterministic hash of everything that can change an analysis' result. Identical input means
 * the cached analysis is reused and Claude is not called.
 */
export function computeInputHash(input: CacheKeyInput): string {
  const normalized = {
    v: PROMPT_VERSION,
    ...input,
    item: { ...input.item, labels: [...input.item.labels].sort() },
    comments: [...input.comments].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
  return sha256(JSON.stringify(canonical(normalized)));
}
