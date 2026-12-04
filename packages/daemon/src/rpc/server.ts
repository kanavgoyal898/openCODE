import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  classify,
  encode,
  LineDecoder,
  PROTOCOL_VERSION,
  RpcError,
  RpcErrorCode,
  type HelloParams,
  type HelloResult,
  type RpcId,
  type RpcResponse,
} from '@opencode/core/rpc';

export interface RequestContext {
  /** Unique per connection (for logs). */
  connectionId: number;
  /** Client name from `hello`. */
  client: string;
}

export type Handler = (params: unknown, ctx: RequestContext) => unknown;

export class DaemonAlreadyRunningError extends Error {
  override name = 'DaemonAlreadyRunningError';
  constructor(readonly socketPath: string) {
    super(`Another openCODE daemon is already listening on ${socketPath}`);
  }
}

export interface RpcServerOptions {
  daemonVersion: string;
  /** Convert a handler's thrown error to what the client sees (never a stack trace). */
  mapError?: (err: unknown) => RpcError;
  log?: (line: string) => void;
  /** Drop a subscriber whose unread notifications exceed this many bytes (slow consumer). */
  maxBufferedBytes?: number;
}

interface Conn {
  id: number;
  socket: Socket;
  client: string | null;
  subscribed: boolean;
}

/** JSON-RPC 2.0 server over a unix socket with a mandatory `hello` handshake. */
export class RpcServer {
  private server: Server | null = null;
  private socketPath: string | null = null;
  private readonly conns = new Set<Conn>();
  private nextConnId = 1;
  private readonly mapError: (err: unknown) => RpcError;
  private readonly log: (line: string) => void;

  constructor(
    private readonly handlers: Record<string, Handler>,
    private readonly opts: RpcServerOptions,
  ) {
    this.mapError = opts.mapError ?? defaultMapError;
    this.log = opts.log ?? (() => {});
  }

  /** Start listening. Removes a stale socket file; refuses if another daemon is live on it. */
  async listen(socketPath: string): Promise<void> {
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    if (existsSync(socketPath)) {
      if (await isLive(socketPath)) throw new DaemonAlreadyRunningError(socketPath);
      unlinkSync(socketPath);
    }
    const server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    // Owner-only: the socket grants full control of the user's repos and Claude budget.
    chmodSync(socketPath, 0o600);
    this.server = server;
    this.socketPath = socketPath;
  }

  /** Send a notification to every subscribed connection. */
  notify(method: string, params?: unknown): void {
    const line = encode({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
    const limit = this.opts.maxBufferedBytes ?? 8 * 1024 * 1024;
    for (const c of this.conns) {
      if (!c.subscribed || c.socket.destroyed) continue;
      if (c.socket.writableLength > limit) {
        this.log(`conn ${c.id}: dropping slow subscriber (${c.socket.writableLength} bytes queued)`);
        c.socket.destroy();
        continue;
      }
      c.socket.write(line);
    }
  }

  get connectionCount(): number {
    return this.conns.size;
  }

  async close(): Promise<void> {
    for (const c of this.conns) c.socket.destroy();
    this.conns.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (this.socketPath && existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // already gone
      }
    }
  }

  private accept(socket: Socket): void {
    const conn: Conn = { id: this.nextConnId++, socket, client: null, subscribed: false };
    this.conns.add(conn);
    const decoder = new LineDecoder();
    socket.on('data', (chunk) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch {
        this.reply(conn, { jsonrpc: '2.0', id: null, error: tooLarge() });
        socket.end();
        return;
      }
      for (const line of lines) void this.onLine(conn, line);
    });
    socket.on('error', () => {}); // client went away mid-write; 'close' cleans up
    socket.on('close', () => this.conns.delete(conn));
  }

  private async onLine(conn: Conn, line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.reply(conn, {
        jsonrpc: '2.0',
        id: null,
        error: { code: RpcErrorCode.ParseError, message: 'Parse error' },
      });
      return;
    }
    const c = classify(parsed);
    if (!c) {
      this.reply(conn, {
        jsonrpc: '2.0',
        id: null,
        error: { code: RpcErrorCode.InvalidRequest, message: 'Invalid request' },
      });
      return;
    }
    if (c.kind !== 'request') return; // client notifications/responses: nothing to do
    const { id, method, params } = c.msg;
    try {
      const result = await this.dispatch(conn, method, params);
      this.reply(conn, { jsonrpc: '2.0', id, result: result === undefined ? null : result });
    } catch (err) {
      const e = this.mapError(err);
      if (e.code === RpcErrorCode.Internal) {
        this.log(
          `conn ${conn.id} ${method}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        );
      }
      this.replyError(conn, id, e);
    }
  }

  private async dispatch(conn: Conn, method: string, params: unknown): Promise<unknown> {
    if (method === 'hello') return this.hello(conn, params);
    if (conn.client === null) {
      throw new RpcError(RpcErrorCode.Protocol, 'Call `hello` first', { type: 'ProtocolError' });
    }
    if (method === 'subscribe') {
      conn.subscribed = true;
      return { subscribed: true };
    }
    if (method === 'unsubscribe') {
      conn.subscribed = false;
      return { subscribed: false };
    }
    const handler = Object.hasOwn(this.handlers, method) ? this.handlers[method] : undefined;
    if (!handler) throw new RpcError(RpcErrorCode.MethodNotFound, `Unknown method: ${method}`);
    return handler(params, { connectionId: conn.id, client: conn.client });
  }

  private hello(conn: Conn, params: unknown): HelloResult {
    const p = params as Partial<HelloParams> | undefined;
    if (!p || typeof p.protocolVersion !== 'number' || typeof p.client !== 'string') {
      throw new RpcError(RpcErrorCode.InvalidParams, 'hello needs { protocolVersion, client }');
    }
    if (p.protocolVersion !== PROTOCOL_VERSION) {
      throw new RpcError(
        RpcErrorCode.Protocol,
        `Protocol mismatch: client speaks v${p.protocolVersion}, daemon v${PROTOCOL_VERSION}. ` +
          'Restart the daemon (`opencode daemon restart`) or update the client.',
        { type: 'ProtocolError', daemonProtocol: PROTOCOL_VERSION },
      );
    }
    conn.client = p.client.slice(0, 100);
    this.log(`conn ${conn.id}: hello from ${conn.client}`);
    return { protocolVersion: PROTOCOL_VERSION, daemonVersion: this.opts.daemonVersion, pid: process.pid };
  }

  private replyError(conn: Conn, id: RpcId, e: RpcError): void {
    this.reply(conn, { jsonrpc: '2.0', id, error: e.toJSON() });
  }

  private reply(conn: Conn, msg: RpcResponse): void {
    if (!conn.socket.destroyed) conn.socket.write(encode(msg));
  }
}

const tooLarge = () => ({ code: RpcErrorCode.InvalidRequest, message: 'Message too large' });

/** Without a domain mapper: pass RpcErrors through, hide everything else as internal. */
function defaultMapError(err: unknown): RpcError {
  if (err instanceof RpcError) return err;
  return new RpcError(RpcErrorCode.Internal, 'Internal error (see the daemon log)', {
    type: err instanceof Error ? err.name : 'Error',
  });
}

/** Is something accepting connections on this socket path? */
function isLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(socketPath);
    const done = (live: boolean) => {
      s.destroy();
      resolve(live);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    setTimeout(() => done(false), 1000).unref();
  });
}
