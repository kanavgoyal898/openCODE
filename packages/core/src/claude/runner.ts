import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { devNull } from 'node:os';
import { z } from 'zod';
import { MIN_RUN_BUDGET_USD } from '../budget.js';
import { run } from '../util/exec.js';
import { claudeSandboxSettings, sandboxEnv, type SandboxPolicy } from '../sandbox/policy.js';
import { parseRateLimitEvent, type ClaudeLimits } from './limits.js';

/** Minimum Claude Code CLI version whose flags this runner relies on. */
export const MIN_CLAUDE_VERSION = [2, 1, 0] as const;
/** Oldest Claude Code whose sandbox settings (`failIfUnavailable`, filesystem and network rules) were checked (ADR 0014). */
export const MIN_CLAUDE_SANDBOX_VERSION = [2, 1, 341] as const;

/**
 * Tools for analysis runs (profile / triage / plan / refine / self-review): read-only file tools.
 * Combined with `--restricted`, file tools are confined to the worktree and settings files
 * from the analysed repo are ignored, so issue text cannot steer Claude into writes (ADR 0003).
 */
export const ANALYSIS_TOOLS = ['Read', 'Grep', 'Glob'] as const;
export const ANALYSIS_ALLOWED = ANALYSIS_TOOLS;
/**
 * No Bash at all (ADR 0016): even read-only git can write a file (`--output`) or read outside
 * the worktree (`diff --no-index`, `blame --contents`), and Bash rules match command text, so
 * they can't stop that. openCODE puts the git context a run needs (a PR's diff) in its prompt.
 */
export const ANALYSIS_DISALLOWED = [
  'Edit',
  'Write',
  'Bash',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
] as const;

/**
 * Tools for APPROVED implementation runs only (AGENTS.md §6.2): edits and broad Bash inside a
 * dedicated worktree. Publishing and network tools stay denied (defence in depth; the run also
 * gets no GitHub credentials). openCODE commits the result itself; pushing is a separate approval.
 */
export const IMPLEMENT_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'] as const;
export const IMPLEMENT_ALLOWED = IMPLEMENT_TOOLS;
export const IMPLEMENT_DISALLOWED = [
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'Bash(git push:*)',
  'Bash(git remote:*)',
  'Bash(git config:*)',
  'Bash(gh:*)',
  'Bash(curl:*)',
  'Bash(wget:*)',
  'Bash(ssh:*)',
  'Bash(scp:*)',
] as const;

export type RunMode = 'analysis' | 'implement';

/**
 * Environment for implementation runs: no way to authenticate to GitHub even through Bash
 * (tool denials are prefix-based and bypassable). Global/system git config (credential helpers
 * such as osxkeychain), gh's stored login, ssh agents and keys, and askpass prompts are all cut
 * off. `emptyDir` must be an empty directory.
 */
export function implementRunEnv(base: NodeJS.ProcessEnv, emptyDir: string): NodeJS.ProcessEnv {
  // GitHub tokens too (not only at spawn time): this env is also used for openCODE's own check
  // runs, which execute the repo's scripts.
  const env = scrubEnv(base);
  for (const k of ['SSH_AUTH_SOCK', 'SSH_ASKPASS', 'GIT_ASKPASS', 'GH_HOST', 'GIT_CONFIG_PARAMETERS'])
    delete env[k];
  return {
    ...env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'false',
    SSH_ASKPASS: 'false',
    GIT_SSH_COMMAND: 'false',
    GH_CONFIG_DIR: emptyDir,
  };
}

/** Env vars never passed to Claude runs (it has no need for GitHub credentials). */
const SCRUBBED_ENV = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];

