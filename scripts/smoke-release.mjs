#!/usr/bin/env node
/**
 * Install the release package into an empty prefix and use it, the way a user would: the
 * `opencode` command, its bundled daemon (started from the installed copy, not this checkout)
 * and the database migrations. Nothing reaches GitHub or Claude.
 *
 * Usage: node scripts/smoke-release.mjs out/release/opencode.tgz
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const tgz = resolve(process.argv[2] ?? 'out/release/opencode.tgz');
const version = JSON.parse(
  readFileSync(new URL('../packages/cli/package.json', import.meta.url), 'utf8'),
).version;
const base = realpathSync(mkdtempSync(join(tmpdir(), 'oc-smoke-')));
const prefix = join(base, 'prefix');
const home = join(base, 'h'); // short: unix socket paths are limited to ~104 bytes
const env = {
  ...process.env,
  OPENCODE_HOME: home,
  GITHUB_TOKEN: 'smoke-test-token-never-used',
  NO_COLOR: '1',
};
const step = (msg) => process.stdout.write(`smoke: ${msg}\n`);

let opencode;
const run = (...args) => execFileSync(opencode, args, { env, encoding: 'utf8', timeout: 60_000 }).trim();
try {
  step(`installing ${tgz}`);
  // Offline, with an empty cache: the package must need nothing from the registry.
  const npmArgs = ['install', '--global', '--prefix', prefix, '--offline', '--cache', join(base, 'cache')];
  execFileSync('npm', [...npmArgs, '--no-audit', '--no-fund', tgz], {
    stdio: 'inherit',
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  opencode = join(prefix, 'bin', 'opencode');

  const v = run('--version');
  if (v !== version) throw new Error(`--version printed ${v}, expected ${version}`);
  step(`opencode --version: ${v}`);

  // Starts the bundled daemon, which opens the database and runs every migration.
  const status = run('status');
  if (!status.includes(`daemon ${version}`)) throw new Error(`unexpected status:\n${status}`);
  step('status: the bundled daemon started');

  const installed = realpathSync(join(prefix, 'lib', 'node_modules', '@kanavgoyal898', 'opencode'));
  step(`installed in ${installed}`);
  // The daemon process must be the installed copy, never a checkout's.
  const pid = /pid (\d+)/.exec(status)?.[1];
  const cmd = pid ? execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }) : '';
  if (!cmd.includes(join(installed, 'lib', 'daemon', 'dist', 'bin.js')))
    throw new Error(`the daemon (pid ${pid}) is not the installed one: ${cmd}`);
  step(`daemon pid ${pid} runs the installed copy`);
  // The dashboard is loaded on demand: its modules (Ink, React) must resolve too.
  execFileSync(
    process.execPath,
    ['-e', `await import(${JSON.stringify(join(installed, 'dist', 'dashboard', 'index.js'))})`],
    {
      env,
    },
  );
  step('dashboard modules load');

  if (run('config', 'get', 'analysis.auto') !== 'off') throw new Error('config get failed');
  const repos = run('repos');
  if (!repos.includes('No repositories')) throw new Error(`unexpected repos output:\n${repos}`);
  step('repos: empty, as expected');

  // Every bundled dependency is installed at the version pack-release.mjs locked (the one CI tested).
  const pinned = JSON.parse(readFileSync(join(dirname(tgz), 'pinned.json'), 'utf8'));
  let checked = 0;
  for (const [at, want] of Object.entries(pinned)) {
    const p = join(installed, at, 'package.json');
    if (!existsSync(p)) continue; // optional, not for this platform
    const got = JSON.parse(readFileSync(p, 'utf8')).version;
    if (got !== want) throw new Error(`${at}: installed ${got}, pinned ${want}`);
    checked++;
  }
  step(`dependencies: ${checked} installed at their pinned versions`);
  run('db', 'export', '-o', join(base, 'backup.json'));
  step('db export: ok');
} finally {
  try {
    if (opencode) run('daemon', 'stop');
  } catch {
    // already stopped
  }
  rmSync(base, { recursive: true, force: true });
}
step('passed');
