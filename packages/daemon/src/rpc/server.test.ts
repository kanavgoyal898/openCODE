import { chmodSync, mkdtempSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { InstructionsError, NotFoundError } from '@opencode/core';
import {
  ConnectionClosedError,
  DaemonUnavailableError,
  PROTOCOL_VERSION,
  RpcClient,
  RpcError,
  RpcErrorCode,
  RpcTimeoutError,
} from '@opencode/core/rpc';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mapError } from './errors.js';
import { DaemonAlreadyRunningError, RpcServer, type Handler } from './server.js';

let sock: string;
let server: RpcServer;
let clients: RpcClient[];
let logs: string[];

const handlers: Record<string, Handler> = {
  echo: (p) => p,
  sleep: async (p) => {
    const { ms, v } = p as { ms: number; v: string };
    await new Promise((r) => setTimeout(r, ms));
    return v;
  },
  missing: () => {
    throw new NotFoundError('repo', 'o/r');
  },
  invalid: (p) => z.object({ id: z.number() }).parse(p),
  boom: () => {
    throw new Error('secret internals at /Users/x');
  },
  ctx: (_p, ctx) => ctx.client,
};

async function start(h = handlers) {
  server = new RpcServer(h, { daemonVersion: '9.9.9', mapError, log: (l) => logs.push(l) });
  await server.listen(sock);
}
async function client(name = 'test/1') {
  const c = await RpcClient.connect(sock, { client: name });
  clients.push(c);
  return c;
}
/** Raw socket exchange for protocol-level tests. */
function raw(lines: string[]): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const s = connect(sock);
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString();
      const msgs = buf.split('\n').filter(Boolean);
      if (msgs.length >= lines.length) {
        s.destroy();
        resolve(msgs.map((m) => JSON.parse(m)));
      }
    });
    s.on('error', reject);
    s.on('connect', () => s.write(lines.map((l) => `${l}\n`).join('')));
  });
}

beforeEach(async () => {
  sock = join(mkdtempSync(join(tmpdir(), 'oc-rpc-')), 'd.sock');
  clients = [];
  logs = [];
  await start();
});
afterEach(async () => {
  for (const c of clients) c.close();
  await server.close();
});

