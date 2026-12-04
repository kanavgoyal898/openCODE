import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const src = readFileSync(new URL('./extension.ts', import.meta.url), 'utf8');

/** Command ids registered in extension.ts (both `run('x', …)` and `['x', …]` table entries). */
const registered = new Set([...src.matchAll(/(?:run\(|\[)'(opencode\.[A-Za-z]+)'/g)].map((m) => m[1]));
const declared = new Set<string>(pkg.contributes.commands.map((c: { command: string }) => c.command));

describe('extension manifest', () => {
  it('declares exactly the commands the extension registers', () => {
    expect([...registered].sort()).toEqual([...declared].sort());
  });

  it('only references declared commands in menus and views', () => {
    const builtIn = new Set(['opencode.items.focus']);
    for (const [menu, entries] of Object.entries(
      pkg.contributes.menus as Record<string, { command: string }[]>,
    )) {
      for (const e of entries)
        expect(declared.has(e.command) || builtIn.has(e.command), `${menu}: ${e.command}`).toBe(true);
    }
    expect(pkg.contributes.views.opencode.map((v: { id: string }) => v.id)).toContain('opencode.items');
  });

  it('bundles to the declared entry point without native modules', () => {
    expect(pkg.main).toBe('./bundle/extension.cjs');
    expect(Object.keys(pkg.dependencies)).toEqual(['@opencode/core']);
  });
});
