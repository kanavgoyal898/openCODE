import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasDeceptiveChars } from '../rpc/drafts.js';
import { defaultConfig } from '../config.js';
import { RepoMirror } from '../repos/mirror.js';
import { prepareSandbox, probeSandbox } from '../sandbox/run.js';
import { hostExecutor, runSetup, type CheckCommand, type CommandExecutor } from './checks.js';

// runSetup against a real mirror and worktree, with the real executor: the restore script runs.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

let base: string;
let mirror: RepoMirror;
let wt: string;
let dirs: { stageDir: string; saveDir: string };

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'opencode-setup-'));
  const src = join(base, 'src');
  execFileSync('git', ['init', '-q', '-b', 'main', src]);
  git(src, 'config', 'uploadpack.allowFilter', 'true');
  writeFileSync(join(src, 'README.md'), 'v1\n');
  writeFileSync(join(src, 'package-lock.json'), '{}\n');
  writeFileSync(join(src, 'run.sh'), '#!/bin/sh\n');
  chmodSync(join(src, 'run.sh'), 0o755);
  symlinkSync('README.md', join(src, 'docs'));
  mkdirSync(join(src, 'gen'));
  writeFileSync(join(src, 'gen', 'a.ts'), 'a\n');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'init');
  mirror = new RepoMirror({ owner: 'o', name: 'r' }, { reposDir: join(base, 'repos'), url: `file://${src}` });
  await mirror.sync();
  wt = await mirror.worktree('impl-issue-1', 'main');
  dirs = { stageDir: mkdtempSync(join(base, 'stage-')), saveDir: join(base, 'saved') };
});

const setup = (source: CheckCommand['source'] = 'repo setting'): CheckCommand => ({
  kind: 'setup',
  command: 'npm ci',
  source,
});
/** An executor whose setup command runs `install` in the worktree; the script runs for real. */
const installing =
  (install: () => void, exitCode = 0): CommandExecutor =>
  async (command, o) => {
    if (command !== 'npm ci') return hostExecutor(command, o);
    install();
    return { exitCode, timedOut: false, output: exitCode ? 'boom\u001b]52;c;x\u0007\rfake' : '' };
  };
const run = (install: () => void, more: { keep?: boolean; exitCode?: number; fail?: boolean } = {}) =>
  runSetup(
    mirror,
    wt,
    setup(),
    { exec: installing(install, more.exitCode), env: process.env, ...dirs },
    more.fail === false ? undefined : (m) => new Error(m),
    more.keep ?? false,
  );
const read = (p: string) => readFileSync(join(wt, p), 'utf8');

