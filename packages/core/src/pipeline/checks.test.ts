import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  isDependencyFile,
  writesKeptOut,
  scanExcluded,
  scanExcludedOf,
  changedFiles,
  resolveSetupCommand,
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

describe('scanExcluded and changedFiles', () => {
  it('finds files changed or added under the excluded paths, past caches and links', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'opencode-scan-'));
    const outside = mkdtempSync(join(tmpdir(), 'opencode-scan-out-'));
    const put = (rel: string, text: string) => {
      mkdirSync(join(wt, rel, '..'), { recursive: true });
      writeFileSync(join(wt, rel), text);
    };
    put('vendor/a.js', 'a');
    put('vendor/same.js', 'same');
    put('vendor/kept.js', 'kept');
    put('gen.ts', 'one file');
    put('src/tracked.ts', 'not excluded');
    symlinkSync(outside, join(wt, 'vendor', 'link'));
    const excluded = ['vendor/', 'gen.ts'];
    const before = (await scanExcluded(wt, excluded))!;
    put('vendor/a.js', 'changed, longer');
    // Same size and the old times put back: the change time still says it changed.
    const { atime, mtime } = statSync(join(wt, 'vendor/same.js'));
    put('vendor/same.js', 'SAME');
    utimesSync(join(wt, 'vendor/same.js'), atime, mtime);
    put('vendor/deep/new.js', 'new');
    put('gen.ts', 'regenerated');
    put('src/tracked.ts', 'changed, but git sees it');
    put('vendor/.cache/babel.json', 'cache');
    put('vendor/pkg/.vite/deps.js', 'cache');
    put('.cache/x', 'not excluded anyway');
    writeFileSync(join(outside, 'escaped.js'), 'through the link: not followed');
    expect(changedFiles(before, (await scanExcluded(wt, excluded))!).sort()).toEqual([
      'gen.ts',
      'vendor/a.js',
      'vendor/deep/new.js',
      'vendor/same.js',
    ]);
    // Too many files to scan: no answer rather than a partial one.
    expect(await scanExcluded(wt, excluded, 2)).toBeNull();
    expect(await scanExcluded(wt, [])).toEqual(new Map());
  });

  it("gives no answer, never an error, when the excluded paths can't be read", async () => {
    const mirror = {
      excludedPaths: () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    expect(await scanExcludedOf(mirror, '/wt')).toBeNull();
  });

  it('skips the caches of other common tools too', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'opencode-scan-'));
    for (const d of ['.mypy_cache', '.ruff_cache', '.turbo', '.parcel-cache', '.next', 'kept']) {
      mkdirSync(join(wt, 'gen', d), { recursive: true });
      writeFileSync(join(wt, 'gen', d, 'f'), '');
    }
    expect([...(await scanExcluded(wt, ['gen/']))!.keys()]).toEqual(['gen/kept/f']);
  });

  it('lets the daemon go on while it scans', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'opencode-scan-'));
    mkdirSync(join(wt, 'vendor'));
    for (let i = 0; i < 50; i++) writeFileSync(join(wt, 'vendor', `f${i}.js`), '');
    let ran = false;
    setImmediate(() => (ran = true));
    expect((await scanExcluded(wt, ['vendor/']))?.size).toBe(50);
    expect(ran).toBe(true);
  });

  it('never reads outside the worktree through a parent folder made a link', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'opencode-scan-'));
    const host = mkdtempSync(join(tmpdir(), 'opencode-scan-host-'));
    mkdirSync(join(host, 'node_modules'));
    writeFileSync(join(host, 'node_modules', 'secret-name.txt'), 'host');
    mkdirSync(join(wt, 'packages'));
    symlinkSync(host, join(wt, 'packages', 'a'));
    expect(await scanExcluded(wt, ['packages/a/node_modules/'])).toEqual(new Map());
  });
});

describe('writesKeptOut, with links', () => {
  it('never lists a name reached through a folder made a link', () => {
    const wt = mkdtempSync(join(tmpdir(), 'opencode-kept-'));
    const host = mkdtempSync(join(tmpdir(), 'opencode-kept-host-'));
    writeFileSync(join(host, 'id_ed25519'), 'host');
    mkdirSync(join(wt, 'vendor'));
    writeFileSync(join(wt, 'vendor', 'real.js'), '');
    symlinkSync(host, join(wt, 'vendor', 'x'));
    const files = [join(wt, 'vendor', 'x', 'id_ed25519'), join(wt, 'vendor', 'real.js')];
    expect(writesKeptOut(wt, ['vendor/'], files)).toEqual(['vendor/real.js']);
  });
});

describe('writesKeptOut', () => {
  it('lists what Claude wrote under an excluded path, however the worktree is spelled', () => {
    const excluded = ['vendor/', 'gen/out.ts', 'odd[1]/'];
    const files = [
      '/wt/vendor/a.js',
      '/wt/vendor/a.js',
      '/wt/src/b.ts',
      '/wt/gen/out.ts',
      '/wt/gen/out.tsx',
      '/elsewhere/vendor/c.js',
      '/wt/odd[1]/d',
    ];
    const all = () => true;
    expect(writesKeptOut('/wt', excluded, files, all)).toEqual(['gen/out.ts', 'odd[1]/d', 'vendor/a.js']);
    expect(writesKeptOut('/wt', [], files, all)).toEqual([]);
    // macOS spells temp folders two ways: Claude may report either.
    const real = realpathSync(dir);
    expect(writesKeptOut(dir, ['vendor/'], [join(real, 'vendor', 'x')], all)).toEqual(['vendor/x']);
    // An install through Bash can change many thousands: the record keeps a bounded list.
    const many = Array.from({ length: 1500 }, (_, i) => `/wt/vendor/f${i}.js`);
    const exists = vi.fn(() => true);
    expect(writesKeptOut('/wt', excluded, many, exists)).toHaveLength(1000);
    expect(exists).toHaveBeenCalledTimes(1000); // never a stat per file of a huge list
  });

  it("leaves out a file that isn't there: a failed tool call, or one removed since", () => {
    const wt = mkdtempSync(join(dir, 'wt-'));
    mkdirSync(join(wt, 'vendor'));
    writeFileSync(join(wt, 'vendor', 'kept.js'), 'x');
    const files = [
      join(wt, 'vendor', 'kept.js'),
      join(wt, 'vendor', 'never-written.js'),
      join(wt, 'vendor', 'kept.js', 'x'), // under a file: ENOTDIR, never a throw
    ];
    expect(writesKeptOut(wt, ['vendor/'], files)).toEqual(['vendor/kept.js']);
  });
});
