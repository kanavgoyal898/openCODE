import { describe, expect, it } from 'vitest';
import { compareVersions, fetchLatestVersion, releasePackageUrl } from './release.js';
import { GitHubDataError } from './types.js';

const answer = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('releases', () => {
  it('compares versions by number, not text', () => {
    expect(compareVersions('3.10.0', '3.9.9')).toBe(1);
    expect(compareVersions('v3.6.0', '3.6.0')).toBe(0);
    expect(compareVersions('3.6.0', '4.0.0')).toBe(-1);
    expect(compareVersions('3.6.0', '3.6.0-dev')).toBe(0);
  });

  it('reads the latest release tag, and rejects anything else', async () => {
    expect(await fetchLatestVersion(answer(200, { tag_name: 'v3.6.0' }))).toBe('3.6.0');
    await expect(fetchLatestVersion(answer(200, { tag_name: 'latest' }))).rejects.toBeInstanceOf(
      GitHubDataError,
    );
    await expect(fetchLatestVersion(answer(404, {}))).rejects.toThrow('404');
    expect(releasePackageUrl('3.6.0')).toBe(
      'https://github.com/kanavgoyal898/openCODE/releases/download/v3.6.0/opencode-3.6.0.tgz',
    );
  });
});
