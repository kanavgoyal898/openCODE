import { describe, expect, it } from 'vitest';
import type { WireRepoDetails } from './data.js';
import { repoPanelLines } from './repo-panel.js';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const repo = { id: 1, owner: 'octo', name: 'repo', settings: {}, lastPolledAt: '2026-12-10T11:57:00Z' };
const details: WireRepoDetails = {
  description: 'A tool\u001b[2J for things',
  stars: 15_300,
  forks: 1,
  watchers: 3,
  openIssues: 9,
  language: 'TypeScript',
  license: 'MIT',
  topics: [],
  archived: false,
  pushedAt: '2026-12-08T12:00:00Z',
  htmlUrl: 'https://github.com/octo/repo',
  contributors: 42,
};
const counts = { unseen: 2, suggestedNotes: 1, byKind: { issue: { open: 7 }, pr: { open: 1 } } };
const text = (...a: Parameters<typeof repoPanelLines>) => repoPanelLines(...a).map((l) => l.text);

describe('repository details panel', () => {
  it("shows what needs the user first, then GitHub's details, then polling", () => {
    expect(text(repo, { state: 'ok', details }, counts, NOW)).toEqual([
      '2 new  ·  1 note to review',
      'A tool\\u{1b}[2J for things', // untrusted text, shown not interpreted
      '15k stars  ·  1 fork',
      '42 contributors',
      'TypeScript  ·  MIT',
      'pushed 2d ago',
      '7 issues  ·  1 PR open',
      'polled 3m ago',
    ]);
  });

  it("keeps openCODE's own lines without GitHub's details", () => {
    const paused = { ...repo, settings: { paused: true } };
    expect(text(paused, { state: 'unsupported' }, undefined, NOW)).toEqual(['polled 3m ago  ·  paused']);
    expect(text(repo, { state: 'error', message: 'rate limited' }, undefined, NOW)).toEqual([
      "Couldn't load details from GitHub.",
      'polled 3m ago',
    ]);
    const bare = {
      ...details,
      description: null,
      contributors: null,
      language: null,
      license: null,
      archived: true,
      pushedAt: null,
    };
    expect(text(repo, { state: 'ok', details: bare }, undefined, NOW)).toEqual([
      '15k stars  ·  1 fork',
      'archived',
      'polled 3m ago',
    ]);
  });
});
