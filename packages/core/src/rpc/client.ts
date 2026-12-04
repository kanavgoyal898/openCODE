import { connect, type Socket } from 'node:net';
import {
  classify,
  encode,
  LineDecoder,
  PROTOCOL_VERSION,
  RpcError,
  type HelloResult,
  type RpcErrorObject,
  type RpcId,
} from './protocol.js';

/** The daemon isn't running (no socket, or nothing listening on it). */
export class DaemonUnavailableError extends Error {
  override name = 'DaemonUnavailableError';
  constructor(
    readonly socketPath: string,
    override readonly cause?: unknown,
  ) {
    super(
      `openCODE daemon is not running (no listener on ${socketPath}). Start it with \`opencode daemon start\`.`,
    );
  }
}

/** A call exceeded its client-side `timeoutMs` (the daemon may still be working on it). */
export class RpcTimeoutError extends Error {
  override name = 'RpcTimeoutError';
  constructor(
    readonly method: string,
    readonly timeoutMs: number,
  ) {
    super(`Call ${method} timed out after ${timeoutMs} ms`);
  }
}

/** The connection closed while a call was in flight. */
export class ConnectionClosedError extends Error {
  override name = 'ConnectionClosedError';
}

export interface ConnectOptions {
  /** e.g. `cli/0.1.0`. */
  client: string;
  /** Connect + handshake timeout. */
  timeoutMs?: number;
}

export interface CallOptions {
  /** Defaults to no timeout: analyses can legitimately take many minutes. */
  timeoutMs?: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer?: NodeJS.Timeout;
}

type NotificationListener = (method: string, params: unknown) => void;

/** JSON-RPC client for the openCODE daemon. Create with `RpcClient.connect`. */
export class RpcClient {
  private nextId = 1;
  private readonly pending = new Map<RpcId, Pending>();
  private readonly listeners = new Set<NotificationListener>();
  private readonly closeListeners = new Set<(err?: Error) => void>();
  private closed = false;
  /** Set after a successful handshake. */
  server!: HelloResult;

  private constructor(private readonly socket: Socket) {
    const decoder = new LineDecoder();
    socket.on('data', (chunk) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch (err) {
        this.destroy(err as Error);
        return;
      }
      for (const line of lines) this.onLine(line);
    });
    socket.on('error', (err) => this.destroy(err));
    socket.on('close', () => this.destroy());
  }

  /** Connect to the daemon and perform the protocol handshake. */
  static async connect(socketPath: string, opts: ConnectOptions): Promise<RpcClient> {
    const timeoutMs = opts.timeoutMs ?? 5000;
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = connect(socketPath);
      const timer = setTimeout(() => {
        s.destroy();
        reject(new DaemonUnavailableError(socketPath, new Error('connect timeout')));
      }, timeoutMs);
      s.once('connect', () => {
        clearTimeout(timer);
        s.removeAllListeners('error');
        resolve(s);
      });
      s.once('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(
          err.code === 'ENOENT' || err.code === 'ECONNREFUSED'
            ? new DaemonUnavailableError(socketPath, err)
            : err,
        );
      });
    });
    const client = new RpcClient(socket);
    try {
      client.server = await client.call<HelloResult>(
        'hello',
        { protocolVersion: PROTOCOL_VERSION, client: opts.client },
        { timeoutMs },
      );
    } catch (err) {
      client.close();
      throw err;
    }
    return client;
  }

  /** Call a method; rejects with `RpcError` for daemon-side errors. */
  call<T = unknown>(method: string, params?: unknown, opts: CallOptions = {}): Promise<T> {
    if (this.closed) return Promise.reject(new ConnectionClosedError('Connection to the daemon is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { resolve: resolve as (v: unknown) => void, reject };
      if (opts.timeoutMs !== undefined) {
        p.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new RpcTimeoutError(method, opts.timeoutMs!));
        }, opts.timeoutMs);
      }
      this.pending.set(id, p);
      this.socket.write(encode({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
    });
  }

  /** Receive daemon notifications (after calling `subscribe`). Returns an unsubscribe function. */
  onNotification(fn: NotificationListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Called once when the connection ends (with the error, if any). */
  onClose(fn: (err?: Error) => void): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.socket.end();
    this.destroy();
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // ignore garbage; the daemon never sends it
    }
    const c = classify(parsed);
    if (!c) return;
    if (c.kind === 'notification') {
      for (const fn of this.listeners) {
        try {
          fn(c.msg.method, c.msg.params);
        } catch {
          // a listener's bug must not break the connection
        }
      }
      return;
    }
    if (c.kind !== 'response' || c.msg.id === null) return;
    const p = this.pending.get(c.msg.id);
    if (!p) return;
    this.pending.delete(c.msg.id);
    if (p.timer) clearTimeout(p.timer);
    if ('error' in c.msg) {
      const e: RpcErrorObject = c.msg.error;
      p.reject(new RpcError(e.code, e.message, e.data));
    } else {
      p.resolve(c.msg.result);
    }
  }

  private destroy(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    const reason = new ConnectionClosedError(
      err ? `Connection to the daemon failed: ${err.message}` : 'Connection to the daemon closed',
    );
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(reason);
    }
    this.pending.clear();
    for (const fn of this.closeListeners) {
      try {
        fn(err);
      } catch {
        // runs from socket events: a listener's bug must not become an uncaught exception
      }
    }
  }
}
