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
const SPECIFIER = /(['"])(@opencode\/[a-z]+(?:\/[a-z]+)?)\1/g;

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
    },
    null,
    2,
  ) + '\n',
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