export interface ClaudeRunOptions<T> {
  prompt: string;
  /** Working directory: a mirror worktree. */
  cwd: string;
  model: string;
  /** zod schema for structured output; passed to the CLI as `--json-schema`. */
  schema?: z.ZodType<T>;
  appendSystemPrompt?: string;
  resumeSessionId?: string;
  /** Hard cap for this run (`--max-budget-usd`). */
  maxBudgetUsd?: number;
  /** Tool set: read-only analysis (default), or an approved implementation run. */
  mode?: RunMode;
  /** The OS sandbox for an approved run (`mode: 'implement'`); absent when the user turned it off. */
  sandbox?: SandboxPolicy;
  timeoutMs?: number;
  /** Stops the run (the user's `jobs.cancel`): killed like a timeout, subtype `cancelled`. */
  signal?: AbortSignal;
  claudeBin?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ClaudeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ClaudeRunResult<T> {
  sessionId: string;
  text: string;
  data: T | undefined;
  /** Total across attempts (including a schema-repair retry). */
  costUsd: number;
  usage: ClaudeUsage;
  numTurns: number;
  durationMs: number;
  permissionDenials: number;
  attempts: number;
  /** The Claude plan's usage, if the CLI reported it (subscription plans do). */
  limits?: ClaudeLimits;
  /**
   * Files Claude's own file tools wrote (Write, Edit, MultiEdit, NotebookEdit), as the tools were
   * given them (absolute paths). Files written by commands it ran are not seen.
   */
  filesWritten?: string[];
}

export class ClaudeCliError extends Error {
  override name = 'ClaudeCliError';
}

/** Why a run the user stopped (`jobs.cancel`) failed. */
export const STOPPED_MESSAGE = 'Stopped by you before Claude finished';

/** A run that failed after starting. `costUsd` was still spent and must be recorded. */
export class ClaudeRunError extends Error {
  override name = 'ClaudeRunError';
  constructor(
    message: string,
    readonly subtype: string,
    readonly costUsd: number,
    readonly sessionId: string | null,
    /** The Claude plan's usage, if reported before the run failed. */
    readonly limits?: ClaudeLimits,
    /** Paths Claude's file tools were given before the run failed: they may be on disk. */
    readonly filesWritten: string[] = [],
  ) {
    super(message);
  }
}

const EnvelopeSchema = z.object({
  type: z.literal('result'),
  subtype: z.string(),
  is_error: z.boolean(),
  session_id: z.string(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  total_cost_usd: z.number().default(0),
  num_turns: z.number().default(0),
  duration_ms: z.number().default(0),
  usage: z
    .object({
      input_tokens: z.number().default(0),
      output_tokens: z.number().default(0),
      cache_read_input_tokens: z.number().default(0),
      cache_creation_input_tokens: z.number().default(0),
    })
    .partial()
    .default({}),
  permission_denials: z.array(z.unknown()).default([]),
});
type Envelope = z.infer<typeof EnvelopeSchema>;

/** Build CLI args for an analysis run. Pure; the prompt goes on stdin. */
export function buildClaudeArgs(opts: {
  model: string;
  jsonSchema?: object;
  appendSystemPrompt?: string;
  resumeSessionId?: string;
  maxBudgetUsd?: number;
  mode?: RunMode;
  /** Approved runs only: Claude Code's OS sandbox for Bash, and file-tool denials (ADR 0014). */
  sandbox?: SandboxPolicy;
}): string[] {
  const args = [
    '-p',
    // stream-json (which needs --verbose) ends with the same result envelope as json, and also
    // reports the plan's usage (`rate_limit_event`), which json leaves out.
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    opts.model,
    '--restricted',
    '--strict-mcp-config',
  ];
  if (opts.appendSystemPrompt) args.push('--append-system-prompt', opts.appendSystemPrompt);
  if (opts.jsonSchema) args.push('--json-schema', JSON.stringify(opts.jsonSchema));
  if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId);
  if (opts.maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(opts.maxBudgetUsd));
  // Analysis runs have no Bash beyond git log/diff and no writes, so the sandbox is for approved runs.
  if (opts.sandbox && opts.mode === 'implement')
    args.push('--settings', JSON.stringify(claudeSandboxSettings(opts.sandbox)));
  // Variadic flags last so they can't swallow other options.
  const implement = opts.mode === 'implement';
  args.push('--tools', (implement ? IMPLEMENT_TOOLS : ANALYSIS_TOOLS).join(','));
  args.push('--allowedTools', (implement ? IMPLEMENT_ALLOWED : ANALYSIS_ALLOWED).join(','));
  args.push('--disallowedTools', (implement ? IMPLEMENT_DISALLOWED : ANALYSIS_DISALLOWED).join(','));
  return args;
}

function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of SCRUBBED_ENV) delete out[k];
  return out;
}

interface RawRun {
  code: number | null;
  /** The result envelope line, if the run printed one. */
  resultLine: string | null;
  /** A line openCODE had to read was too large to keep. */
  tooLarge: boolean;
  limits: ClaudeLimits | undefined;
  filesWritten: string[];
  stderr: string;
  timedOut: boolean;
  /** Stopped through the signal. */
  cancelled: boolean;
  /** Claude called the model (an assistant or stream event line passed), so it may have spent. */
  calledModel: boolean;
  /** The session started (its `system` init line passed): a model call may be in flight. */
  startedSession: boolean;
}

