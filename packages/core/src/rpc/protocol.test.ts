import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { classify, encode, LineDecoder, RpcError, RpcErrorCode } from './protocol.js';

describe('LineDecoder', () => {
  it('reassembles lines split across chunks, including multi-byte characters', () => {
    const d = new LineDecoder();
    const bytes = new TextEncoder().encode(
      encode({ jsonrpc: '2.0', method: 'x', params: { s: 'héllo 👩‍💻' } }),
    );
    const out: string[] = [];
    for (let i = 0; i < bytes.length; i += 3) out.push(...d.push(bytes.slice(i, i + 3)));
    expect(out.map((l) => JSON.parse(l))).toEqual([
      { jsonrpc: '2.0', method: 'x', params: { s: 'héllo 👩‍💻' } },
    ]);
  });
  it('returns several messages from one chunk and skips blank lines', () => {
    expect(new LineDecoder().push('{"a":1}\n\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
  });
  it('rejects an oversized line', () => {
    expect(() => new LineDecoder(10).push('x'.repeat(11))).toThrow(RpcError);
  });
});

describe('classify', () => {
  it('distinguishes requests, notifications and responses; rejects junk', () => {
    expect(classify({ jsonrpc: '2.0', id: 1, method: 'm' })?.kind).toBe('request');
    expect(classify({ jsonrpc: '2.0', method: 'm' })?.kind).toBe('notification');
    expect(classify({ jsonrpc: '2.0', id: 1, result: null })?.kind).toBe('response');
    expect(classify({ jsonrpc: '2.0', id: null, error: { code: 1, message: 'x' } })?.kind).toBe('response');
    for (const junk of [null, 1, {}, { jsonrpc: '1.0', id: 1, method: 'm' }, { jsonrpc: '2.0', id: 1 }]) {
      expect(classify(junk)).toBeNull();
    }
  });
});

describe('RpcError', () => {
  it('serialises code, message and data', () => {
    const e = new RpcError(RpcErrorCode.NotFound, 'nope', { type: 'NotFoundError' });
    expect(e.toJSON()).toEqual({ code: -32001, message: 'nope', data: { type: 'NotFoundError' } });
    expect(e.type).toBe('NotFoundError');
  });
});

describe('@opencode/core/rpc purity', () => {
  it('imports only node: builtins and modules inside rpc/ (VS Code bundles it)', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(join(dir, file), 'utf8');
      for (const m of src.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
        const spec = m[1]!;
        if (spec.startsWith('node:')) continue;
        expect(spec, `${file} imports ${spec}`).toMatch(/^\.\/[\w-]+\.js$/);
        visit(spec.slice(2).replace(/\.js$/, '.ts'));
      }
    };
    visit('index.ts');
    expect([...seen].sort()).toEqual(['client.ts', 'index.ts', 'protocol.ts']);
  });
});
