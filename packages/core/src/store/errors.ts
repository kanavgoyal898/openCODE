/** Typed store errors; the daemon maps them to RPC error codes, the CLI/extension to messages. */
export class NotFoundError extends Error {
  override name = 'NotFoundError';
  constructor(
    readonly entity: string,
    readonly key: string | number,
  ) {
    super(`${entity} ${key} not found`);
  }
}

export class ConflictError extends Error {
  override name = 'ConflictError';
}

export function must<T>(row: T | undefined, entity: string, key: string | number): T {
  if (row === undefined) throw new NotFoundError(entity, key);
  return row;
}