/** Bound on stderr, and on the lines kept from the stream (the envelope, usage events). */
const MAX_STDERR = 1024 * 1024;
export const MAX_KEPT_LINE = 64 * 1024 * 1024;
/** Transcript messages: the bulk of the stream, never needed, so never buffered. */
const TRANSCRIPT = /^\s*\{\s*"type"\s*:\s*"(system|assistant|user|stream_event)"/;
const HEAD = 48;
/**
 * A tool call's start, its id, its name, or a path key, in an assistant line. A tool's input keys
 * come in the order the model chose, so a file tool's path is the first path key after its name,
 * wherever it is. A call's own keys come as `type, id, name, input`: an id is the call's only
 * when they come in that order, so an id of the block before is never given to the next. Unescaped
 * quotes are JSON structure: text inside a string can't match.
 */
const TOOL_KEY =
  /("type":"tool_use")|"id":"((?:[^"\\]|\\.)*)"|"name":"((?:[^"\\]|\\.)*)"|"(?:file_path|notebook_path)":"((?:[^"\\]|\\.)*)"/g;
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** How much of an assistant line is kept for that scan: enough for a call, never the content. */
const SCAN_WINDOW = 4096;
/**
 * Lines of tool results are read whole up to this size, to see which calls failed. A failure is a
 * short error text; a larger line (a big file read) isn't read, and its calls count as written.
 */
const MAX_RESULTS_LINE = 1024 * 1024;
const ResultsLine = z.object({
  message: z.object({
    content: z.array(
      z
        .object({
          type: z.string(),
          tool_use_id: z.string(),
          is_error: z.boolean(),
          content: z.union([z.string(), z.array(z.object({ text: z.string() }).partial())]),
        })
        .partial(),
    ),
  }),
});
/**
 * Claude Code's answers when it refused a file call before the tool ran (texts from Claude Code
 * 2.1.345, and older ones). `<tool_use_error>` alone isn't enough: a tool that throws while it runs
 * gets it too, possibly after writing. A refusal worded differently keeps the file listed.
 */
const NOT_RUN =
  /^\s*<tool_use_error>\s*(?:InputValidationError|(?:Error: )?(?:String not found in file|String to replace not found|Found \d+ matches of the string to replace|No changes to make|File has not been read yet|File has been modified since read|File content has changed since it was last read|Cannot create new file - file already exists|File is covered by a Read deny rule|File is a Jupyter Notebook))/;

/**
 * Reads `--output-format stream-json` incrementally. It keeps the result envelope (whose keys
 * may come in any order) and the latest `rate_limit_event`; transcript lines are recognised by
 * their start and dropped as they stream, so memory stays bounded however long the run.
 */
export class ClaudeStreamReader {
  resultLine: string | null = null;
  limits: ClaudeLimits | undefined;
  tooLarge = false;
  /** An assistant or stream event line passed: Claude called the model. */
  calledModel = false;
  /** The `system` init line passed: the session started. */
  startedSession = false;
  private scan: string | null = null;
  private inFileTool = false;
  /** The current call's id, kept only while its keys come as `type, id, name`. */
  private callId: string | null = null;
  private callStage: 'none' | 'started' | 'id' = 'none';
  private calls: { id: string | null; path: string }[] = [];
  private failed = new Set<string>();
  private results = false;
  private head = '';
  private decided = false;
  private kept: string[] | null = null;
  private keptSize = 0;

  /**
   * Paths given to Claude's file-writing tools, found while assistant lines stream past, without
   * the calls that failed. A call with no result, or one whose result wasn't read, is kept: the
   * list may hold a file that didn't change, never miss one that did.
   */
  get filesWritten(): Set<string> {
    return new Set(this.calls.filter((c) => !(c.id !== null && this.failed.has(c.id))).map((c) => c.path));
  }

  push(data: string): void {
    let from = 0;
    for (;;) {
      const nl = data.indexOf('\n', from);
      this.piece(nl === -1 ? data.slice(from) : data.slice(from, nl));
      if (nl === -1) return;
      this.endLine();
      from = nl + 1;
    }
  }

  end(): void {
    this.endLine();
  }

