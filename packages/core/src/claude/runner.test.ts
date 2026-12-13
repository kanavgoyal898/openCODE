import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  toCliJsonSchema,
  ClaudeStreamReader,
  buildClaudeArgs,
  checkClaudeCli,
  ClaudeCliError,
  ClaudeRunError,
  runClaude,
  implementRunEnv,
  MIN_CLAUDE_SANDBOX_VERSION,
} from './runner.js';
import { sandboxPolicy } from '../sandbox/policy.js';

const dir = mkdtempSync(join(tmpdir(), 'opencode-claude-'));

/**
 * Fake `claude` binary. Behaviour is chosen by FAKE_MODE; it echoes what it received
 * (argv, stdin, whether GITHUB_TOKEN leaked) back in `result` so tests can assert on it.
 */
const fake = join(dir, 'claude');
writeFileSync(
  fake,
  `#!/usr/bin/env node
if (process.env.FAKE_MODE === 'early-exit') process.exit(3); // never reads stdin
let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  const argv = process.argv.slice(2);
  const mode = process.env.FAKE_MODE;
  const resumed = argv.includes('--resume');
  if (argv[0] === '--version') { console.log(process.env.FAKE_VERSION || '2.1.336 (Claude Code)'); return; }
  if (mode === 'garbage') { console.error('boom'); process.exit(1); }
  // Starts a session, then fails before any model call (e.g. not logged in).
  // Starts a session, then dies from a signal mid-reply (an OOM kill, an external SIGKILL).
  if (mode === 'init-then-killed') { console.log(JSON.stringify({ type: 'system', subtype: 'init' })); setTimeout(() => process.kill(process.pid, 'SIGKILL'), 20); return; }
  // Starts a session, then exits as a CLI does when it handles Ctrl-C (130) mid-reply.
  if (mode === 'init-then-interrupted') { console.log(JSON.stringify({ type: 'system', subtype: 'init' })); setTimeout(() => process.exit(130), 20); return; }
  // Starts a session, then the first model reply takes longer than the timeout.
  if (mode === 'init-then-hang') { console.log(JSON.stringify({ type: 'system', subtype: 'init' })); setTimeout(() => {}, 60000); return; }
  if (mode === 'init-then-fail') { console.log(JSON.stringify({ type: 'system', subtype: 'init' })); console.error('not logged in'); process.exit(1); }
  if (mode === 'hang') { setTimeout(() => {}, 60000); return; }
  // Dies or hangs after streaming part of the transcript.
  if (mode === 'stream-then-hang' || mode === 'stream-then-crash') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
    console.log(JSON.stringify({ type: 'assistant', message: { content: [] } }));
    if (mode === 'stream-then-hang') { setTimeout(() => {}, 60000); return; }
    console.error('auth expired'); process.exit(2);
  }
  const env = {
    type: 'result', subtype: 'success', is_error: false, session_id: resumed ? 'sess-2' : 'sess-1',
    total_cost_usd: 0.01, num_turns: 1, duration_ms: 5,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
    result: JSON.stringify({ argv, input, token: process.env.GITHUB_TOKEN ?? null }),
  };
  if (mode === 'structured') env.structured_output = { ok: true, n: 3 };
  if (mode === 'bad-then-good') env.structured_output = resumed ? { ok: true, n: 1 } : { ok: 'nope' };
  if (mode === 'always-bad') env.structured_output = { ok: 'nope' };
  if (mode === 'error') { env.is_error = true; env.subtype = 'error_max_budget_usd'; }
  // Done (its result written), still exiting when stopped.
  if (mode === 'result-then-linger') {
    console.log(JSON.stringify(env)); setTimeout(() => process.exit(0), 4000); return;
  }
  // Writes an error result when SIGTERM ends it (a stop), as the real CLI may.
  if (mode === 'result-on-term') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
    process.on('SIGTERM', () => {
      env.is_error = true; env.subtype = 'error_during_execution'; env.total_cost_usd = 0.02;
      console.log(JSON.stringify(env)); process.exit(1);
    });
    setTimeout(() => {}, 60000); return;
  }
  console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
  if (process.env.FAKE_LIMITS) console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: JSON.parse(process.env.FAKE_LIMITS) }));
  console.log(JSON.stringify({ type: 'assistant', message: { content: [] } }));
  // The real CLI doesn't print \`type\` first in the result line.
  const { type, ...rest } = env;
  console.log(JSON.stringify({ ...rest, type }));
});
`,
);
chmodSync(fake, 0o755);