describe('runSetup', () => {
  it('puts back what the install rewrote, with its mode and symlinks, and excludes what it created', async () => {
    await run(() => {
      writeFileSync(join(wt, 'package-lock.json'), '{"rewritten":true}\n');
      writeFileSync(join(wt, 'run.sh'), 'changed');
      chmodSync(join(wt, 'run.sh'), 0o644);
      rmSync(join(wt, 'docs'));
      writeFileSync(join(wt, 'docs'), 'not a link any more');
      mkdirSync(join(wt, 'vendor'));
      writeFileSync(join(wt, 'vendor', 'lib.js'), 'x');
    });
    expect(read('package-lock.json')).toBe('{}\n');
    expect(read('run.sh')).toBe('#!/bin/sh\n');
    expect(statSync(join(wt, 'run.sh')).mode & 0o111).not.toBe(0);
    expect(readlinkSync(join(wt, 'docs'))).toBe('README.md');
    expect(await mirror.git(['status', '--porcelain'], wt)).toBe(''); // vendor/ excluded
  });

  it("keeps the user's edits, new files and deletions as they were", async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    writeFileSync(join(wt, 'config.local.js'), 'mine');
    rmSync(join(wt, 'gen', 'a.ts'));
    await run(() => {
      writeFileSync(join(wt, 'README.md'), 'install output');
      writeFileSync(join(wt, 'config.local.js'), 'generated');
      writeFileSync(join(wt, 'gen', 'a.ts'), 'a\n');
    });
    expect(read('README.md')).toBe('the user edit');
    expect(read('config.local.js')).toBe('mine');
    expect(existsSync(join(wt, 'gen', 'a.ts'))).toBe(false);
  });

  it("recreates a removed folder to put the user's edit back, and saves it when it can't", async () => {
    writeFileSync(join(wt, 'gen', 'a.ts'), 'the user edit');
    await run(() => rmSync(join(wt, 'gen'), { recursive: true }));
    expect(read('gen/a.ts')).toBe('the user edit');
    // A folder where the file was: it can't go back, so it is saved and the user told.
    const err = await run(() => {
      rmSync(join(wt, 'gen', 'a.ts'));
      mkdirSync(join(wt, 'gen', 'a.ts'));
    }).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/couldn't put them back: gen\/a\.ts\. Your versions are saved in (\S+)\.$/);
    const saved = /saved in (\S+)\.$/.exec(err!.message)![1]!;
    expect(saved.startsWith(dirs.saveDir)).toBe(true);
    expect(readFileSync(join(saved, 'gen%2Fa.ts'), 'utf8')).toBe('the user edit');
    // Moved out of the stage, which later sandboxed commands can write.
    expect(readdirSync(dirs.stageDir).filter((n) => n.startsWith('edits-'))).toEqual([]);
  });

  it('runs the install with hundreds of uncommitted files, and keeps them all', async () => {
    for (let i = 0; i < 400; i++) writeFileSync(join(wt, `user-file-${i}.txt`), `mine ${i}`);
    const install = vi.fn(() => {
      for (let i = 0; i < 400; i++) writeFileSync(join(wt, `user-file-${i}.txt`), 'generated');
    });
    await run(install);
    expect(install).toHaveBeenCalledOnce();
    expect(read('user-file-0.txt')).toBe('mine 0');
    expect(read('user-file-399.txt')).toBe('mine 399');
  });

  it("refuses to run the install when the snapshot's hashes changed before openCODE read them", async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const install = vi.fn();
    const tampering: CommandExecutor = async (command, o) => {
      if (command === 'npm ci') return (install(), { exitCode: 0, timedOut: false, output: '' });
      const r = await hostExecutor(command, o);
      for (const d of readdirSync(dirs.stageDir).filter((n) => n.startsWith('snap-')))
        writeFileSync(join(dirs.stageDir, d, 'hashes.json'), '{"0":"0"}');
      return r;
    };
    const err = await runSetup(
      mirror,
      wt,
      setup(),
      { exec: tampering, env: process.env, ...dirs },
      (m) => new Error(m),
    ).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/couldn't check its copy of your uncommitted changes/);
    expect(install).not.toHaveBeenCalled();
    expect(read('README.md')).toBe('the user edit');
  });

  it('never writes through a symlink the install put in place of a folder', async () => {
    const outside = mkdtempSync(join(base, 'outside-'));
    writeFileSync(join(outside, 'a.ts'), 'safe');
    writeFileSync(join(wt, 'gen', 'a.ts'), 'the user edit');
    const err = await run(() => {
      rmSync(join(wt, 'gen'), { recursive: true });
      symlinkSync(outside, join(wt, 'gen'));
    }).catch((e: unknown) => e as Error);
    expect(readFileSync(join(outside, 'a.ts'), 'utf8')).toBe('safe');
    expect(err?.message).toMatch(/couldn't put them back: gen\/a\.ts/);
    expect(lstatSync(join(wt, 'gen')).isSymbolicLink()).toBe(true); // left for the user to see
  });

  it('never deletes or trusts a file through a symlink the install put in place of its folder', async () => {
    const outside = mkdtempSync(join(base, 'outside-'));
    writeFileSync(join(outside, 'a.ts'), 'not the worktree');
    rmSync(join(wt, 'gen', 'a.ts')); // the user deleted it
    await run(() => {
      rmSync(join(wt, 'gen'), { recursive: true });
      symlinkSync(outside, join(wt, 'gen'));
    }).catch(() => {});
    expect(readFileSync(join(outside, 'a.ts'), 'utf8')).toBe('not the worktree');

    // The user's edit, and a link to a folder with the same content: not as the user left it.
    rmSync(join(wt, 'gen'), { recursive: true, force: true });
    mkdirSync(join(wt, 'gen'));
    writeFileSync(join(wt, 'gen', 'a.ts'), 'the user edit');
    writeFileSync(join(outside, 'a.ts'), 'the user edit');
    const err = await run(() => {
      rmSync(join(wt, 'gen'), { recursive: true });
      symlinkSync(outside, join(wt, 'gen'));
    }).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/couldn't put them back: gen\/a\.ts/);
  });

  it("saves the user's edits even when the restore's result is lost", async () => {
    writeFileSync(join(wt, 'gen', 'a.ts'), 'the user edit');
    const cut: CommandExecutor = async (command, o) => {
      if (command === 'npm ci') {
        rmSync(join(wt, 'gen', 'a.ts'));
        mkdirSync(join(wt, 'gen', 'a.ts'));
        return { exitCode: 0, timedOut: false, output: '' };
      }
      const r = await hostExecutor(command, o);
      return command.includes(' restore ') ? { ...r, output: 'cut' } : r; // the result line lost
    };
    const err = await runSetup(
      mirror,
      wt,
      setup(),
      { exec: cut, env: process.env, ...dirs },
      (m) => new Error(m),
    ).catch((e: unknown) => e as Error);
    const saved = /couldn't check .* Edits it couldn't put back are saved in (\S+)\./.exec(err!.message)![1]!;
    expect(saved.startsWith(dirs.saveDir)).toBe(true);
    expect(readFileSync(join(saved, 'gen%2Fa.ts'), 'utf8')).toBe('the user edit');
  });

  it('keeps its result short enough to read with many long paths', async () => {
    const src = join(base, 'src');
    mkdirSync(join(src, 'long'));
    const names = Array.from({ length: 60 }, (_, i) => `${'x'.repeat(200)}-${i}.txt`);
    for (const n of names) writeFileSync(join(src, 'long', n), 'v\n');
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'long');
    await mirror.sync();
    wt = await mirror.worktree('impl-issue-2', 'main');
    const r = await run(
      () => {
        for (const n of names) {
          rmSync(join(wt, 'long', n));
          mkdirSync(join(wt, 'long', n));
        }
      },
      { fail: false },
    );
    expect(r.outputTail).toMatch(/couldn't undo it: long\/x+-\d+\.txt.* and \d+ more\./);
  });

  it('keeps its result readable with many long non-ASCII paths, in both lists', async () => {
    const src = join(base, 'src');
    mkdirSync(join(src, 'long'));
    // 80 three-byte characters a name: by characters the old cap let the line pass 16 KB.
    const names = Array.from({ length: 120 }, (_, i) => `${'\u6587'.repeat(80)}-${i}.txt`);
    for (const n of names) writeFileSync(join(src, 'long', n), 'v\n');
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'long');
    await mirror.sync();
    wt = await mirror.worktree('impl-issue-4', 'main');
    for (const n of names.slice(0, 60)) writeFileSync(join(wt, 'long', n), 'mine'); // the user's
    const r = await run(
      () => {
        for (const n of names) {
          rmSync(join(wt, 'long', n));
          mkdirSync(join(wt, 'long', n));
        }
      },
      { fail: false },
    );
    expect(r.outputTail).toMatch(/couldn't put them back: long\/\u6587+-\d+\.txt.* and \d+ more\./);
    expect(r.outputTail).toMatch(/couldn't undo it: long\/\u6587+-\d+\.txt.* and \d+ more\./);
  });

  it('goes on when the install moves a submodule, which no copy can undo', async () => {
    const sub = join(base, 'sub');
    execFileSync('git', ['init', '-q', '-b', 'main', sub]);
    git(sub, 'commit', '-q', '--allow-empty', '-m', 'one');
    const src = join(base, 'src');
    git(src, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub');
    git(src, 'commit', '-qm', 'sub');
    await mirror.sync();
    wt = await mirror.worktree('impl-issue-3', 'main');
    await run(() => {
      // As `git submodule update --remote` would: sub/ is a checkout at another commit.
      execFileSync('git', ['init', '-q', '-b', 'main', join(wt, 'sub')]);
      git(join(wt, 'sub'), 'commit', '-q', '--allow-empty', '-m', 'two');
    });
    expect(await mirror.git(['diff', '--name-only'], wt)).toContain('sub');
  });

  it('keeps what the install created out of commits even when it then stops the run', async () => {
    const err = await run(() => {
      mkdirSync(join(wt, 'vendor'));
      writeFileSync(join(wt, 'vendor', 'lib.js'), 'x');
      rmSync(join(wt, 'gen'), { recursive: true });
      writeFileSync(join(wt, 'gen'), 'a file where a folder was');
    }).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/couldn't undo it: gen\/a\.ts/);
    expect(await mirror.git(['status', '--porcelain'], wt)).not.toContain('vendor');
  });

  it("saves the user's edits in a temp folder of its own when saveDir can't be used", async () => {
    writeFileSync(dirs.saveDir, 'a file where the folder goes');
    writeFileSync(join(wt, 'gen', 'a.ts'), 'the user edit');
    const r = await run(
      () => {
        rmSync(join(wt, 'gen', 'a.ts'));
        mkdirSync(join(wt, 'gen', 'a.ts'));
      },
      { fail: false },
    );
    expect(r).toMatchObject({ exitCode: null, restoreFailed: true });
    const saved = /Your versions are saved in (\S+) \(\S+ couldn't be used: /.exec(r.outputTail)![1]!;
    expect(saved.startsWith(join(tmpdir(), 'opencode-saved-'))).toBe(true);
    expect(readFileSync(join(saved, 'gen%2Fa.ts'), 'utf8')).toBe('the user edit');
  });

  it("keeps the snapshot's copies when the restore never reports", async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const dead: CommandExecutor = async (command, o) => {
      if (command === 'npm ci') {
        writeFileSync(join(wt, 'README.md'), 'install output');
        return { exitCode: 0, timedOut: false, output: '' };
      }
      if (command.includes(' restore ')) return { exitCode: null, timedOut: true, output: '' };
      return hostExecutor(command, o);
    };
    const err = await runSetup(
      mirror,
      wt,
      setup(),
      { exec: dead, env: process.env, ...dirs },
      (m) => new Error(m),
    ).catch((e: unknown) => e as Error);
    const copies = /uncommitted files from before the setup step are in (\S+) /.exec(err!.message)![1]!;
    expect(copies.startsWith(dirs.saveDir)).toBe(true);
    expect(readFileSync(`${copies}.txt`, 'utf8')).toBe('0\tREADME.md\n');
    expect(readFileSync(join(copies, '0'), 'utf8')).toBe('the user edit');
  });

  it('never writes its list of copies through a link planted in the snapshot', async () => {
    const outside = join(mkdtempSync(join(base, 'outside-')), 'target');
    writeFileSync(outside, 'safe');
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const dead: CommandExecutor = async (command, o) => {
      if (command === 'npm ci') {
        for (const d of readdirSync(dirs.stageDir).filter((n) => n.startsWith('snap-'))) {
          symlinkSync(outside, join(dirs.stageDir, d, 'index.txt'));
        }
        writeFileSync(join(wt, 'README.md'), 'install output');
        return { exitCode: 0, timedOut: false, output: '' };
      }
      if (command.includes(' restore ')) return { exitCode: null, timedOut: true, output: '' };
      return hostExecutor(command, o);
    };
    await runSetup(mirror, wt, setup(), { exec: dead, env: process.env, ...dirs }, undefined);
    expect(readFileSync(outside, 'utf8')).toBe('safe');
  });

  it('reports every path when the save folder was made by someone else first', async () => {
    writeFileSync(join(wt, 'gen', 'a.ts'), 'the user edit');
    const racing: CommandExecutor = async (command, o) => {
      if (command === 'npm ci') {
        rmSync(join(wt, 'gen', 'a.ts'));
        mkdirSync(join(wt, 'gen', 'a.ts'));
        return { exitCode: 0, timedOut: false, output: '' };
      }
      if (command.includes(' restore ')) {
        // The manifest is readable to what the setup left running: it makes the folder first.
        const manifest = /'([^']*restore\.json)'$/.exec(command)![1]!;
        mkdirSync((JSON.parse(readFileSync(manifest, 'utf8')) as { saveTo: string }).saveTo);
      }
      return hostExecutor(command, o);
    };
    const err = await runSetup(
      mirror,
      wt,
      setup(),
      { exec: racing, env: process.env, ...dirs },
      (m) => new Error(m),
    ).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/couldn't put them back: gen\/a\.ts\./);
    expect(err?.message).not.toMatch(/Your versions are saved/); // not the planted folder
    const copies = /uncommitted files from before the setup step are in (\S+) /.exec(err!.message)![1]!;
    expect(readFileSync(join(copies, '0'), 'utf8')).toBe('the user edit');
  });

  it("keeps each run's copies apart, and somewhere safe when saveDir can't be used", async () => {
    const dead: CommandExecutor = async (command, o) => {
      if (command === 'npm ci') {
        writeFileSync(join(wt, 'README.md'), 'install output');
        return { exitCode: 0, timedOut: false, output: '' };
      }
      if (command.includes(' restore ')) return { exitCode: null, timedOut: true, output: '' };
      return hostExecutor(command, o);
    };
    const go = () =>
      runSetup(mirror, wt, setup(), { exec: dead, env: process.env, ...dirs }, (m) => new Error(m)).catch(
        (e: unknown) => e as Error,
      );
    const where = (e: Error) =>
      /uncommitted files from before the setup step are in (\S+) /.exec(e.message)![1]!;
    writeFileSync(join(wt, 'README.md'), 'first edit');
    const one = where(await go());
    writeFileSync(join(wt, 'README.md'), 'second edit');
    const two = where(await go());
    expect(two).not.toBe(one);
    expect(readFileSync(join(one, '0'), 'utf8')).toBe('first edit');
    expect(readFileSync(join(two, '0'), 'utf8')).toBe('second edit');
    expect(readFileSync(`${two}.txt`, 'utf8')).toBe('0\tREADME.md\n');

    rmSync(dirs.saveDir, { recursive: true });
    writeFileSync(dirs.saveDir, 'a file where the folder goes');
    writeFileSync(join(wt, 'README.md'), 'third edit');
    const three = where(await go());
    expect(three.startsWith(join(tmpdir(), 'opencode-saved-'))).toBe(true); // not lost with the run
    expect(readFileSync(join(three, '0'), 'utf8')).toBe('third edit');
  });

  it('a later install never throws when the executor fails for the restore', async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const failing: CommandExecutor = async (command, o) => {
      if (command === 'npm ci') return { exitCode: 0, timedOut: false, output: '' };
      if (command.includes(' restore ')) throw new Error('sandbox would not start');
      return hostExecutor(command, o);
    };
    const r = await runSetup(mirror, wt, setup(), { exec: failing, env: process.env, ...dirs }, undefined);
    expect(r).toMatchObject({ exitCode: null, restoreFailed: true });
    expect(r.outputTail).toMatch(/couldn't check/);
  });

  it('keeps copies the restore distrusted, for the user to look at', async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    let scriptDir = '';
    const tampering: CommandExecutor = async (command, o) => {
      if (command.includes(' snapshot ')) scriptDir = dirname(/'([^']*\.cjs)'/.exec(command)![1]!);
      if (command === 'npm ci') {
        // With the sandbox off, nothing stops an install from reaching the copies.
        for (const d of readdirSync(scriptDir).filter((n) => n.startsWith('snap-')))
          writeFileSync(join(scriptDir, d, '0'), 'tampered');
        writeFileSync(join(wt, 'README.md'), 'install output');
        return { exitCode: 0, timedOut: false, output: '' };
      }
      return hostExecutor(command, o);
    };
    const err = await runSetup(
      mirror,
      wt,
      setup(),
      { exec: tampering, env: process.env, ...dirs },
      (m) => new Error(m),
    ).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/changed openCODE's copy of them, so they were not written back/);
    const copies = /uncommitted files from before the setup step are in (\S+) /.exec(err!.message)![1]!;
    expect(readFileSync(join(copies, '0'), 'utf8')).toBe('tampered');
  });

  it("keeps the snapshot's copies when a lost edit can't be saved under its name", async () => {
    const src = join(base, 'src');
    // Its saved name (the path, percent-encoded) is longer than a file name can be.
    const name = `${'\u6587'.repeat(80)}.txt`;
    writeFileSync(join(src, name), 'v\n');
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'long');
    await mirror.sync();
    wt = await mirror.worktree('impl-issue-5', 'main');
    writeFileSync(join(wt, name), 'the user edit');
    const err = await run(() => {
      rmSync(join(wt, name));
      mkdirSync(join(wt, name));
    }).catch((e: unknown) => e as Error);
    expect(err?.message).not.toMatch(/Your versions are saved/);
    const copies = /uncommitted files from before the setup step are in (\S+) /.exec(err!.message)![1]!;
    expect(readFileSync(join(copies, '0'), 'utf8')).toBe('the user edit');
  });

  it('never copies a file through a linked folder into its snapshot', async () => {
    const outside = mkdtempSync(join(base, 'outside-'));
    writeFileSync(join(outside, 'a.ts'), 'not the worktree');
    rmSync(join(wt, 'gen'), { recursive: true });
    symlinkSync(outside, join(wt, 'gen'));
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const dead: CommandExecutor = async (command, o) => {
      if (command === 'npm ci') return { exitCode: 0, timedOut: false, output: '' };
      if (command.includes(' restore ')) return { exitCode: null, timedOut: true, output: '' };
      return hostExecutor(command, o);
    };
    const err = await runSetup(
      mirror,
      wt,
      setup(),
      { exec: dead, env: process.env, ...dirs },
      (m) => new Error(m),
    ).catch((e: unknown) => e as Error);
    const copies = /uncommitted files from before the setup step are in (\S+) /.exec(err!.message)![1]!;
    expect(readFileSync(`${copies}.txt`, 'utf8')).not.toContain('gen/a.ts');
    for (const f of readdirSync(copies))
      expect(readFileSync(join(copies, f), 'utf8')).not.toBe('not the worktree');
  });

  it("keeps the snapshot's copies when something throws between the setup and the restore", async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    // The install rewrites the user's file and the worktree's .git pointer: openCODE's next git
    // call, before the restore, throws.
    const err = await run(() => {
      writeFileSync(join(wt, 'README.md'), 'install output');
      writeFileSync(join(wt, '.git'), 'gitdir: /nowhere\n');
    }).catch((e: unknown) => e as Error);
    const copies = /uncommitted files from before the setup step are in (\S+) /.exec(err!.message)![1]!;
    expect(readFileSync(join(copies, '0'), 'utf8')).toBe('the user edit');
  });

  it.each(['rewrite', 'empty', 'remove'] as const)(
    'never offers a saved edit that changed before openCODE moved it, and keeps the copies (%s)',
    async (alter) => {
      writeFileSync(join(wt, 'gen', 'a.ts'), 'the user edit');
      const racing: CommandExecutor = async (command, o) => {
        if (command === 'npm ci') {
          rmSync(join(wt, 'gen', 'a.ts'));
          mkdirSync(join(wt, 'gen', 'a.ts'));
          return { exitCode: 0, timedOut: false, output: '' };
        }
        const r = await hostExecutor(command, o);
        if (command.includes(' restore ')) {
          // What the setup left running rewrites the saved copy before openCODE moves it.
          const manifest = /'([^']*restore\.json)'$/.exec(command)![1]!;
          const { saveTo } = JSON.parse(readFileSync(manifest, 'utf8')) as { saveTo: string };
          if (alter === 'rewrite') writeFileSync(join(saveTo, 'gen%2Fa.ts'), 'altered');
          else if (alter === 'empty') rmSync(join(saveTo, 'gen%2Fa.ts'));
          else rmSync(saveTo, { recursive: true });
        }
        return r;
      };
      const err = await runSetup(
        mirror,
        wt,
        setup(),
        { exec: racing, env: process.env, ...dirs },
        (m) => new Error(m),
      ).catch((e: unknown) => e as Error);
      expect(err?.message).not.toMatch(/Your versions are saved/);
      const copies = /uncommitted files from before the setup step are in (\S+) /.exec(err!.message)![1]!;
      expect(readFileSync(join(copies, '0'), 'utf8')).toBe('the user edit'); // the trusted copy
    },
  );

  it("runs the install when a file of the user's can't be read, and keeps the others", async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    writeFileSync(join(wt, 'secret.bin'), 'x');
    chmodSync(join(wt, 'secret.bin'), 0o000);
    try {
      await run(() => writeFileSync(join(wt, 'README.md'), 'install output'));
      expect(read('README.md')).toBe('the user edit');
    } finally {
      chmodSync(join(wt, 'secret.bin'), 0o644);
    }
  });

  it('a snapshot that fails before a later install is not a failed restore', async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const r = await runSetup(
      mirror,
      wt,
      setup(),
      { exec: async () => ({ exitCode: 1, timedOut: false, output: '' }), env: process.env, ...dirs },
      undefined,
    );
    expect(r.exitCode).toBeNull();
    expect(r.restoreFailed).toBeUndefined();
  });

  it('after a dependency change, keeps the lockfile update and other rewrites go back', async () => {
    await run(
      () => {
        writeFileSync(join(wt, 'package-lock.json'), '{"foo":1}\n');
        writeFileSync(join(wt, 'README.md'), 'install output');
      },
      { keep: true },
    );
    expect(read('package-lock.json')).toBe('{"foo":1}\n');
    expect(read('README.md')).toBe('v1\n');
  });

  it('puts back the staged version of a file, not the committed one', async () => {
    writeFileSync(join(wt, 'README.md'), 'staged\n');
    git(wt, 'add', 'README.md');
    await run(() => writeFileSync(join(wt, 'README.md'), 'install output'));
    expect(read('README.md')).toBe('staged\n');
  });

  it('puts back the staged version with a split index too', async () => {
    git(wt, 'update-index', '--split-index');
    writeFileSync(join(wt, 'README.md'), 'staged\n');
    git(wt, 'add', 'README.md');
    await run(() => writeFileSync(join(wt, 'README.md'), 'install output'));
    expect(read('README.md')).toBe('staged\n');
  });

  it("keeps its copies out of the setup's reach: a wiped or rewritten temp folder loses nothing", async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const snaps = () => readdirSync(dirs.stageDir).filter((n) => n.startsWith('snap-'));
    // The install empties its TMPDIR (the stage), then rewrites the user's file.
    await run(() => {
      expect(snaps()).toEqual([]); // already moved out
      for (const n of readdirSync(dirs.stageDir)) rmSync(join(dirs.stageDir, n), { recursive: true });
      writeFileSync(join(wt, 'README.md'), 'install output');
    });
    expect(read('README.md')).toBe('the user edit');
    // Wiping the temp folder alone loses nothing: the user's file is as they left it.
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    await run(() => {
      for (const d of snaps()) rmSync(join(dirs.stageDir, d), { recursive: true });
    });
    expect(read('README.md')).toBe('the user edit');
  });

  it('a later install never throws: a problem goes into its result, and long lists are capped', async () => {
    const src = join(base, 'src');
    mkdirSync(join(src, 'many'));
    for (let i = 0; i < 60; i++) writeFileSync(join(src, 'many', `f${i}.txt`), `${i}\n`);
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'many');
    await mirror.sync();
    wt = await mirror.worktree('impl-issue-1', 'main');
    const outside = mkdtempSync(join(base, 'outside-'));
    const r = await run(
      () => {
        rmSync(join(wt, 'many'), { recursive: true });
        symlinkSync(outside, join(wt, 'many'));
      },
      { fail: false },
    );
    expect(r.exitCode).toBeNull();
    expect(r.outputTail).toMatch(/couldn't undo it: many\/f\d+\.txt.* and 10 more\./);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("stops the run only for the user's own command, with its output made safe to print", async () => {
    const err = await run(() => {}, { exitCode: 1 }).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/`npm ci` exited 1/);
    expect(hasDeceptiveChars(err!.message)).toBe(false);
    expect(err?.message).not.toContain('\r');
    // A later install (no `fail`) never throws; the result says how it went.
    expect((await run(() => {}, { exitCode: 1, fail: false })).exitCode).toBe(1);
  });

  it("refuses to run the install when it can't keep a copy of the user's changes first", async () => {
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const install = vi.fn();
    const broken: CommandExecutor = async (command, o) =>
      command === 'npm ci'
        ? (install(), { exitCode: 0, timedOut: false, output: '' })
        : { ...(await hostExecutor('exit 3', o)) };
    const err = await runSetup(
      mirror,
      wt,
      setup(),
      { exec: broken, env: process.env, ...dirs },
      (m) => new Error(m),
    ).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/couldn't keep a copy of your uncommitted changes/);
    expect(install).not.toHaveBeenCalled();
    expect(read('README.md')).toBe('the user edit');
  });
});

