/** Typed store errors; the daemon maps them to RPC error codes, the CLI and dashboard to messages. */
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

/** True for a better-sqlite3 constraint error of the given kind, e.g. `UNIQUE` or `FOREIGNKEY`. */
export function isConstraintError(err: unknown, kind: 'UNIQUE' | 'FOREIGNKEY'): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === `SQLITE_CONSTRAINT_${kind}`
  );
}
