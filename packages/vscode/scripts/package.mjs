// Package the extension as a .vsix for local install (`code --install-extension`).
// vsce needs an unscoped name and no workspace deps, so this stages the esbuild bundle (which
// already inlines `@opencode/core/rpc`) with a packaging manifest, outside the npm workspace.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(here, '../..');
const dryRun = process.argv.includes('--dry-run');
if (!existsSync(join(here, 'bundle/extension.cjs'))) {
  console.error('No bundle: run `npm run build` first.');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
const manifest = { ...pkg, name: 'opencode' };
for (const key of ['dependencies', 'devDependencies', 'scripts', 'private']) delete manifest[key];
const out = join(root, `opencode-${pkg.version}.vsix`);
const stage = mkdtempSync(join(tmpdir(), 'opencode-vsix-'));
try {
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2));
  mkdirSync(join(stage, 'bundle'));
  copyFileSync(join(here, 'bundle/extension.cjs'), join(stage, 'bundle/extension.cjs'));
  copyFileSync(join(root, 'LICENSE'), join(stage, 'LICENSE'));
  copyFileSync(join(root, 'README.md'), join(stage, 'README.md'));
  if (existsSync(join(here, 'media'))) cpSync(join(here, 'media'), join(stage, 'media'), { recursive: true });
  const vsce = join(root, 'node_modules/.bin/vsce');
  const args = dryRun
    ? ['ls', '--no-dependencies']
    : ['package', '--no-dependencies', '--allow-missing-repository', '--out', out];
  const listed = execFileSync(vsce, args, {
    cwd: stage,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (dryRun) {
    const files = listed.split('\n').filter(Boolean).sort();
    process.stdout.write(`${files.join('\n')}\n`);
    if (!files.includes('bundle/extension.cjs')) throw new Error('bundle missing from the package');
    process.stdout.write(`vsce dry run ok (${files.length} files)\n`);
  } else {
    process.stdout.write(`Packaged ${out}\nInstall: code --install-extension ${out}\n`);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
