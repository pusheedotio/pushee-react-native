export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 5 * 60_000;

/**
 * Exponential backoff with "equal jitter": attempt 0 waits 0.5-1 s, attempt 1 1-2 s, 2 2-4 s ...
 * capped at 5 minutes (contract, retry rules: "1 s, 2 s, 4 s ... capped at a few minutes").
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.round(exp / 2 + random() * (exp / 2));
}

/** `Retry-After` is an integer number of seconds (contract). Anything else is ignored. */
export function parseRetryAfter(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Number(trimmed);
}
