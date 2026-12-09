#!/usr/bin/env node
/**
 * Build the self-contained package attached to each GitHub Release (ADR 0012):
 *
 *   npm install -g https://github.com/kanavgoyal898/openCODE/releases/latest/download/opencode.tgz
 *
 * Layout: the CLI's `dist/` at the top, with `@opencode/core` and `@opencode/daemon` (workspace
 * packages that are never published; the names on npm belong to someone else) as plain folders
 * under `lib/`. Their `@opencode/...` imports are rewritten to relative paths, so npm sees only
 * the third-party dependencies, which it installs from the registry as usual (better-sqlite3 with
 * its prebuilt binaries). Core keeps its own layout, so its migrations (`../../drizzle` from
 * `dist/db/`) are found as in development.
 *
 * Run after `npm run build`. Writes `opencode.tgz` and `opencode-<version>.tgz` to the out dir.
 * Usage: node scripts/pack-release.mjs [outDir]   (default: out/release)
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The package name users get: only the folder npm installs into; it is never on the registry. */
export const PACKAGE_NAME = '@kanavgoyal898/opencode';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(process.argv[2] ?? join(root, 'out', 'release'));
const read = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'));

const pkgs = {
  cli: read('packages/cli/package.json'),
  core: read('packages/core/package.json'),
  daemon: read('packages/daemon/package.json'),
};
const version = pkgs.cli.version;
for (const [name, p] of Object.entries(pkgs))
  if (p.version !== version) throw new Error(`packages/${name} is ${p.version}, the CLI is ${version}`);
for (const p of ['packages/cli/dist/bin.js', 'packages/daemon/dist/bin.js', 'packages/core/dist/index.js'])
  if (!existsSync(join(root, p))) throw new Error(`${p} is missing: run \`npm run build\` first`);

/** Third-party dependencies of all three, one range each (a conflict is an error, not a guess). */
const dependencies = {};
for (const [name, p] of Object.entries(pkgs)) {
  for (const [dep, range] of Object.entries(p.dependencies ?? {})) {
    if (dep.startsWith('@opencode/')) continue;
    if (dependencies[dep] && dependencies[dep] !== range)
      throw new Error(`${dep}: ${dependencies[dep]} elsewhere but ${range} in packages/${name}`);
    dependencies[dep] = range;
  }
}

const stage = join(outDir, 'stage');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// Only what runs: JavaScript (and its source maps, for readable stack traces). No type files.
const keep = (src) => !/\.d\.ts(\.map)?$/.test(src);
cpSync(join(root, 'packages/cli/dist'), join(stage, 'dist'), { recursive: true, filter: keep });
cpSync(join(root, 'packages/core/dist'), join(stage, 'lib/core/dist'), { recursive: true, filter: keep });
cpSync(join(root, 'packages/core/drizzle'), join(stage, 'lib/core/drizzle'), { recursive: true });
cpSync(join(root, 'packages/daemon/dist'), join(stage, 'lib/daemon/dist'), { recursive: true, filter: keep });

/** Where each workspace import now lives in the package. */
const TARGETS = {
  '@opencode/core': 'lib/core/dist/index.js',
  '@opencode/core/rpc': 'lib/core/dist/rpc/index.js',
  '@opencode/daemon': 'lib/daemon/dist/index.js',
  '@opencode/daemon/bin': 'lib/daemon/dist/bin.js',
};
// Any quoted `@opencode/...` string: each must be in TARGETS, or the build fails.
const SPECIFIER = /(['"])(@opencode\/[^'"\s]+)\1/g;

function* jsFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* jsFiles(p);
    else if (e.name.endsWith('.js')) yield p;
  }
}

let rewritten = 0;
for (const file of jsFiles(stage)) {
  const src = readFileSync(file, 'utf8');
  const out = src.replace(SPECIFIER, (_m, q, spec) => {
    const target = TARGETS[spec];
    if (!target) throw new Error(`${relative(stage, file)}: unknown workspace import ${spec}`);
    rewritten++;
    let rel = relative(dirname(file), join(stage, target));
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return `${q}${rel}${q}`;
  });
  if (out !== src) writeFileSync(file, out);
}
if (!rewritten) throw new Error('no workspace imports were rewritten: has the layout changed?');

