import { describe, expect, it } from 'vitest';
import { FiltersSchema } from '../config.js';
import { applyFilters, resolveFilters } from './filters.js';
import { ghIssue } from './fixtures.js';
import { normalizeIssue } from './types.js';

const defaults = FiltersSchema.parse({});
const item = (over: Parameters<typeof ghIssue>[0]) => normalizeIssue(ghIssue(over));

describe('applyFilters', () => {
  it('passes a plain issue with defaults', () => {
    expect(applyFilters(item({ number: 1 }), defaults)).toEqual({ pass: true });
  });
  it('drops bots and draft PRs by default', () => {
    expect(applyFilters(item({ number: 1, user: { login: 'x', type: 'Bot' } }), defaults).pass).toBe(false);
    const draft = { ...item({ number: 2, pull_request: {} }), isDraft: true };
    expect(applyFilters(draft, defaults)).toEqual({ pass: false, reason: 'draft PR' });
    expect(applyFilters(draft, { ...defaults, ignoreDraftPrs: false }).pass).toBe(true);
  });
  it('respects kinds', () => {
    expect(applyFilters(item({ number: 1, pull_request: {} }), { ...defaults, kinds: ['issue'] }).pass).toBe(
      false,
    );
  });
  it('handles required and excluded labels case-insensitively', () => {
    const f = { ...defaults, labels: ['Bug'], excludeLabels: ['wontfix'] };
    expect(applyFilters(item({ number: 1, labels: ['bug'] }), f).pass).toBe(true);
    expect(applyFilters(item({ number: 2, labels: ['docs'] }), f).pass).toBe(false);
    expect(applyFilters(item({ number: 3, labels: ['bug', 'WONTFIX'] }), f)).toEqual({
      pass: false,
      reason: 'excluded label "wontfix"',
    });
  });
  it('applies keyword allow/deny lists to title and body', () => {
    const f = { ...defaults, keywordsAllow: ['crash'], keywordsDeny: ['spam'] };
    expect(applyFilters(item({ number: 1, title: 'App CRASH on start' }), f).pass).toBe(true);
    expect(applyFilters(item({ number: 2, title: 'feature idea' }), f).pass).toBe(false);
    expect(applyFilters(item({ number: 3, title: 'crash', body: 'buy spam' }), f).pass).toBe(false);
  });
});

describe('resolveFilters', () => {
  it('lets repo overrides win key by key', () => {
    const r = resolveFilters(defaults, { labels: ['good first issue'], ignoreBots: false });
    expect(r).toMatchObject({ labels: ['good first issue'], ignoreBots: false, kinds: ['issue', 'pr'] });
  });
});
