import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';

/**
 * Usage of the user's Claude plan, as the Claude Code CLI reports it in its `rate_limit_event`
 * (`--output-format stream-json`). Subscription plans have rolling windows (5 hours, 7 days);
 * API-key billing reports none, so this stays unknown there.
 */
export interface ClaudeLimitWindow {
  /** The CLI's window id, e.g. `five_hour`, `seven_day` (lower-case letters, digits, `_`). */
  name: string;
  /** Share of the window used, 0..1. */
  usedFraction: number;
  /** When the window resets (ISO), if known. */
  resetsAt: string | null;
  /** `allowed`, `allowed_warning`, `rejected`, … as reported. */
  status: string;
}

export interface ClaudeLimits {
  windows: ClaudeLimitWindow[];
  /** Overall status: `rejected` means the plan's limit is reached. */
  status: string;
  usingOverage: boolean;
  /** When openCODE saw it (the end of a Claude run). */
  observedAt: string;
}

// Names and statuses reach the terminal: only plain identifiers are kept.
const Ident = z.string().regex(/^[a-z0-9_]{1,40}$/);
// Seconds since 1970, below year 5000 (a value in milliseconds is rejected, not misread).
const Epoch = z.number().int().positive().max(95_617_584_000);

const WindowSchema = z.object({
  utilization: z.number(),
  resetsAt: Epoch.optional().catch(undefined),
  status: Ident.catch('unknown').default('allowed'),
});

const EventSchema = z.object({
  type: z.literal('rate_limit_event'),
  rate_limit_info: z.object({
    status: Ident.catch('unknown').default('allowed'),
    isUsingOverage: z.boolean().catch(false).default(false),
    rateLimitType: Ident.optional().catch(undefined),
    utilization: z.number().optional().catch(undefined),
    resetsAt: Epoch.optional().catch(undefined),
    unifiedWindows: z.record(z.string(), z.unknown()).optional().catch(undefined),
  }),
});

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const iso = (epochSec: number | undefined) => (epochSec ? new Date(epochSec * 1000).toISOString() : null);

/** Parse one stream-json message; `null` unless it is a usable `rate_limit_event`. Never throws. */
export function parseRateLimitEvent(msg: unknown, now: Date = new Date()): ClaudeLimits | null {
  const parsed = EventSchema.safeParse(msg);
  if (!parsed.success) return null;
  const info = parsed.data.rate_limit_info;
  const windows: ClaudeLimitWindow[] = [];
  for (const [name, raw] of Object.entries(info.unifiedWindows ?? {})) {
    const w = WindowSchema.safeParse(raw);
    if (!Ident.safeParse(name).success || !w.success) continue;
    windows.push({
      name,
      usedFraction: clamp01(w.data.utilization),
      resetsAt: iso(w.data.resetsAt),
      status: w.data.status,
    });
  }
  // Older CLIs report only the window that applies.
  if (!windows.length && info.rateLimitType && info.utilization !== undefined)
    windows.push({
      name: info.rateLimitType,
      usedFraction: clamp01(info.utilization),
      resetsAt: iso(info.resetsAt),
      status: info.status,
    });
  if (!windows.length && info.status !== 'rejected') return null;
  return {
    windows,
    status: info.status,
    usingOverage: info.isUsingOverage,
    observedAt: now.toISOString(),
  };
}

/** A stored `ClaudeLimits` (read back from the database: validated, never trusted). */
export const ClaudeLimitsSchema = z.object({
  windows: z.array(
    z.object({
      name: Ident,
      usedFraction: z.number().min(0).max(1),
      resetsAt: z.iso.datetime().nullable(),
      status: Ident,
    }),
  ),
  status: Ident,
  usingOverage: z.boolean(),
  observedAt: z.iso.datetime(),
});

/**
 * Keep the latest reading in its own file (`~/.opencode/claude-usage.json`): it is a display
 * aid, not part of the audit log or of backups. Written atomically, private to the user.
 */
export function saveClaudeLimits(path: string, limits: ClaudeLimits): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(limits) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

/** The saved reading, or `null` if there is none or it doesn't validate. */
export function loadClaudeLimits(path: string): ClaudeLimits | null {
  try {
    const parsed = ClaudeLimitsSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