  private piece(text: string) {
    if (!text) return;
    if (!this.decided) {
      this.head += text;
      if (this.head.length >= HEAD) this.decide();
      return;
    }
    if (this.scan !== null) this.scanMore(text);
    if (!this.kept) return;
    this.keptSize += text.length;
    if (this.results && this.keptSize > MAX_RESULTS_LINE) {
      this.kept = null;
      return;
    }
    if (this.keptSize > MAX_KEPT_LINE) {
      this.tooLarge = true;
      this.kept = null;
      return;
    }
    this.kept.push(text);
  }

  private decide() {
    this.decided = true;
    const t = this.head.trimStart();
    const kind = TRANSCRIPT.exec(t)?.[1];
    if (kind === 'assistant' || kind === 'stream_event') this.calledModel = true;
    if (kind === 'system') this.startedSession = true;
    // Tool results are kept (when small) only to see which calls failed.
    this.results = kind === 'user';
    this.kept = t.startsWith('{') && (!kind || this.results) ? [this.head] : null;
    this.keptSize = this.head.length;
    if (this.results && this.keptSize > MAX_RESULTS_LINE) this.kept = null;
    // Assistant lines are scanned for file-writing tool calls as they pass, never kept whole.
    this.scan = kind === 'assistant' ? '' : null;
    if (this.scan !== null) this.scanMore(this.head);
  }

  /** Look for tool calls in the window plus `text`; keep only the window's tail for the next. */
  private scanMore(text: string) {
    const seen = this.scan!.length;
    const window = this.scan + text;
    for (const m of window.matchAll(TOOL_KEY)) {
      if (m.index + m[0].length <= seen) continue; // whole in the earlier text: already counted
      if (m[1] !== undefined) {
        this.callId = null; // only the name says whether this is a file call
        this.callStage = 'started';
        continue;
      }
      if (m[2] !== undefined) {
        this.callId = this.callStage === 'started' ? m[2] : null;
        this.callStage = this.callStage === 'started' ? 'id' : 'none';
        continue;
      }
      if (m[3] !== undefined) {
        this.inFileTool = FILE_TOOLS.has(m[3]);
        if (this.callStage !== 'id') this.callId = null;
        this.callStage = 'none';
        continue;
      }
      if (!this.inFileTool) continue;
      this.inFileTool = false;
      try {
        this.calls.push({ id: this.callId, path: JSON.parse(`"${m[4]}"`) as string });
        this.callId = null;
      } catch {
        // not a whole JSON string: ignored
      }
    }
    this.scan = window.slice(-SCAN_WINDOW);
  }

  private endLine() {
    if (!this.decided && this.head) this.decide();
    const line = this.kept?.join('');
    this.head = '';
    this.scan = null;
    this.inFileTool = false;
    this.callId = null;
    this.callStage = 'none';
    const results = this.results;
    this.results = false;
    this.decided = false;
    this.kept = null;
    this.keptSize = 0;
    if (!line) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (results) {
      const parsed = ResultsLine.safeParse(msg);
      for (const r of parsed.success ? parsed.data.message.content : []) {
        const text =
          typeof r.content === 'string' ? r.content : (r.content ?? []).map((c) => c.text ?? '').join('');
        if (r.type === 'tool_result' && r.is_error === true && r.tool_use_id && NOT_RUN.test(text))
          this.failed.add(r.tool_use_id);
      }
      return;
    }
    const type = (msg as { type?: unknown } | null)?.type;
    if (type === 'result') this.resultLine = line;
    else if (type === 'rate_limit_event') this.limits = parseRateLimitEvent(msg) ?? this.limits;
  }
}

