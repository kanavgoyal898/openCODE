import { describe, expect, it, vi } from 'vitest';
import { GitHubAuthError, resolveGitHubToken } from './client.js';

describe('resolveGitHubToken', () => {
  it('prefers GITHUB_TOKEN, then GH_TOKEN, without calling gh', async () => {
    const gh = vi.fn();
    expect(await resolveGitHubToken({ GITHUB_TOKEN: ' a ', GH_TOKEN: 'b' }, gh)).toBe('a');
    expect(await resolveGitHubToken({ GH_TOKEN: 'b' }, gh)).toBe('b');
    expect(gh).not.toHaveBeenCalled();
  });
  it('falls back to `gh auth token`', async () => {
    expect(await resolveGitHubToken({}, async () => 'gho_x\n')).toBe('gho_x');
  });
  it('throws a helpful error when nothing is available', async () => {
    const fail = async () => {
      throw new Error('gh: not logged in');
    };
    await expect(resolveGitHubToken({}, fail)).rejects.toBeInstanceOf(GitHubAuthError);
    await expect(resolveGitHubToken({}, async () => '  ')).rejects.toThrow(/gh auth login/);
  });
});
