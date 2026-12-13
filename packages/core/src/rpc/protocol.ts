/**
 * openCODE daemon protocol: JSON-RPC 2.0, one JSON message per line (NDJSON), over a unix
 * socket (`~/.opencode/opencode.sock`, mode 0600).
 *
 * This module and the client must stay free of native/DB imports: light clients load
 * them (`@opencode/core/rpc`).
 */

/** Bump on any incompatible change to methods, params or results. Checked by `hello`. */
export const PROTOCOL_VERSION = 10;

/** Largest accepted message (one line). Protects both sides from unbounded buffering. */
export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

/** The longest one-off instructions for a run, after cleaning (ADR 0017). Clients check it too. */
export const MAX_INSTRUCTIONS_CHARS = 4000;

export type RpcId = number | string;

export interface RpcRequest {
  jsonrpc: '2.0';
  id: RpcId;
  method: string;
  params?: unknown;
}

export interface RpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface RpcErrorObject {
  code: number;
  message: string;
  data?: RpcErrorData;
}

/** Machine-readable error details; `type` is the original error class name (e.g. `NotFoundError`). */
export interface RpcErrorData {
  type?: string;
  [key: string]: unknown;
}

export type RpcResponse =
  | { jsonrpc: '2.0'; id: RpcId | null; result: unknown }
  | { jsonrpc: '2.0'; id: RpcId | null; error: RpcErrorObject };

export const RpcErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  Internal: -32603,
  // Application errors (-32000..-32099)
  NotFound: -32001,
  Conflict: -32002,
  BudgetExceeded: -32003,
  /** `hello` missing or protocol versions differ. */
  Protocol: -32004,
  /** Failed for a reason the user should see (GitHub, Claude, git, bad input file…). */
  Failed: -32010,
} as const;

/** An error that crosses the RPC boundary: code + user-facing message + optional data. */
export class RpcError extends Error {
  override name = 'RpcError';
  constructor(
    readonly code: number,
    message: string,
    readonly data?: RpcErrorData,
  ) {
    super(message);
  }
  /** The original error class on the daemon side, e.g. `NotFoundError`. */
  get type(): string | undefined {
    return this.data?.type;
  }
  toJSON(): RpcErrorObject {
    return { code: this.code, message: this.message, ...(this.data ? { data: this.data } : {}) };
  }
}

/** Handshake: the first call on every connection. */
export interface HelloParams {
  protocolVersion: number;
  /** Free-form client name, e.g. `cli/0.1.0` (for logs). */
  client: string;
}
export interface HelloResult {
  protocolVersion: number;
  daemonVersion: string;
  pid: number;
}

// ------------------------------------------------------------------ framing

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Classify a decoded message. Returns null for anything that isn't valid JSON-RPC 2.0. */
export function classify(
  msg: unknown,
):
  | { kind: 'request'; msg: RpcRequest }
  | { kind: 'notification'; msg: RpcNotification }
  | { kind: 'response'; msg: RpcResponse }
  | null {
  if (!isObject(msg) || msg.jsonrpc !== '2.0') return null;
  const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';
  if (typeof msg.method === 'string') {
    return hasId
      ? { kind: 'request', msg: msg as unknown as RpcRequest }
      : { kind: 'notification', msg: msg as unknown as RpcNotification };
  }
  if ((hasId || msg.id === null) && ('result' in msg || isObject(msg.error))) {
    return { kind: 'response', msg: msg as unknown as RpcResponse };
  }
  return null;
}

/**
 * Splits a byte stream into newline-delimited messages. Linear time: only each new chunk is
 * scanned, and the partial line is kept as a list of pieces (no re-splitting of a growing
 * buffer). `push` returns complete lines and throws if any line, complete or partial, exceeds
 * `maxBytes` (the caller should drop the connection).
 */
export class LineDecoder {
  private parts: string[] = [];
  private partLen = 0;
  private readonly decoder = new TextDecoder();
  constructor(private readonly maxBytes = MAX_MESSAGE_BYTES) {}

  push(chunk: Uint8Array | string): string[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    const out: string[] = [];
    let start = 0;
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', start)) {
      this.append(text.slice(start, nl));
      const line = this.parts.join('');
      this.parts = [];
      this.partLen = 0;
      if (line.trim() !== '') out.push(line);
      start = nl + 1;
    }
    this.append(text.slice(start));
    return out;
  }

  private append(piece: string): void {
    if (!piece) return;
    this.partLen += piece.length;
    // Measured in UTF-16 units; good enough as a memory guard.
    if (this.partLen > this.maxBytes) throw new RpcError(RpcErrorCode.InvalidRequest, 'Message too large');
    this.parts.push(piece);
  }
}

/** Serialise one message as a line. */
export function encode(msg: RpcRequest | RpcNotification | RpcResponse): string {
  return `${JSON.stringify(msg)}\n`;
}