const Out = z.object({ ok: z.boolean(), n: z.number().int() });
const base = { prompt: 'hello', cwd: dir, model: 'haiku', claudeBin: fake };
const withMode = (mode: string, extra: NodeJS.ProcessEnv = {}) => ({
  ...process.env,
  FAKE_MODE: mode,
  ...extra,
});

describe('implementRunEnv', () => {
  it('leaves no way to reach GitHub: no tokens, no ssh agent, no git credential config', () => {
    const env = implementRunEnv(
      { PATH: '/bin', GITHUB_TOKEN: 't', GH_TOKEN: 't', SSH_AUTH_SOCK: '/s', GIT_ASKPASS: 'x' },
      '/tmp/empty',
    );
    for (const k of ['GITHUB_TOKEN', 'GH_TOKEN', 'SSH_AUTH_SOCK']) expect(env[k]).toBeUndefined();
    expect(env).toMatchObject({
      PATH: '/bin',
      GH_CONFIG_DIR: '/tmp/empty',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ASKPASS: 'false', // a credential prompt fails instead of asking
    });
  });
});

describe('buildClaudeArgs', () => {
  it('builds a restricted, read-only analysis invocation', () => {
    const args = buildClaudeArgs({
      model: 'sonnet',
      resumeSessionId: 's',
      maxBudgetUsd: 0.5,
      jsonSchema: { a: 1 },
    });
    expect(args.slice(0, 8)).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'sonnet',
      '--restricted',
      '--strict-mcp-config',
    ]);
    expect(args).toEqual(
      expect.arrayContaining(['--resume', 's', '--max-budget-usd', '0.5', '--json-schema', '{"a":1}']),
    );
    // No Bash at all: git's own flags can write (`--output`) or read (`--no-index`, `blame
    // --contents`) outside the worktree, and Bash rules can't stop that (ADR 0016).
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    const allowed = args[args.indexOf('--allowedTools') + 1]!;
    expect(allowed).toBe('Read,Grep,Glob');
    expect(args[args.indexOf('--disallowedTools') + 1]!.split(',')).toContain('Bash');
    expect(args[args.indexOf('--disallowedTools') + 1]).toMatch(/Edit.*Write/);
    expect(args.at(-2)).toBe('--disallowedTools'); // variadic flags come last
  });
});

describe('toCliJsonSchema', () => {
  it('omits the $schema meta reference the CLI rejects', () => {
    const js = toCliJsonSchema(Out) as Record<string, unknown>;
    expect(js).not.toHaveProperty('$schema');
    expect(js).toMatchObject({ type: 'object', required: ['ok', 'n'] });
  });
});

