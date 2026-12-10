import { hasDeceptiveChars } from '../rpc/drafts.js';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  isDependencyFile,
  resolveSetupCommand,
  runSetup,
  hostExecutor,
  OUTPUT_TAIL,
  resolveCheckCommands,
  runChecks,
  tail,
  type CommandExecutor,
} from './checks.js';

const profile = { install: 'npm ci', build: 'npm run build', test: 'npm test', lint: 'npm run lint' };
const dir = mkdtempSync(join(tmpdir(), 'oc-checks-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('resolveSetupCommand', () => {
  const profile = { install: 'npm ci', build: null, test: 'npm test', lint: null };
  it('uses the repo\'s setting, else the profile\'s install command; "" turns it off', () => {
    expect(resolveSetupCommand({}, profile)).toEqual({ kind: 'setup', command: 'npm ci', source: 'profile' });
    expect(resolveSetupCommand({ checks: { setup: ' pnpm i ' } }, profile)).toEqual({
      kind: 'setup',
      command: 'pnpm i',
      source: 'repo setting',
    });
    expect(resolveSetupCommand({ checks: { setup: '' } }, profile)).toBeNull();
    expect(resolveSetupCommand({}, null)).toBeNull();
    // Setup is never one of the checks that run after a change.
    expect(resolveCheckCommands({}, profile).map((c) => c.kind)).toEqual(['test']);
  });
});

describe('resolveCheckCommands', () => {
  it("uses the profile's lint and test commands, lint first", () => {
    expect(resolveCheckCommands({}, profile)).toEqual([
      { kind: 'lint', command: 'npm run lint', source: 'profile' },
      { kind: 'test', command: 'npm test', source: 'profile' },
    ]);
  });

  it('lets a repo setting win, and "" turn a check off', () => {
    expect(resolveCheckCommands({ checks: { test: ' make test ', lint: '' } }, profile)).toEqual([
      { kind: 'test', command: 'make test', source: 'repo setting' },
    ]);
  });

  it('runs nothing when no command is known', () => {
    expect(resolveCheckCommands({}, null)).toEqual([]);
    expect(resolveCheckCommands({}, { ...profile, test: null, lint: '  ' })).toEqual([]);
  });
});

describe('tail', () => {
  it('keeps short output and cuts long output at a line boundary', () => {
    expect(tail('ok\n')).toBe('ok\n');
    const long = `${'x'.repeat(OUTPUT_TAIL)}\nlast line\n`;
    const t = tail(long);
    expect(Buffer.byteLength(t)).toBeLessThanOrEqual(OUTPUT_TAIL + 4);
    expect(t.endsWith('last line\n')).toBe(true);
    expect(t.startsWith('…\n')).toBe(true);
  });

  it('never starts inside a multi-byte character', () => {
    const t = tail(`${'✓'.repeat(OUTPUT_TAIL)}`); // 3 bytes each: the cut lands mid-character
    expect(t).not.toContain('\ufffd');
    expect(t.endsWith('✓')).toBe(true);
  });
});

