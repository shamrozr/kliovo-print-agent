/**
 * `X-Next-Poll-Ms` — the one reader for the server's pacing hint. Both held
 * polls (print in polling.ts, tax relay in tax-relay-loop.ts) call this, so the
 * clamp cannot drift between them.
 *
 * Returns:
 *   null       header absent — an older server; the caller keeps its old cadence
 *   undefined  header present but not a number — the caller ignores it
 *   number     the hint, clamped so a bad value can neither hot-loop the agent
 *              nor silence it
 */
export const POLL_HINT_MIN_MS = 250;
export const POLL_HINT_MAX_MS = 60_000;

export function parsePollHint(raw: string | null): number | null | undefined {
  if (raw === null) return null;
  const ms = Number(raw);
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(ms, POLL_HINT_MIN_MS), POLL_HINT_MAX_MS);
}

export function readNextPollMs(res: { headers: { get(name: string): string | null } }): number | null | undefined {
  return parsePollHint(res.headers.get("x-next-poll-ms"));
}
