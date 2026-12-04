import { mkdtempSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encode, LineDecoder, PROTOCOL_VERSION } from '@opencode/core/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connection } from './connection.js';

/**
 * Minimal JSON-RPC server speaking the daemon's wire protocol (hello, subscribe, ping), so the
 * extension's tests don't depend on @opencode/daemon (and its native SQLite module).
 */
class FakeDaemon {
  private server: Server | null = null;
  private readonly subs = new Set<Socket>();
  private readonly all = new Set<Socket>();
  get openSockets() {
    return this.all.size;
  }
  get subscriberCount() {
    return this.subs.size;
  }
  listen(sock: string): Promise<void> {
    this.server = createServer((socket) => {
      const decoder = new LineDecoder();
      this.all.add(socket);
      socket.on('close', () => {
        this.subs.delete(socket);
        this.all.delete(socket);
      });
      socket.on('data', (chunk) => {
        for (const line of decoder.push(chunk)) {
          const msg = JSON.parse(line) as { id: number; method: string };
          const result =
            msg.method === 'hello'
              ? { protocolVersion: PROTOCOL_VERSION, daemonVersion: '1.0.0', pid: process.pid }
              : msg.method === 'ping'
                ? 'pong'
                : null;
          if (msg.method === 'subscribe') this.subs.add(socket);
          socket.write(encode({ jsonrpc: '2.0', id: msg.id, result }));
        }
      });
    });
    return new Promise((resolve) => this.server!.listen(sock, resolve));
  }
  notify(method: string, params: unknown) {
    for (const s of this.subs) s.write(encode({ jsonrpc: '2.0', method, params }));
  }
  close(): Promise<void> {
    for (const s of this.all) s.destroy();
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

const servers: FakeDaemon[] = [];
const conns: Connection[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) c.dispose();
  for (const s of servers.splice(0)) await s.close();
});

function server() {
  const s = new FakeDaemon();
  servers.push(s);
  return s;
}

describe('Connection', () => {
  it('starts the daemon on demand, subscribes and receives events', async () => {
    const sock = join(mkdtempSync(join(tmpdir(), 'oc-vs-')), 's.sock');
    const s = server();
    const startDaemon = vi.fn(async () => s.listen(sock));
    const c = new Connection({ socketPath: sock, client: 'vscode/test', startDaemon });
    conns.push(c);
    const states: string[] = [];
    c.onState((st) => states.push(st));
    const events: string[] = [];
    c.onEvent((m) => events.push(m));

    expect(await c.call('ping')).toBe('pong');
    expect(startDaemon).toHaveBeenCalledOnce();
    expect(states).toEqual(['connecting', 'connected']);
    await vi.waitFor(() => expect(s.subscriberCount).toBe(1));
    s.notify('item.changed', { itemId: 1 });
    await vi.waitFor(() => expect(events).toEqual(['item.changed']));
  });

  it('reconnects after the daemon restarts', async () => {
    const sock = join(mkdtempSync(join(tmpdir(), 'oc-vs-')), 's.sock');
    let s = server();
    await s.listen(sock);
    const c = new Connection({
      socketPath: sock,
      client: 'vscode/test',
      startDaemon: async () => {},
      minDelayMs: 20,
      maxDelayMs: 50,
    });
    conns.push(c);
    await c.ensure();
    await s.close();
    servers.splice(servers.indexOf(s), 1);
    await vi.waitFor(() => expect(c.state).toBe('disconnected'));
    s = server();
    await s.listen(sock);
    await vi.waitFor(() => expect(c.state).toBe('connected'), { timeout: 3000 });
    expect(await c.call('ping')).toBe('pong');
  });

  it('closes the socket when setup fails after connecting', async () => {
    const sock = join(mkdtempSync(join(tmpdir(), 'oc-vs-')), 's.sock');
    const s = server();
    await s.listen(sock);
    const c = new Connection({
      socketPath: sock,
      client: 'vscode/test',
      startDaemon: async () => {},
      minDelayMs: 10_000,
    });
    conns.push(c);
    const pending = c.ensure();
    c.dispose(); // deactivated while the handshake is in flight
    await expect(pending).rejects.toThrow(/disposed/);
    await vi.waitFor(() => expect(s.openSockets).toBe(0));
  });

  it('reports a start failure and stays disconnected', async () => {
    const sock = join(mkdtempSync(join(tmpdir(), 'oc-vs-')), 's.sock');
    const c = new Connection({
      socketPath: sock,
      client: 'vscode/test',
      startDaemon: async () => {
        throw new Error('CLI not found');
      },
      minDelayMs: 10_000,
    });
    conns.push(c);
    await expect(c.ensure()).rejects.toThrow('CLI not found');
    expect(c.state).toBe('disconnected');
  });
});