describe('hostExecutor', () => {
  const env = { PATH: process.env.PATH };

  it('reports the real exit code and the combined output', async () => {
    const r = await hostExecutor('echo out; echo err >&2; exit 4', { cwd: dir, env, timeoutMs: 10_000 });
    expect(r).toMatchObject({ exitCode: 4, timedOut: false });
    expect(r.output).toContain('out');
    expect(r.output).toContain('err');
  });

  it('runs in the given directory with only the given environment', async () => {
    const r = await hostExecutor('pwd; echo "token=${GITHUB_TOKEN:-none}"', {
      cwd: dir,
      env,
      timeoutMs: 10_000,
    });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('token=none');
    expect(r.output).toContain(dir.split('/').at(-1));
  });

  it('finishes when the command exits, stopping what it left running', async () => {
    const started = Date.now();
    // A test script that starts a server in the background and exits 0.
    const r = await hostExecutor('sleep 30 & echo done', { cwd: dir, env, timeoutMs: 20_000 });
    expect(r).toMatchObject({ exitCode: 0, timedOut: false });
    expect(r.output).toContain('done');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('leaves nothing of its group running, even a child that ignores SIGTERM', async () => {
    const marker = join(dir, 'late-write');
    // The child ignores SIGTERM, lets go of the output, and writes a file a second later.
    await hostExecutor(`(trap '' TERM; exec >/dev/null 2>&1; sleep 1; touch late-write) & echo done`, {
      cwd: dir,
      env,
      timeoutMs: 20_000,
    });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(existsSync(marker)).toBe(false);
  });

  it('settles even when a descendant escaped the process group and holds the output open', async () => {
    const started = Date.now();
    const r = await hostExecutor(`perl -MPOSIX -e 'POSIX::setsid(); sleep 6' & echo done`, {
      cwd: dir,
      env,
      timeoutMs: 20_000,
    });
    expect(r).toMatchObject({ exitCode: 0, timedOut: false });
    expect(r.output).toContain('done');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('stops the whole process tree on timeout', async () => {
    const started = Date.now();
    // The child keeps the pipe open; only killing the process group ends it.
    const r = await hostExecutor('sleep 30 & sleep 30; wait', { cwd: dir, env, timeoutMs: 300 });
    expect(r).toMatchObject({ exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('runChecks', () => {
  it('records an executor failure as a failed check instead of throwing', async () => {
    const results = await runChecks(
      dir,
      [
        { kind: 'lint', command: 'lint', source: 'profile' },
        { kind: 'test', command: 'test', source: 'profile' },
      ],
      {
        exec: (command) => {
          if (command === 'lint') throw new Error('sandbox is not running');
          return Promise.reject(new Error('image missing'));
        },
        env: {},
      },
    );
    expect(results).toMatchObject([
      { kind: 'lint', exitCode: null, outputTail: 'Could not run the check: sandbox is not running' },
      { kind: 'test', exitCode: null, outputTail: 'Could not run the check: image missing' },
    ]);
  });

  it('runs each command in order through the executor and records the results', async () => {
    const exec = vi.fn<CommandExecutor>(async (command) =>
      command === 'lint'
        ? { exitCode: 1, timedOut: false, output: 'bad style' }
        : { exitCode: 0, timedOut: false, output: '' },
    );
    const results = await runChecks(
      dir,
      [
        { kind: 'lint', command: 'lint', source: 'profile' },
        { kind: 'test', command: 'test', source: 'profile' },
      ],
      { exec, env: { A: '1' }, timeoutMs: 1234 },
    );
    expect(exec.mock.calls.map((c) => c[0])).toEqual(['lint', 'test']);
    expect(exec.mock.calls[0]![1]).toEqual({ cwd: dir, env: { A: '1' }, timeoutMs: 1234 });
    expect(results).toMatchObject([
      { kind: 'lint', exitCode: 1, outputTail: 'bad style', timedOut: false },
      { kind: 'test', exitCode: 0 },
    ]);
  });
});

describe('runSetup', () => {
  const fakeMirror = () => {
    const excluded: string[] = [];
    let untracked = ['notes.txt'];
    let modified = ['src.js']; // the user's own uncommitted edit
    return {
      excluded,
      setUntracked: (u: string[]) => (untracked = u),
      setModified: (m: string[]) => (modified = m),
      git: vi.fn(async (args: readonly string[]) =>
        args[0] === 'ls-files'
          ? untracked.join('\0')
          : args[0] === 'diff' && !args.includes('--diff-filter=D') // no deletions here
            ? modified.join('\0')
            : '',
      ),
      excludeFromCommits: async (_w: string, paths: readonly string[]) => void excluded.push(...paths),
      includedAgain: [] as string[],
      includeAgain(_w: string, which: (p: string) => boolean) {
        this.includedAgain.push(...['package-lock.json', 'vendor/'].filter(which));
      },
    };
  };
  const setup = (source: 'repo setting' | 'profile') => ({
    kind: 'setup' as const,
    command: 'npm i',
    source,
  });

  it('keeps what the install created out of commits, and puts tracked files back', async () => {
    const m = fakeMirror();
    const exec = vi.fn(async () => {
      m.setUntracked(['notes.txt', 'vendor/', 'caf\u00e9/']);
      m.setModified(['src.js', 'package-lock.json']);
      return { exitCode: 0, timedOut: false, output: '' };
    });
    const r = await runSetup(m, dir, setup('repo setting'), { exec, env: {} }, (msg) => new Error(msg));
    expect(r.exitCode).toBe(0);
    expect(m.excluded).toEqual(['vendor/', 'caf\u00e9/']); // not what was there before
    // Only the file the install rewrote is put back; the user's edit to src.js stays.
    expect(m.git).toHaveBeenCalledWith(
      ['checkout', '--quiet', '--pathspec-from-file=-', '--pathspec-file-nul'],
      dir,
      ':(literal)package-lock.json',
    );
    expect(m.git.mock.calls.filter(([a]) => a[0] === 'checkout')).toHaveLength(1);
  });

  it("puts the user's own edits back as they were when the install rewrites them", async () => {
    const m = fakeMirror();
    writeFileSync(join(dir, 'src.js'), 'the user edit');
    const exec = vi.fn(async () => {
      writeFileSync(join(dir, 'src.js'), 'the install rewrote it');
      return { exitCode: 0, timedOut: false, output: '' };
    });
    await runSetup(m, dir, setup('repo setting'), { exec, env: {} });
    expect(readFileSync(join(dir, 'src.js'), 'utf8')).toBe('the user edit');
    // A reinstall after a dependency change keeps what it changed in dependency files only.
    m.setModified(['src.js', 'package-lock.json']);
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    const reinstall = vi.fn(async () => {
      writeFileSync(join(dir, 'src.js'), 'the install rewrote it');
      writeFileSync(join(dir, 'package-lock.json'), '{"foo":1}');
      return { exitCode: 0, timedOut: false, output: '' };
    });
    await runSetup(m, dir, setup('repo setting'), { exec: reinstall, env: {} }, undefined, true);
    expect(readFileSync(join(dir, 'package-lock.json'), 'utf8')).toBe('{"foo":1}');
    expect(readFileSync(join(dir, 'src.js'), 'utf8')).toBe('the user edit');
    rmSync(join(dir, 'package-lock.json'));
  });

  it("recreates a removed folder to put the user's edit back, and keeps it safe when it can't", async () => {
    const m = fakeMirror();
    m.setModified(['gen/a.ts']);
    mkdirSync(join(dir, 'gen'));
    writeFileSync(join(dir, 'gen', 'a.ts'), 'the user edit');
    const removeFolder = vi.fn(async () => {
      rmSync(join(dir, 'gen'), { recursive: true });
      return { exitCode: 0, timedOut: false, output: '' };
    });
    await runSetup(m, dir, setup('repo setting'), { exec: removeFolder, env: {} });
    expect(readFileSync(join(dir, 'gen', 'a.ts'), 'utf8')).toBe('the user edit');
    // A folder where the file was: it can't go back, so it is saved and the user told.
    const folderInstead = vi.fn(async () => {
      rmSync(join(dir, 'gen', 'a.ts'));
      mkdirSync(join(dir, 'gen', 'a.ts'));
      return { exitCode: 0, timedOut: false, output: '' };
    });
    const err = await runSetup(m, dir, setup('repo setting'), { exec: folderInstead, env: {} }).catch(
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/couldn't put them back: gen\/a\.ts\. Your versions are saved in (\S+)\.$/);
    const saved = /saved in (\S+)\.$/.exec(err!.message)![1]!;
    expect(readFileSync(join(saved, 'gen%2Fa.ts'), 'utf8')).toBe('the user edit');
    rmSync(join(dir, 'gen'), { recursive: true });
  });

  it('after a dependency change, a lockfile the install created is part of the change', async () => {
    const m = fakeMirror();
    m.setModified([]);
    const exec = vi.fn(async () => {
      m.setUntracked(['notes.txt', 'package-lock.json', 'vendor/']);
      return { exitCode: 0, timedOut: false, output: '' };
    });
    await runSetup(m, dir, setup('repo setting'), { exec, env: {} }, undefined, true);
    expect(m.excluded).toEqual(['vendor/']);
    expect(m.includedAgain).toEqual(['package-lock.json']); // excluded by an earlier install: not now
  });

  it('never reads or writes through a symlink the install put in place', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'oc-outside-'));
    writeFileSync(join(outside, 'rc'), 'safe');
    writeFileSync(join(outside, 'secret'), 'SECRET');
    // The install replaces the user's edited file with a link out of the worktree.
    writeFileSync(join(dir, 'src.js'), 'the user edit');
    const swap = vi.fn(async () => {
      rmSync(join(dir, 'src.js'));
      symlinkSync(join(outside, 'rc'), join(dir, 'src.js'));
      return { exitCode: 0, timedOut: false, output: '' };
    });
    await runSetup(fakeMirror(), dir, setup('repo setting'), { exec: swap, env: {} });
    expect(readFileSync(join(outside, 'rc'), 'utf8')).toBe('safe');
    expect(lstatSync(join(dir, 'src.js')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, 'src.js'), 'utf8')).toBe('the user edit');
    // An edited file that is a link to a secret is never copied back as a regular file.
    rmSync(join(dir, 'src.js'));
    symlinkSync(join(outside, 'secret'), join(dir, 'src.js'));
    const rewrite = vi.fn(async () => {
      rmSync(join(dir, 'src.js'));
      writeFileSync(join(dir, 'src.js'), 'install output');
      return { exitCode: 0, timedOut: false, output: '' };
    });
    await runSetup(fakeMirror(), dir, setup('repo setting'), { exec: rewrite, env: {} });
    expect(readFileSync(join(dir, 'src.js'), 'utf8')).not.toContain('SECRET');
    rmSync(join(dir, 'src.js'));
    rmSync(outside, { recursive: true });
  });

  it("stops the run only for the user's own command, with its output made safe to print", async () => {
    const exec = vi.fn(async () => ({
      exitCode: 1,
      timedOut: false,
      output: 'boom\u001b]52;c;x\u0007\rfake',
    }));
    const fail = (msg: string) => new Error(msg);
    const err = await runSetup(fakeMirror(), dir, setup('repo setting'), { exec, env: {} }, fail).catch(
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/`npm i` exited 1/);
    expect(hasDeceptiveChars(err!.message)).toBe(false);
    expect(err?.message).not.toContain('\r');
    expect(err?.message).toContain('\\u{1b}'); // shown, not sent to the terminal
    // The profile's command: its failure is returned, not thrown.
    const r = await runSetup(fakeMirror(), dir, setup('profile'), { exec, env: {} }, fail);
    expect(r.exitCode).toBe(1);
    // A later install (no `fail`) never throws.
    expect((await runSetup(fakeMirror(), dir, setup('repo setting'), { exec, env: {} })).exitCode).toBe(1);
  });
});

describe('isDependencyFile', () => {
  it('knows manifests, lockfiles and requirements files anywhere in the tree', () => {
    for (const p of ['package.json', 'web/bun.lock', 'requirements.txt', 'py/requirements-dev.txt']) {
      expect(isDependencyFile(p)).toBe(true);
    }
    for (const p of ['src/index.ts', 'requirements/notes.md', 'my-requirements.txt']) {
      expect(isDependencyFile(p)).toBe(false);
    }
  });
});