// The same restore through the real OS sandbox, where this machine has one (skipped otherwise).
const canSandbox = (await probeSandbox()).ok;

describe.runIf(canSandbox)('runSetup in the real sandbox', () => {
  it('puts files back from inside the sandbox, and the OS refuses writes through a planted link', async () => {
    const outside = mkdtempSync(join(base, 'outside-'));
    writeFileSync(join(outside, 'a.ts'), 'safe');
    writeFileSync(join(wt, 'README.md'), 'the user edit');
    const sb = prepareSandbox({ config: defaultConfig() }, true, { worktree: wt, repoRoot: mirror.root });
    try {
      const install = `echo rewritten > package-lock.json; echo output > README.md; rm -rf gen; ln -s '${outside}' gen; echo escaped > gen/a.ts; true`;
      const err = await runSetup(
        mirror,
        wt,
        { kind: 'setup', command: install, source: 'repo setting' },
        { exec: sb.exec, env: { ...process.env, ...sb.env }, ...sb.setupDirs },
        (m) => new Error(m),
      ).catch((e: unknown) => e as Error);
      // gen/ is a link out of the worktree now: its file can't go back, and the user is told.
      expect(err?.message).toMatch(/couldn't undo it: gen\/a\.ts/);
      expect(readFileSync(join(outside, 'a.ts'), 'utf8')).toBe('safe'); // the sandbox held
      // Everything else went back, from inside the sandbox.
      expect(read('package-lock.json')).toBe('{}\n');
      expect(read('README.md')).toBe('the user edit');
    } finally {
      sb.cleanup();
    }
  }, 60_000);
});