describe('runClaude', () => {
  it('sends the prompt on stdin, scrubs GitHub tokens and reports usage', async () => {
    const r = await runClaude({ ...base, env: withMode('plain', { GITHUB_TOKEN: 'secret' }) });
    const echoed = JSON.parse(r.text);
    expect(echoed.input).toBe('hello');
    expect(echoed.token).toBeNull();
    expect(r).toMatchObject({ sessionId: 'sess-1', costUsd: 0.01, attempts: 1, data: undefined });
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheCreationTokens: 0 });
  });

  it("reads the plan's usage from the stream, on success and on failure", async () => {
    const info = JSON.stringify({
      status: 'allowed',
      unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1796812200, status: 'allowed' } },
    });
    const r = await runClaude({ ...base, env: withMode('plain', { FAKE_LIMITS: info }) });
    expect(r.limits?.windows).toEqual([
      { name: 'five_hour', usedFraction: 0.25, resetsAt: '2026-12-09T10:30:00.000Z', status: 'allowed' },
    ]);
    const err = await runClaude({ ...base, env: withMode('error', { FAKE_LIMITS: info }) }).catch((e) => e);
    expect(err.limits?.windows[0]?.usedFraction).toBe(0.25);
    // Without the event (API-key billing), there is none.
    expect((await runClaude({ ...base, env: withMode('plain') })).limits).toBeUndefined();
  });

  it('validates structured output against the schema', async () => {
    const r = await runClaude({ ...base, schema: Out, env: withMode('structured') });
    expect(r.data).toEqual({ ok: true, n: 3 });
    const argv: string[] = JSON.parse(r.text).argv;
    expect(JSON.parse(argv[argv.indexOf('--json-schema') + 1]!)).toMatchObject({ type: 'object' });
  });

  it('repairs a schema mismatch once via --resume and sums the cost', async () => {
    const r = await runClaude({ ...base, schema: Out, env: withMode('bad-then-good') });
    expect(r).toMatchObject({ data: { ok: true, n: 1 }, attempts: 2, sessionId: 'sess-2', costUsd: 0.02 });
    const echoed = JSON.parse(r.text);
    expect(echoed.argv).toContain('sess-1');
    expect(echoed.input).toMatch(/did not match the required JSON schema/);
  });

  it('gives the repair only what is left of the run cap, and skips it when too little is left', async () => {
    const r = await runClaude({ ...base, schema: Out, maxBudgetUsd: 0.05, env: withMode('bad-then-good') });
    const argv: string[] = JSON.parse(r.text).argv;
    expect(argv[argv.indexOf('--max-budget-usd') + 1]).toBe('0.04'); // 0.05 cap - 0.01 spent

    const err = await runClaude({
      ...base,
      schema: Out,
      maxBudgetUsd: 0.015,
      env: withMode('always-bad'),
    }).catch((e) => e);
    expect(err).toMatchObject({ subtype: 'schema_mismatch', costUsd: 0.01, sessionId: 'sess-1' });
  });

  it('gives up after one repair, carrying the spent cost', async () => {
    const err = await runClaude({ ...base, schema: Out, env: withMode('always-bad') }).catch((e) => e);
    expect(err).toBeInstanceOf(ClaudeRunError);
    expect(err).toMatchObject({ subtype: 'schema_mismatch', costUsd: 0.02, sessionId: 'sess-2' });
  });

  it('surfaces CLI-reported errors with their cost', async () => {
    const err = await runClaude({ ...base, env: withMode('error') }).catch((e) => e);
    expect(err).toMatchObject({ name: 'ClaudeRunError', subtype: 'error_max_budget_usd', costUsd: 0.01 });
  });

  it('survives a child that exits without reading a large prompt (EPIPE)', async () => {
    const err = await runClaude({
      ...base,
      prompt: 'x'.repeat(1024 * 1024),
      env: withMode('early-exit'),
    }).catch((e) => e);
    expect(err).toMatchObject({ name: 'ClaudeRunError', subtype: 'no_output' });
  });

  it('reports a timeout or a crash after part of the transcript as such', async () => {
    await expect(
      runClaude({ ...base, env: withMode('stream-then-hang'), timeoutMs: 300 }),
    ).rejects.toMatchObject({ subtype: 'timeout', message: 'Claude run timed out' });
    await expect(runClaude({ ...base, env: withMode('stream-then-crash') })).rejects.toMatchObject({
      subtype: 'no_output',
      message: expect.stringMatching(/exit 2.*auth expired/),
    });
  });

  it('counts a run that called the model but left no result (cost unknown) at its cap', async () => {
    // Claude was answering (assistant lines streamed), so money may have been spent.
    const spent = [
      { env: withMode('stream-then-hang'), timeoutMs: 300 }, // timed out
      { env: withMode('stream-then-crash') }, // crashed
      { env: withMode('init-then-hang'), timeoutMs: 300 }, // killed during its first model reply
      { env: withMode('init-then-killed') }, // died from a signal mid-reply
      { env: withMode('init-then-interrupted') }, // handled Ctrl-C mid-reply, exit 130
      { env: withMode('init-then-fail') }, // ended by itself after the session started
    ];
    for (const r of spent) {
      const err = await runClaude({ ...base, ...r, maxBudgetUsd: 0.3 }).catch((e) => e);
      expect(err).toMatchObject({ name: 'ClaudeRunError', costUsd: 0.3 });
    }
    // Never started a session (a rejected flag, nothing on stdout): nothing was spent, and
    // counting the cap would let a CLI that can't start use up the daily budget.
    for (const mode of ['garbage', 'early-exit']) {
      const err = await runClaude({ ...base, env: withMode(mode), maxBudgetUsd: 0.3 }).catch((e) => e);
      expect(err).toMatchObject({ name: 'ClaudeRunError', costUsd: 0 });
    }
  });

  it('stops when the signal aborts: killed mid-reply counts at its cap, never started counts 0', async () => {
    // Stopped by the user while Claude was answering: may have spent, so it counts at the cap.
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 1000); // after the fake CLI started, even on a slow machine
    const t0 = Date.now();
    const err = await runClaude({
      ...base,
      env: withMode('stream-then-hang'),
      maxBudgetUsd: 0.3,
      signal: ctl.signal,
    }).catch((e) => e);
    expect(err).toMatchObject({ name: 'ClaudeRunError', subtype: 'cancelled', costUsd: 0.3 });
    expect(err.message).toMatch(/stopped/i);
    expect(Date.now() - t0).toBeLessThan(6000); // killed, not left to the 15-minute timeout
    // The CLI wrote an error result as it was stopped: still reported as a stop, at its real cost.
    const ctl2 = new AbortController();
    setTimeout(() => ctl2.abort(), 1000);
    const withResult = await runClaude({
      ...base,
      env: withMode('result-on-term'),
      signal: ctl2.signal,
    }).catch((e) => e);
    expect(withResult).toMatchObject({
      subtype: 'cancelled',
      costUsd: 0.02,
      message: expect.stringMatching(/Stopped by you/),
    });
    // Its successful result was already in when the stop came: kept, at its real cost.
    const ctl3 = new AbortController();
    setTimeout(() => ctl3.abort(), 1000);
    const done = await runClaude({ ...base, env: withMode('result-then-linger'), signal: ctl3.signal });
    expect(done).toMatchObject({ costUsd: 0.01 });
    // Already stopped: no process is started, nothing is spent.
    const before = await runClaude({ ...base, signal: AbortSignal.abort() }).catch((e) => e);
    expect(before).toMatchObject({ name: 'ClaudeRunError', subtype: 'cancelled', costUsd: 0 });
  }, 15_000);

  it('fails clearly on non-JSON output, timeouts and a missing binary', async () => {
    await expect(runClaude({ ...base, env: withMode('garbage') })).rejects.toMatchObject({
      subtype: 'no_output',
    });
    await expect(runClaude({ ...base, env: withMode('hang'), timeoutMs: 300 })).rejects.toMatchObject({
      subtype: 'timeout',
    });
    await expect(runClaude({ ...base, claudeBin: join(dir, 'nope') })).rejects.toBeInstanceOf(ClaudeCliError);
  });
});

