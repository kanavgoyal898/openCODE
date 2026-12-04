import { DaemonUnavailableError, RpcClient } from '@opencode/core/rpc';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface ConnectionOptions {
  socketPath: string;
  /** Handshake client name, e.g. `vscode/0.1.0`. */
  client: string;
  /** Start the daemon (e.g. `opencode daemon start`); called once per connect attempt if needed. */
  startDaemon: () => Promise<void>;
  log?: (line: string) => void;
  /** Reconnect backoff bounds (ms). */
  minDelayMs?: number;
  maxDelayMs?: number;
}

type Listener<T> = (v: T) => void;

/**
 * The extension's single connection to the daemon: starts it on demand, subscribes to events,
 * and reconnects with backoff if the daemon restarts. No `vscode` import, so it is unit-tested.
 */
export class Connection {
  private client: RpcClient | null = null;
  private pending: Promise<RpcClient> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private delay: number;
  private disposed = false;
  private _state: ConnectionState = 'disconnected';
  private readonly stateListeners = new Set<Listener<ConnectionState>>();
  private readonly eventListeners = new Set<(method: string, params: unknown) => void>();

  constructor(private readonly o: ConnectionOptions) {
    this.delay = o.minDelayMs ?? 1000;
  }

  get state(): ConnectionState {
    return this._state;
  }

  onState(fn: Listener<ConnectionState>): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  /** Daemon notifications (`item.changed`, `item.analyzed`, `queue.changed`, …). */
  onEvent(fn: (method: string, params: unknown) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  /** Connected client (connecting, and starting the daemon, if needed). */
  ensure(): Promise<RpcClient> {
    if (this.client && !this.client.isClosed) return Promise.resolve(this.client);
    this.pending ??= this.connect().finally(() => (this.pending = null));
    return this.pending;
  }

  async call<T = unknown>(method: string, params?: unknown): Promise<T> {
    return (await this.ensure()).call<T>(method, params);
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.client?.close();
    this.client = null;
  }

  private setState(s: ConnectionState): void {
    if (s === this._state) return;
    this._state = s;
    for (const fn of this.stateListeners) fn(s);
  }

  private async connect(): Promise<RpcClient> {
    if (this.disposed) throw new Error('openCODE connection is disposed');
    this.setState('connecting');
    let client: RpcClient | undefined;
    try {
      try {
        client = await RpcClient.connect(this.o.socketPath, { client: this.o.client });
      } catch (err) {
        if (!(err instanceof DaemonUnavailableError)) throw err;
        this.o.log?.('daemon not running; starting it');
        await this.o.startDaemon();
        client = await RpcClient.connect(this.o.socketPath, { client: this.o.client });
      }
      client.onNotification((m, p) => {
        for (const fn of this.eventListeners) fn(m, p);
      });
      await client.call('subscribe');
      if (this.disposed) throw new Error('openCODE connection is disposed');
    } catch (err) {
      client?.close(); // never leak a half-set-up socket
      this.setState('disconnected');
      this.scheduleReconnect();
      throw err;
    }
    client.onClose(() => {
      if (this.client !== client) return;
      this.client = null;
      this.setState('disconnected');
      this.scheduleReconnect();
    });
    this.client = client;
    this.delay = this.o.minDelayMs ?? 1000;
    this.setState('connected');
    return client;
  }

  /** Background reconnect with exponential backoff (does not start the daemon by itself). */
  private scheduleReconnect(): void {
    if (this.disposed || this.retryTimer) return;
    const wait = this.delay;
    this.delay = Math.min(this.delay * 2, this.o.maxDelayMs ?? 30_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || (this.client && !this.client.isClosed)) return;
      RpcClient.connect(this.o.socketPath, { client: this.o.client })
        .then(async (c) => {
          c.close(); // probe only; ensure() makes the real connection (one code path)
          await this.ensure();
        })
        .catch(() => this.scheduleReconnect());
    }, wait);
    this.retryTimer.unref?.();
  }
}
