import { Octokit } from '@octokit/core';
import { retry } from '@octokit/plugin-retry';
import { throttling } from '@octokit/plugin-throttling';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { VERSION_STRING } from '../version.js';

const execFileAsync = promisify(execFile);

export class GitHubAuthError extends Error {
  override name = 'GitHubAuthError';
}

/**
 * Resolve a GitHub token at runtime: `GITHUB_TOKEN` / `GH_TOKEN`, else `gh auth token`.
 * The token is never persisted or logged (AGENTS.md §6).
 */
export async function resolveGitHubToken(
  env: NodeJS.ProcessEnv = process.env,
  runGh: () => Promise<string> = async () => (await execFileAsync('gh', ['auth', 'token'])).stdout,
): Promise<string> {
  const fromEnv = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const token = (await runGh()).trim();
    if (token) return token;
  } catch {
    // fall through to the error below
  }
  throw new GitHubAuthError('No GitHub token found. Run `gh auth login` or set GITHUB_TOKEN.');
}

const ThrottledOctokit = Octokit.plugin(retry, throttling);
export type GitHubClient = InstanceType<typeof ThrottledOctokit>;

/** Octokit with retry and rate-limit handling (retries once on primary/secondary limits). */
export function createGitHubClient(token: string): GitHubClient {
  return new ThrottledOctokit({
    auth: token,
    userAgent: `opencode/${VERSION_STRING}`,
    throttle: {
      onRateLimit: (_retryAfter, _options, _octokit, retryCount) => retryCount < 1,
      onSecondaryRateLimit: (_retryAfter, _options, _octokit, retryCount) => retryCount < 1,
    },
  });
}
