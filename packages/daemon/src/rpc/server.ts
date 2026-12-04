import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import {
  classify,
  encode,
  LineDecoder,
  PROTOCOL_VERSION,
  RpcError,
  RpcErrorCode,
  type HelloResult,
  type RpcId,
  type RpcResponse,
} from '@opencode/core/rpc';
import { z } from 'zod';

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

  /**
   * Start listening. Startup is exclusive: an `O_EXCL` lock file (`<socket>.lock`, holding our
   * pid) is taken first, so two daemons starting together can't both unlink-and-bind. A stale
   * lock (dead pid, or old with nobody listening) and a stale socket file are cleaned up.
   */
  async listen(socketPath: string): Promise<void> {
    const dir = dirname(socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700); // mkdir's mode is ignored for an existing dir and masked by umask
    await this.acquireLock(`${socketPath}.lock`, socketPath);
    try {
      if (existsSync(socketPath)) {
        if (await isLive(socketPath)) throw new DaemonAlreadyRunningError(socketPath);
        unlinkSync(socketPath);
      }
      const server = createServer((socket) => this.accept(socket));
      // Owner-only from the moment it exists: the socket grants full control of the user's
      // repos and Claude budget.
      const oldMask = process.umask(0o077);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(socketPath, () => {
            server.off('error', reject);
            resolve();
          });
        });
      } finally {
        process.umask(oldMask);
      }
      chmodSync(socketPath, 0o600);
      this.server = server;
      this.socketPath = socketPath;
    } catch (err) {
      this.releaseLock();
      throw err;
    }
  }

  private lockPath: string | null = null;
  /** Identifies this server's lock (pids alone are shared by servers in one process). */
  private readonly lockToken = randomUUID();

  /** Do we still hold the lock (and so own the socket file)? */
  private ownsLock(): boolean {
    if (!this.lockPath) return false;
    try {
      return readFileSync(this.lockPath, 'utf8').trim() === `${process.pid} ${this.lockToken}`;
    } catch {
      return false;
    }
  }

  private async acquireLock(lockPath: string, socketPath: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(lockPath, 'wx', 0o600);
        writeSync(fd, `${process.pid} ${this.lockToken}`);
        closeSync(fd);
        this.lockPath = lockPath;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      if (!(await isStaleLock(lockPath, socketPath))) throw new DaemonAlreadyRunningError(socketPath);
      try {
        unlinkSync(lockPath);
      } catch {
        // someone else cleaned it up; retry
      }
    }
    throw new DaemonAlreadyRunningError(socketPath);
  }

  private releaseLock(): void {
    const lock = this.lockPath;
    this.lockPath = null;
    if (!lock) return;
    try {
      if (readFileSync(lock, 'utf8').trim() === `${process.pid} ${this.lockToken}`) unlinkSync(lock);
    } catch {
      // already gone
    }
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

  /** Connections that called `subscribe` (e.g. a running VS Code window). */
  get subscriberCount(): number {
    let n = 0;
    for (const c of this.conns) if (c.subscribed && !c.socket.destroyed) n++;
    return n;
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
    // Only remove the socket while we still hold the lock: if another daemon has taken over,
    // the file at this path is its socket, not ours. (The exclusive lock is what makes takeover
    // impossible in normal operation; note libuv also unlinks a pipe path when its server closes.)
    if (this.socketPath && this.ownsLock()) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // already gone
      }
    }
    this.socketPath = null;
    this.releaseLock();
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
        // Stop reading entirely; later chunks of the same message must not be processed.
        // Discard the rest (closing with unread input would reset the connection and lose the
        // reply), finish once the client stops sending, and force-close if it never does.
        socket.removeAllListeners('data');
        socket.on('data', () => {});
        socket.end();
        setTimeout(() => socket.destroy(), 5000).unref();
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
    const parsed = HelloParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new RpcError(
        RpcErrorCode.InvalidParams,
        'hello needs { protocolVersion: number, client: string }',
      );
    }
    const p = parsed.data;
    if (p.protocolVersion !== PROTOCOL_VERSION) {
      throw new RpcError(
        RpcErrorCode.Protocol,
        `Protocol mismatch: client speaks v${p.protocolVersion}, daemon v${PROTOCOL_VERSION}. ` +
          'Restart the daemon (`opencode daemon restart`) or update the client.',
        // pid lets an incompatible client still stop/restart this daemon.
        { type: 'ProtocolError', daemonProtocol: PROTOCOL_VERSION, pid: process.pid },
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
    if (!conn.socket.destroyed && !conn.socket.writableEnded) conn.socket.write(encode(msg));
  }
}

const HelloParamsSchema = z.object({ protocolVersion: z.number().int(), client: z.string().min(1) });

const tooLarge = () => ({ code: RpcErrorCode.InvalidRequest, message: 'Message too large' });

/** Without a domain mapper: pass RpcErrors through, hide everything else as internal. */
function defaultMapError(err: unknown): RpcError {
  if (err instanceof RpcError) return err;
  return new RpcError(RpcErrorCode.Internal, 'Internal error (see the daemon log)', {
    type: err instanceof Error ? err.name : 'Error',
  });
}

/**
 * A lock is stale if its pid is gone, or if it is older than 30 s and nothing listens on the
 * socket (covers pid reuse after a crash/reboot; a starting daemon binds well within 30 s).
 */
async function isStaleLock(lockPath: string, socketPath: string): Promise<boolean> {
  let pid: number;
  let ageMs: number;
  try {
    pid = Number(readFileSync(lockPath, 'utf8').trim().split(' ')[0]);
    ageMs = Date.now() - statSync(lockPath).mtimeMs;
  } catch {
    return true;
  }
  if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) return true;
  return ageMs > 30_000 && !(await isLive(socketPath));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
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