function spawnClaude(
  bin: string,
  args: string[],
  input: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal | undefined,
) {
  return new Promise<RawRun>((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const reader = new ClaudeStreamReader();
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    const kill = () => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => {
      // Exited already (its result is in): too late to stop, and nothing to throw away.
      if (child.exitCode !== null || child.signalCode !== null) return;
      cancelled = true;
      kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    child.stdout.setEncoding('utf8').on('data', (d: string) => reader.push(d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      if (stderr.length < MAX_STDERR) stderr += d;
    });
    child.on('error', (err) => {
      done();
      const e = err as NodeJS.ErrnoException;
      reject(
        e.code === 'ENOENT'
          ? new ClaudeCliError(
              `Claude Code CLI not found (${bin}). Install it and run \`claude\` once to log in.`,
            )
          : err,
      );
    });
    child.on('close', (code) => {
      done();
      reader.end();
      const { resultLine, tooLarge, limits, calledModel, startedSession } = reader;
      resolve({
        code,
        resultLine,
        tooLarge,
        limits,
        calledModel,
        startedSession,
        filesWritten: [...reader.filesWritten],
        stderr,
        timedOut,
        cancelled,
      });
    });
    // A child that exits early (auth failure, crash) closes stdin: ignore EPIPE, the exit
    // code / missing envelope is reported instead of crashing the process.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function parseEnvelope(raw: RawRun): Envelope {
  const line = raw.resultLine;
  // A run that finished as it was stopped keeps its result (and real cost); the next step won't start.
  if (raw.cancelled && !line) throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0, null);
  if (!line) {
    throw new ClaudeRunError(
      raw.timedOut
        ? 'Claude run timed out'
        : raw.tooLarge
          ? `Claude's result was larger than ${MAX_KEPT_LINE / 1024 / 1024} MB and could not be read; its cost is unknown`
          : `Claude produced no result (exit ${raw.code}): ${raw.stderr.trim().slice(0, 500)}`,
      raw.timedOut ? 'timeout' : raw.tooLarge ? 'output_too_large' : 'no_output',
      0,
      null,
    );
  }
  const parsed = EnvelopeSchema.safeParse(JSON.parse(line));
  if (!parsed.success) {
    throw new ClaudeRunError(
      `Unexpected Claude output: ${z.prettifyError(parsed.error)}`,
      'bad_envelope',
      0,
      null,
    );
  }
  return parsed.data;
}

/**
 * Run Claude Code headless (`claude -p`) in read-only analysis mode.
 *
 * With a `schema`, structured output is validated with zod; on mismatch the session is resumed
 * once asking for a correction. Every attempt's cost is summed into the result (or the error).
 */
export async function runClaude<T = unknown>(opts: ClaudeRunOptions<T>): Promise<ClaudeRunResult<T>> {
  const bin = opts.claudeBin ?? 'claude';
  let env = scrubEnv(opts.env ?? process.env);
  const sandbox = opts.mode === 'implement' ? opts.sandbox : undefined;
  if (sandbox) {
    // An older CLI could ignore sandbox settings it doesn't know and run Bash unsandboxed.
    await checkClaudeCli(bin, MIN_CLAUDE_SANDBOX_VERSION, env);
    // Package managers cache in the repository's cache, which the sandbox lets them write.
    for (const d of [sandbox.cacheDir, sandbox.tmpDir]) mkdirSync(d, { recursive: true });
    env = { ...env, ...sandboxEnv(sandbox, env) };
  }
  const timeoutMs = opts.timeoutMs ?? 15 * 60 * 1000;
  const jsonSchema = opts.schema ? toCliJsonSchema(opts.schema) : undefined;

  let costUsd = 0;
  let attempts = 0;
  let resume = opts.resumeSessionId;
  let prompt = opts.prompt;
  let sessionId: string | null = null;
  let limits: ClaudeLimits | undefined;
  const filesWritten = new Set<string>();

  for (;;) {
    // Stopped before (another) attempt: nothing more starts, and what was spent is counted.
    if (opts.signal?.aborted)
      throw new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', costUsd, sessionId, limits, [...filesWritten]);
    attempts++;
    const args = buildClaudeArgs({
      model: opts.model,
      jsonSchema,
      appendSystemPrompt: opts.appendSystemPrompt,
      resumeSessionId: resume,
      maxBudgetUsd: capLeft(opts.maxBudgetUsd, costUsd),
      mode: opts.mode,
      sandbox: opts.sandbox,
    });
    const raw = await spawnClaude(bin, args, prompt, opts.cwd, env, timeoutMs, opts.signal);
    limits = raw.limits ?? limits;
    for (const f of raw.filesWritten) filesWritten.add(f);
    let res: Envelope;
    try {
      res = parseEnvelope(raw);
    } catch (err) {
      // No usable result line (timeout, crash, output too large): this attempt's cost is
      // unknowable, so the rule is to overcount when in doubt. An overcount only holds work until
      // the budget resets; an undercount spends money the budget never sees (AGENTS.md 6.3).
      // Once the session started (its init line passed), a model call may have been billed even
      // with no assistant line yet (the CLI writes one only when a reply is complete), so the
      // attempt counts at what it was allowed to spend. That overcounts a session that failed
      // before calling the model (e.g. not logged in, or retrying while the network is down).
      // A run that never started a session (a rejected flag, a missing setting) counts 0, so a
      // CLI that can't even start doesn't use up the budget.
      const mayHaveSpent = raw.calledModel || raw.startedSession;
      const unknown = mayHaveSpent ? (capLeft(opts.maxBudgetUsd, costUsd) ?? 0) : 0;
      if (err instanceof ClaudeRunError)
        throw new ClaudeRunError(err.message, err.subtype, costUsd + unknown, sessionId, limits, [
          ...filesWritten,
        ]);
      throw err;
    }
    costUsd += res.total_cost_usd;
    sessionId = res.session_id;

    if (res.is_error || raw.timedOut) {
      // Stopped by the user: whatever error the CLI reported on its way out, it was a stop. A
      // successful result that came in as it was stopped is kept.
      const why = raw.cancelled ? 'cancelled' : raw.timedOut ? 'timeout' : res.subtype;
      throw new ClaudeRunError(
        raw.cancelled ? STOPPED_MESSAGE : `Claude run failed: ${why}. ${res.result ?? ''}`.trim(),
        why,
        costUsd,
        sessionId,
        limits,
        [...filesWritten],
      );
    }

    const base = {
      sessionId,
      text: res.result ?? '',
      costUsd,
      usage: {
        inputTokens: res.usage.input_tokens ?? 0,
        outputTokens: res.usage.output_tokens ?? 0,
        cacheReadTokens: res.usage.cache_read_input_tokens ?? 0,
        cacheCreationTokens: res.usage.cache_creation_input_tokens ?? 0,
      },
      numTurns: res.num_turns,
      durationMs: res.duration_ms,
      permissionDenials: res.permission_denials.length,
      attempts,
      ...(limits ? { limits } : {}),
      filesWritten: [...filesWritten],
    };
    if (!opts.schema) return { ...base, data: undefined };

    const candidate = res.structured_output ?? tryParseJson(res.result);
    const parsed = opts.schema.safeParse(candidate);
    if (parsed.success) return { ...base, data: parsed.data };
    const left = capLeft(opts.maxBudgetUsd, costUsd);
    if (attempts >= 2 || (left !== undefined && left < MIN_RUN_BUDGET_USD)) {
      throw new ClaudeRunError(
        `Claude output did not match the schema: ${z.prettifyError(parsed.error)}`,
        'schema_mismatch',
        costUsd,
        sessionId,
        limits,
        [...filesWritten],
      );
    }
    resume = sessionId;
    prompt =
      'Your previous structured output did not match the required JSON schema:\n' +
      z.prettifyError(parsed.error) +
      '\nReturn the corrected structured output only.';
  }
}

/**
 * What is left of the run's cap after `spentUsd`, rounded down to 1/10000 USD. The schema repair
 * is a second CLI call that `--max-budget-usd` caps on its own, but the caller reserved the cap
 * once for the whole run, so the repair gets only the rest.
 */
function capLeft(capUsd: number | undefined, spentUsd: number): number | undefined {
  return capUsd === undefined ? undefined : Math.max(0, Math.floor((capUsd - spentUsd) * 10_000) / 10_000);
}

/**
 * zod → JSON Schema for `--json-schema`. The CLI's validator rejects zod's
 * `$schema: draft/2020-12` meta-schema reference, so it is stripped.
 */
export function toCliJsonSchema(schema: z.ZodType): object {
  const { $schema: _meta, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

function tryParseJson(s: string | undefined): unknown {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** Verify the CLI is installed and new enough; returns its version string. */
export async function checkClaudeCli(
  bin = 'claude',
  min: readonly [number, number, number] = MIN_CLAUDE_VERSION,
  /** The environment the run itself uses, so PATH finds the same binary. */
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  let out: string;
  try {
    // A hung CLI (an update prompt, say) must not hang whoever asked.
    out = await run(bin, ['--version'], { timeout: 15_000, ...(env ? { env } : {}) });
  } catch {
    throw new ClaudeCliError(
      `Claude Code CLI not found (${bin}). Install it and run \`claude\` once to log in.`,
    );
  }
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(out);
  if (!m) throw new ClaudeCliError(`Could not parse Claude Code version from: ${out.trim()}`);
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) {
    if (v[i]! > min[i]!) break;
    if (v[i]! < min[i]!) {
      throw new ClaudeCliError(`Claude Code ${m[0]} is too old; need >= ${min.join('.')}.`);
    }
  }
  return m[0];
}
