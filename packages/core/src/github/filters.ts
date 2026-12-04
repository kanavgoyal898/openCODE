import { FiltersSchema, type FilterOverrides, type Filters } from '../config.js';
import type { NormalizedItem } from './types.js';

export type FilterResult = { pass: true } | { pass: false; reason: string };

/** Merge global default filters with per-repo overrides (repo wins, key by key). */
export function resolveFilters(defaults: Filters, repoOverrides: FilterOverrides = {}): Filters {
  return FiltersSchema.parse({ ...defaults, ...repoOverrides });
}

/**
 * Free, deterministic pre-filter that runs before any Claude call.
 * Order matters only for the reported reason; all rules must pass.
 */
export function applyFilters(item: NormalizedItem, f: Filters): FilterResult {
  if (!f.kinds.includes(item.kind)) return { pass: false, reason: `kind ${item.kind} not watched` };
  if (f.ignoreBots && item.authorIsBot) return { pass: false, reason: `bot author ${item.author}` };
  if (f.ignoreDraftPrs && item.kind === 'pr' && item.isDraft) return { pass: false, reason: 'draft PR' };

  const labels = new Set(item.labels.map((l) => l.toLowerCase()));
  const excluded = f.excludeLabels.find((l) => labels.has(l.toLowerCase()));
  if (excluded) return { pass: false, reason: `excluded label "${excluded}"` };
  if (f.labels.length > 0 && !f.labels.some((l) => labels.has(l.toLowerCase()))) {
    return { pass: false, reason: `missing required label (${f.labels.join(', ')})` };
  }

  const text = `${item.title}\n${item.body}`.toLowerCase();
  const denied = f.keywordsDeny.find((k) => text.includes(k.toLowerCase()));
  if (denied) return { pass: false, reason: `denied keyword "${denied}"` };
  if (f.keywordsAllow.length > 0 && !f.keywordsAllow.some((k) => text.includes(k.toLowerCase()))) {
    return { pass: false, reason: 'no allowed keyword' };
  }
  return { pass: true };
}