cpSync(join(root, 'LICENSE'), join(stage, 'LICENSE'));
writeFileSync(
  join(stage, 'README.md'),
  `# openCODE ${version}\n\nWatch GitHub repos and get Claude-drafted plans for new issues and PRs (draft-only).\n\n` +
    'Run `opencode` to open the dashboard. The user guide: ' +
    'https://github.com/kanavgoyal898/openCODE/blob/main/docs/USER_GUIDE.md\n',
);
writeFileSync(
  join(stage, 'package.json'),
  JSON.stringify(
    {
      name: PACKAGE_NAME,
      version,
      description:
        'Watch GitHub repos and get Claude-drafted plans, drafts and fixes for new issues and PRs, all draft-only.',
      license: 'MIT',
      repository: { type: 'git', url: 'git+https://github.com/kanavgoyal898/openCODE.git' },
      homepage: 'https://github.com/kanavgoyal898/openCODE#readme',
      type: 'module',
      engines: { node: '>=24' },
      bin: { opencode: 'dist/bin.js' },
      files: ['dist', 'lib'],
      dependencies,
      // Shipped inside the package, so npm installs exactly these and fetches nothing (see below).
      bundleDependencies: Object.keys(dependencies),
    },
    null,
    2,
  ) + '\n',
);

/**
 * Ship every dependency, direct and transitive, at the version in the root package-lock.json (the
 * one CI tested). npm ignores an npm-shrinkwrap.json in a tarball installed by URL, so instead the
 * exact tree is installed into the staging folder and bundled. better-sqlite3 ships its prebuilt
 * binaries for every platform inside its own package, so nothing needs building at install time.
 * Entries are found the way Node resolves them: the nearest `node_modules/<dep>` upwards.
 */
const lock = read('package-lock.json').packages;
function locate(from, dep) {
  for (let dir = from; ;) {
    const at = `${dir ? `${dir}/` : ''}node_modules/${dep}`;
    if (lock[at]) return at;
    if (!dir) return undefined;
    const i = dir.lastIndexOf('/node_modules/');
    dir = i === -1 ? '' : dir.slice(0, i);
  }
}
const pinned = {};
const pending = Object.keys(pkgs).map((n) => [`packages/${n}`, pkgs[n].dependencies ?? {}, {}]);
while (pending.length) {
  const [from, deps, optional] = pending.pop();
  for (const dep of Object.keys({ ...deps, ...optional })) {
    if (dep.startsWith('@opencode/')) continue;
    const at = locate(from, dep);
    if (!at) {
      if (dep in optional) continue; // an optional or peer dependency nothing installed
      throw new Error(`${dep} (needed by ${from}) is not in package-lock.json: run \`npm install\``);
    }
    if (at.startsWith('packages/'))
      throw new Error(`${at}: nested in a workspace, which the package can't mirror`);
    if (pinned[at]) continue;
    // Dev-only in the root lockfile: an optional peer (e.g. a drizzle driver's types) nothing at runtime uses.
    if (lock[at].dev) {
      if (dep in optional) continue;
      throw new Error(`${at} is a runtime dependency of ${from} but dev-only in package-lock.json`);
    }
    const { devOptional, ...entry } = lock[at];
    if (devOptional) entry.optional = true;
    if (entry.hasInstallScript)
      throw new Error(`${at} has an install script, which a bundled package can't run`);
    pinned[at] = entry;
    pending.push([
      at,
      entry.dependencies ?? {},
      { ...entry.optionalDependencies, ...entry.peerDependencies },
    ]);
  }
}
const sorted = Object.fromEntries(Object.entries(pinned).sort(([a], [b]) => a.localeCompare(b)));
const stageLock = {
  name: PACKAGE_NAME,
  version,
  lockfileVersion: 3,
  requires: true,
  packages: { '': { name: PACKAGE_NAME, version, license: 'MIT', dependencies }, ...sorted },
};
writeFileSync(join(stage, 'package-lock.json'), JSON.stringify(stageLock, null, 2) + '\n');
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--silent'], {
  cwd: stage,
  stdio: 'inherit',
});
for (const [at, e] of Object.entries(sorted)) {
  const p = join(stage, at, 'package.json');
  if (!existsSync(p)) {
    if (e.optional) continue;
    throw new Error(`${at} was not installed into the package`);
  }
  const got = JSON.parse(readFileSync(p, 'utf8')).version;
  if (got !== e.version) throw new Error(`${at}: installed ${got}, locked ${e.version}`);
}
// What the smoke test checks the installed package against.
writeFileSync(
  join(outDir, 'pinned.json'),
  JSON.stringify(Object.fromEntries(Object.entries(sorted).map(([at, e]) => [at, e.version])), null, 2) +
    '\n',
);

const packed = execFileSync('npm', ['pack', '--silent', '--pack-destination', outDir], {
  cwd: stage,
  encoding: 'utf8',
})
  .trim()
  .split('\n')
  .at(-1);
const versioned = join(outDir, `opencode-${version}.tgz`);
renameSync(join(outDir, packed), versioned);
cpSync(versioned, join(outDir, 'opencode.tgz'));
rmSync(stage, { recursive: true, force: true });
process.stdout.write(`${join(outDir, 'opencode.tgz')}\n${versioned}\n`);