describe('runClaude with a sandbox', () => {
  const policy = () =>
    sandboxPolicy(
      { allowedDomains: ['registry.npmjs.org'] },
      {
        worktree: dir,
        repoRoot: join(dir, 'repo'),
        tmpDir: join(dir, 'run-tmp'),
        home: join(dir, 'home'),
        opencodeHome: join(dir, 'oc'),
      },
    );
  afterEach(() => {
    delete process.env.FAKE_VERSION;
  });

  it('refuses a Claude Code too old to honour the sandbox settings, before running', async () => {
    process.env.FAKE_VERSION = '2.1.336 (Claude Code)';
    await expect(
      runClaude({ ...base, mode: 'implement', sandbox: policy(), env: withMode('ok') }),
    ).rejects.toThrow(/too old/);
  });

  it('passes the settings and creates the cache and temp folders it points the run at', async () => {
    process.env.FAKE_VERSION = `${MIN_CLAUDE_SANDBOX_VERSION.join('.')} (Claude Code)`;
    const p = policy();
    const r = await runClaude({ ...base, mode: 'implement', sandbox: p, env: withMode('ok') });
    const { argv } = JSON.parse(r.text) as { argv: string[] };
    expect(argv).toContain('--settings');
    expect(existsSync(p.cacheDir)).toBe(true);
    expect(existsSync(p.tmpDir)).toBe(true);
  });
});

