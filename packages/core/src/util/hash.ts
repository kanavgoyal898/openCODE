import { createHash } from 'node:crypto';

/** Hex SHA-256 of a string (UTF-8). */
export function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}