describe('RpcServer + RpcClient', () => {
  it('handshakes, reports the daemon version, and calls handlers with the client name', async () => {
    const c = await client('cli/0.1.0');
    expect(c.server).toEqual({ protocolVersion: PROTOCOL_VERSION, daemonVersion: '9.9.9', pid: process.pid });
    expect(await c.call('echo', { a: [1, 'x'] })).toEqual({ a: [1, 'x'] });
    expect(await c.call('ctx')).toBe('cli/0.1.0');
  });

  it('creates an owner-only socket in an owner-only directory, even if the dir existed', async () => {
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    await server.close();
    chmodSync(dirname(sock), 0o755);
    await start();
    expect(statSync(dirname(sock)).mode & 0o777).toBe(0o700);
  });

  it('survives a close listener that throws', async () => {
    const c = await client();
    c.onClose(() => {
      throw new Error('listener bug');
    });
    const closed = new Promise<void>((r) => c.onClose(() => r()));
    await server.close();
    await closed; // no uncaught exception, later listeners still run
  });

  it('drops a connection that sends an oversized message, without further replies', async () => {
    const replies = await new Promise<string>((resolve) => {
      const s = connect(sock);
      let buf = '';
      s.on('data', (d) => (buf += d.toString()));
      s.on('close', () => resolve(buf));
      s.on('error', () => {});
      s.on('connect', () => {
        const chunk = 'x'.repeat(1024 * 1024);
        for (let i = 0; i < 40; i++) s.write(chunk);
        s.end();
      });
    });
    expect(replies.split('\n').filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(replies.split('\n')[0]!).error.message).toMatch(/too large/);
  });

  it('requires hello first and rejects other protocol versions', async () => {
    const [noHello, badVersion] = (await raw([
      '{"jsonrpc":"2.0","id":1,"method":"echo","params":1}',
      `{"jsonrpc":"2.0","id":2,"method":"hello","params":{"protocolVersion":${PROTOCOL_VERSION + 1},"client":"x"}}`,
    ])) as { error: { code: number; message: string } }[];
    expect(noHello!.error.code).toBe(RpcErrorCode.Protocol);
    expect(badVersion!.error).toMatchObject({
      code: RpcErrorCode.Protocol,
      message: expect.stringMatching(/mismatch/),
      data: { pid: process.pid }, // lets an incompatible CLI still stop/restart this daemon
    });
  });

  it('maps errors: typed core errors keep message+type; zod → invalid params; internals hidden', async () => {
    const c = await client();
    await expect(c.call('missing')).rejects.toMatchObject({
      code: RpcErrorCode.NotFound,
      type: 'NotFoundError',
      message: expect.stringContaining('o/r'),
    });
    await expect(c.call('invalid', { id: 'x' })).rejects.toMatchObject({ code: RpcErrorCode.InvalidParams });
    const err = (await c.call('boom').catch((e: unknown) => e)) as RpcError;
    expect(err).toBeInstanceOf(RpcError);
    expect(err.code).toBe(RpcErrorCode.Internal);
    expect(err.message).not.toContain('secret');
    expect(logs.join('\n')).toContain('secret internals'); // full detail stays in the daemon log
    await expect(c.call('nope')).rejects.toMatchObject({ code: RpcErrorCode.MethodNotFound });
    await expect(c.call('toString')).rejects.toMatchObject({ code: RpcErrorCode.MethodNotFound });
  });

  it('answers concurrent calls independently (a slow call does not block a fast one)', async () => {
    const c = await client();
    const order: string[] = [];
    await Promise.all([
      c.call('sleep', { ms: 80, v: 'slow' }).then((v) => order.push(v as string)),
      c.call('sleep', { ms: 1, v: 'fast' }).then((v) => order.push(v as string)),
    ]);
    expect(order).toEqual(['fast', 'slow']);
  });

  it('delivers notifications only to subscribers', async () => {
    const a = await client();
    const b = await client();
    const got: [string, string, unknown][] = [];
    a.onNotification((m, p) => got.push(['a', m, p]));
    b.onNotification((m, p) => got.push(['b', m, p]));
    await a.call('subscribe');
    server.notify('item.updated', { id: 1 });
    await a.call('echo', 0); // round-trip so the notification has arrived
    await b.call('echo', 0);
    expect(got).toEqual([['a', 'item.updated', { id: 1 }]]);
  });

  it('answers malformed input with JSON-RPC errors', async () => {
    const [parse, invalid] = (await raw(['{nope', '{"jsonrpc":"2.0","id":1}'])) as {
      error: { code: number };
    }[];
    expect(parse!.error.code).toBe(RpcErrorCode.ParseError);
    expect(invalid!.error.code).toBe(RpcErrorCode.InvalidRequest);
  });

  it('times out a call on request, and rejects pending calls when the daemon goes away', async () => {
    const c = await client();
    await expect(c.call('sleep', { ms: 200, v: 'x' }, { timeoutMs: 20 })).rejects.toBeInstanceOf(
      RpcTimeoutError,
    );
    const pending = c.call('sleep', { ms: 5000, v: 'x' });
    const closed = new Promise<void>((r) => c.onClose(() => r()));
    await server.close();
    await expect(pending).rejects.toBeInstanceOf(ConnectionClosedError);
    await closed;
    await expect(c.call('echo', 1)).rejects.toBeInstanceOf(ConnectionClosedError);
  });
});

describe('mapError', () => {
  it("shows instructions that can't be used as a failure the user can fix, with its message", () => {
    const e = mapError(new InstructionsError('The instructions are longer than 4000 characters (4001).'));
    expect(e).toMatchObject({
      code: RpcErrorCode.Failed,
      message: 'The instructions are longer than 4000 characters (4001).',
      data: { type: 'InstructionsError' },
    });
  });
});

describe('socket lifecycle', () => {
  it('refuses to start over a live daemon', async () => {
    const second = new RpcServer(handlers, { daemonVersion: 'x' });
    await expect(second.listen(sock)).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
  });

  it('is exclusive at startup: of two concurrent starts exactly one wins', async () => {
    await server.close();
    const a = new RpcServer(handlers, { daemonVersion: 'a' });
    const b = new RpcServer(handlers, { daemonVersion: 'b' });
    const results = await Promise.allSettled([a.listen(sock), b.listen(sock)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: expect.any(DaemonAlreadyRunningError),
    });
    await a.close();
    await b.close();
    await start(); // the loser's close() must not have removed the winner's lock or socket
  });

  it('takes over a stale lock whose pid is gone, or that is old with nobody listening', async () => {
    await server.close();
    writeFileSync(`${sock}.lock`, '999999999');
    await start();
    await server.close();
    writeFileSync(`${sock}.lock`, String(process.ppid)); // live pid (pid reuse), but old and no listener
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${sock}.lock`, old, old);
    await start();
  });

  it('replaces a stale socket file left by a crashed daemon', async () => {
    await server.close();
    writeFileSync(sock, ''); // stale leftover, nobody listening
    await start();
    expect(await (await client()).call('echo', 'ok')).toBe('ok');
  });

  it('reports a clear error when no daemon is running', async () => {
    await server.close();
    await expect(RpcClient.connect(sock, { client: 't' })).rejects.toBeInstanceOf(DaemonUnavailableError);
  });
});