describe('checkClaudeCli', () => {
  it('accepts supported versions and rejects old or missing CLIs', async () => {
    process.env.FAKE_VERSION = '2.1.336 (Claude Code)';
    expect(await checkClaudeCli(fake)).toBe('2.1.336');
    process.env.FAKE_VERSION = '2.0.9 (Claude Code)';
    await expect(checkClaudeCli(fake)).rejects.toThrow(/too old/);
    delete process.env.FAKE_VERSION;
    await expect(checkClaudeCli(join(dir, 'nope'))).rejects.toThrow(/not found/);
  });
});

describe('ClaudeStreamReader', () => {
  const envelope = JSON.stringify({ duration_ms: 1, type: 'result', subtype: 'success', result: 'ok' });
  const usage = JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.5 } } },
  });

  it('keeps the envelope and the usage however the stream is chunked, dropping the transcript', () => {
    const big = JSON.stringify({ type: 'assistant', message: { text: 'x'.repeat(100_000) } });
    const stream =
      [JSON.stringify({ type: 'system', subtype: 'init' }), big, usage, envelope].join('\n') + '\n';
    for (const size of [1, 7, 47, 48, 49, 4096, stream.length]) {
      const r = new ClaudeStreamReader();
      for (let i = 0; i < stream.length; i += size) r.push(stream.slice(i, i + size));
      r.end();
      expect(r.resultLine).toBe(envelope);
      expect(r.limits?.windows[0]?.usedFraction).toBe(0.5);
      expect(r.tooLarge).toBe(false);
    }
  });

  it("finds the paths Claude's file tools wrote, however the stream is chunked", () => {
    const call = (name: string, input: object, extra: object = {}) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 't', name, ...extra, input }] },
      });
    const stream =
      [
        call('Read', { file_path: '/wt/read-only.ts' }),
        call('Write', { file_path: '/wt/vendor/new "quoted".js', content: 'x'.repeat(200_000) }),
        call('Edit', { file_path: '/wt/src/a.ts', old_string: 'a', new_string: 'b' }),
        call('NotebookEdit', { notebook_path: '/wt/n.ipynb', new_source: '' }),
        // The path after a long content, and a field between the name and the input.
        call('Write', { content: 'y'.repeat(10_000), file_path: '/wt/late.js' }), // past the scan window
        call('MultiEdit', { edits: [], file_path: '/wt/multi.ts' }, { caller: { type: 'direct' } }),
        JSON.stringify({
          type: 'user',
          message: { content: '"name":"Write","input":{"file_path":"/not/a/call"' },
        }),
        envelope,
      ].join('\n') + '\n';
    for (const size of [1, 5, 47, 4096, stream.length]) {
      const r = new ClaudeStreamReader();
      for (let i = 0; i < stream.length; i += size) r.push(stream.slice(i, i + size));
      r.end();
      expect([...r.filesWritten].sort()).toEqual([
        '/wt/late.js',
        '/wt/multi.ts',
        '/wt/n.ipynb',
        '/wt/src/a.ts',
        '/wt/vendor/new "quoted".js',
      ]);
      expect(r.resultLine).toBe(envelope);
    }
  });

  it("leaves out a file call that failed, and keeps any call it can't be sure of", () => {
    const tool = (id: string | undefined, name: string, path: string) =>
      id === undefined
        ? { type: 'tool_use', name, input: { file_path: path }, id: 'late' } // the id after the input
        : { type: 'tool_use', id, name, input: { file_path: path } };
    const said = (...blocks: object[]) =>
      JSON.stringify({ type: 'assistant', message: { id: 'msg_1', content: blocks } });
    // Claude Code writes a result's keys in more than one order.
    const failed = (id: string) => ({
      type: 'tool_result',
      content: '<tool_use_error>String not found in file. Failed to apply edit.</tool_use_error>',
      is_error: true,
      tool_use_id: id,
    });
    const results = (...blocks: object[]) => JSON.stringify({ type: 'user', message: { content: blocks } });
    const stream =
      [
        said(tool('e1', 'Edit', '/wt/failed.ts')),
        results(failed('e1')),
        said(tool('w1', 'Write', '/wt/ok.ts')),
        results({ tool_use_id: 'w1', type: 'tool_result', content: 'done', is_error: false }),
        said(tool('t1', 'Edit', '/wt/twice.ts')),
        results(failed('t1')),
        said(tool('t2', 'Edit', '/wt/twice.ts')), // no result: the run stopped during the call
        // A call whose id comes after its input can't be paired: kept, never given the one before.
        said(tool('e2', 'Edit', '/wt/e2.ts'), tool(undefined, 'Write', '/wt/unordered.ts')),
        results(failed('e2'), failed('late')),
        // Nor is the id of a block that ended with its id given to the next block.
        said(
          { type: 'tool_use', name: 'Edit', input: { file_path: '/wt/late.ts' }, id: 'late2' },
          { name: 'Write', input: { file_path: '/wt/after-late.ts' }, type: 'tool_use', id: 'own' },
        ),
        results(failed('late2')),
        // A results line too large to read whole: its failures aren't seen, so the call is kept.
        said(tool('h1', 'Edit', '/wt/huge-line.ts')),
        results({ type: 'tool_result', tool_use_id: 'r1', content: 'x'.repeat(1_100_000) }, failed('h1')),
        // An error that may follow a write (a refused permission, a hook) keeps the file listed.
        said(tool('p1', 'Write', '/wt/denied-later.ts')),
        results({
          type: 'tool_result',
          tool_use_id: 'p1',
          content: 'PostToolUse hook blocked',
          is_error: true,
        }),
        // A tool that threw while it ran may have written first.
        said(tool('x1', 'Write', '/wt/threw.ts')),
        results({
          type: 'tool_result',
          tool_use_id: 'x1',
          content: '<tool_use_error>Error calling tool: ENOSPC</tool_use_error>',
          is_error: true,
        }),
        // A not-run error given as text blocks is still seen.
        said(tool('b1', 'Edit', '/wt/blocks.ts')),
        results({
          type: 'tool_result',
          tool_use_id: 'b1',
          content: [
            {
              type: 'text',
              text: '<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>',
            },
          ],
          is_error: true,
        }),
        // The call's start after its name: the name still decides.
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { name: 'Write', type: 'tool_use', id: 'n1', input: { file_path: '/wt/name-first.ts' } },
            ],
          },
        }),
        envelope,
      ].join('\n') + '\n';
    for (const size of [1, 7, 4096, stream.length]) {
      const r = new ClaudeStreamReader();
      for (let i = 0; i < stream.length; i += size) r.push(stream.slice(i, i + size));
      r.end();
      expect([...r.filesWritten].sort()).toEqual([
        '/wt/after-late.ts',
        '/wt/denied-later.ts',
        '/wt/huge-line.ts',
        '/wt/late.ts',
        '/wt/name-first.ts',
        '/wt/ok.ts',
        '/wt/threw.ts',
        '/wt/twice.ts',
        '/wt/unordered.ts',
      ]);
      expect(r.resultLine).toBe(envelope);
    }
  });

  it('reads a last line with no newline, and says when a line it needs is too large', () => {
    const r = new ClaudeStreamReader();
    r.push(envelope);
    r.end();
    expect(r.resultLine).toBe(envelope);
    const huge = new ClaudeStreamReader();
    huge.push('{"duration_ms":1,"result":"');
    for (let i = 0; i < 65; i++) huge.push('x'.repeat(1024 * 1024));
    huge.push('","type":"result"}\n');
    huge.end();
    expect(huge).toMatchObject({ resultLine: null, tooLarge: true });
  });
});
