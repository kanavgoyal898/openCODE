import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcServer } from '@opencode/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connection } from './connection.js';

const servers: RpcServer[] = [];
const conns: Connection[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) c.dispose();
  for (const s of servers.splice(0)) await s.close();
});

function server(_sock: string) {
  const s = new RpcServer({ ping: async () => 'pong' }, { daemonVersion: '1.0.0' });
  servers.push(s);
  return s;
}

describe('Connection', () => {
  it('starts the daemon on demand, subscribes and receives events', async () => {
    const sock = join(mkdtempSync(join(tmpdir(), 'oc-vs-')), 's.sock');
    const s = server(sock);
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
    let s = server(sock);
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
    s = server(sock);
    await s.listen(sock);
    await vi.waitFor(() => expect(c.state).toBe('connected'), { timeout: 3000 });
    expect(await c.call('ping')).toBe('pong');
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
