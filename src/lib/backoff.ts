export interface BackoffOptions {
  baseMs?: number;
  capMs?: number;
  minMs?: number;
  random?: () => number;
}

export const DEFAULT_BACKOFF_BASE_MS = 5_000;
export const DEFAULT_BACKOFF_CAP_MS = 15 * 60_000;

/**
 * Full-jitter exponential backoff: random delay in [minMs, min(capMs, baseMs * 2^(attempt-1))].
 */
export function calculateBackoffMs(
  attemptNumber: number,
  options: BackoffOptions = {},
): number {
  const baseMs = options.baseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const capMs = options.capMs ?? DEFAULT_BACKOFF_CAP_MS;
  const minMs = options.minMs ?? 250;
  const random = options.random ?? Math.random;

  const exp = Math.max(0, attemptNumber - 1);
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.min(exp, 30));
  const jittered = Math.floor(random() * ceiling);
  return Math.max(Math.min(minMs, ceiling), jittered);
}

/**
 * Parses HTTP Retry-After (delta-seconds or HTTP-date) clamped to [0, capMs].
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  capMs: number = DEFAULT_BACKOFF_CAP_MS,
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(capMs, Math.max(0, seconds * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) return null;
  return Math.min(capMs, Math.max(0, parsedDate - nowMs));
}
