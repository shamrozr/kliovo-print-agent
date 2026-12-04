import { readNextPollMs } from "./poll-hint";

/**
 * Tax-relay loop. The foreign-hosted Dine server is geo-blocked by PRA/FBR, so
 * it queues the exact fiscal HTTP call and this agent — on the restaurant's
 * Pakistani IP — executes it and posts the response back.
 *
 * Held poll (Dine CONTRACTS.md section 12.1). The agent sends `X-Agent-Wait`,
 * the server holds the request while the queue is empty and answers the moment
 * a bill is paid, so the call to the authority starts at once instead of
 * waiting out a 15s idle timer. A server that predates the header answers
 * immediately with no `X-Next-Poll-Ms`, and this loop then keeps the old
 * cadence exactly (15s idle, 4s busy).
 *
 * This module imports nothing from electron so its pacing can be unit tested;
 * tax-relay.ts wires it to the real config, logger and version.
 */

/** Seconds the server may hold the poll. Sent as `X-Agent-Wait`. */
export const RELAY_WAIT_SECONDS = 25;
/**
 * Must stay ABOVE the advertised wait: a hold cut off by our own timeout is a
 * failed poll every cycle, and a lease whose answer is lost is not offered
 * again for 90s. The header and this timeout ship together, never one alone.
 */
export const RELAY_POLL_TIMEOUT_MS = (RELAY_WAIT_SECONDS + 10) * 1_000;

/** Old cadence, used only when the server sent no `X-Next-Poll-Ms`. */
export const BUSY_INTERVAL_MS = 4_000;
export const IDLE_INTERVAL_MS = 15_000;
/** Key missing on the server, wrong or revoked: wait for an operator to fix it. */
export const UNAUTHORIZED_INTERVAL_MS = 60_000;
/** Server or line trouble: 2s, 4s, 8s, 16s, then 30s until a 200 or 204. */
export const ERROR_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000];
export const ERROR_BACKOFF_MAX_MS = 30_000;

const AUTHORITY_TIMEOUT_MS = 30_000;
const RESULT_POST_TIMEOUT_MS = 8_000;
const HANDLED_MAX = 500;

export type PollOutcome =
  /** A 200 or 204. `worked` is true only when a task was actually relayed. */
  | { kind: "ok"; worked: boolean; hintMs: number | null }
  | { kind: "unauthorized" }
  | { kind: "error" };

/**
 * The one pacing decision: how long to wait before the next poll, and the
 * error streak to carry forward.
 */
export function nextRelayDelay(outcome: PollOutcome, errorStreak: number): { delayMs: number; errorStreak: number } {
  if (outcome.kind === "ok") {
    // Never sooner than the server says. No hint means an older server: the
    // old cadence. A skipped task has worked=false, so it is idle, never 4s.
    const fallback = outcome.worked ? BUSY_INTERVAL_MS : IDLE_INTERVAL_MS;
    return { delayMs: outcome.hintMs ?? fallback, errorStreak: 0 };
  }
  if (outcome.kind === "unauthorized") {
    return { delayMs: UNAUTHORIZED_INTERVAL_MS, errorStreak };
  }
  const streak = errorStreak + 1;
  return { delayMs: ERROR_BACKOFF_MS[streak - 1] ?? ERROR_BACKOFF_MAX_MS, errorStreak: streak };
}

interface RelayTask {
  taskId: string;
  /** Server-side lease counter. Absent on servers older than this field. */
  attempts?: number;
  authority: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface TaxRelayDeps {
  loadConfig: () => { serverUrl: string; taxRelayKey?: string };
  agentVersion: () => string;
  fetch: typeof fetch;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
}

export interface TaxRelayLoop {
  /** Start polling. No-op when already running. */
  start(): void;
  /** Stop polling and abort a held poll. Quit only. */
  stop(): void;
  /**
   * Call after settings are saved. Aborts the held poll and starts a fresh one
   * ONLY when the relay key or server address changed; any other settings save
   * leaves the held poll alone.
   */
  configSaved(): void;
}

export function createTaxRelayLoop(deps: TaxRelayDeps): TaxRelayLoop {
  // Dedup ledger — keyed by task id AND attempt number. Belt-and-braces on top
  // of the server's unique(authority,invoiceId) + already-submitted guards.
  //
  // It must NOT be keyed on taskId alone. The task row is upserted per invoice,
  // so its id survives a re-queue: an operator pressing Retry hands us the same
  // id, we skipped it as "already relayed", never acked, and the server
  // re-offered it every lease expiry — for ever. The attempt number is what
  // distinguishes a genuine redelivery of a call we already made from a fresh
  // go at the same one.
  const handled = new Set<string>();

  function rememberHandled(key: string): void {
    handled.add(key);
    // Set iterates in insertion order, so this evicts oldest-first. Unbounded,
    // a long-running till would grow this set for the life of the process.
    while (handled.size > HANDLED_MAX) {
      const oldest = handled.values().next().value as string | undefined;
      if (oldest === undefined) break;
      handled.delete(oldest);
    }
  }

  let running = false;
  /** Bumped on every stop/restart; a cycle from an older generation never reschedules. */
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Set only while the GET to /pending is in flight. Never covers the authority call or the result post. */
  let pollAbort: AbortController | null = null;
  let inFlight: Promise<void> | null = null;
  let errorStreak = 0;
  /** serverUrl + key the loop last polled with, to tell a real key edit from any other settings save. */
  let identity = "";

  function readIdentity(): { serverUrl: string; key: string; id: string } {
    const cfg = deps.loadConfig();
    const key = cfg.taxRelayKey && cfg.taxRelayKey.startsWith("trk_") ? cfg.taxRelayKey : "";
    return { serverUrl: cfg.serverUrl, key, id: `${cfg.serverUrl}\n${key}` };
  }

  async function pollOnce(serverUrl: string, key: string): Promise<PollOutcome> {
    const controller = new AbortController();
    pollAbort = controller;
    const timeout = setTimeout(() => controller.abort(), RELAY_POLL_TIMEOUT_MS);
    let res: Response;
    let task: RelayTask | null = null;
    let hintMs: number | null;
    try {
      res = await deps.fetch(`${serverUrl}/api/tax-relay/pending`, {
        headers: {
          Authorization: `Bearer ${key}`,
          "X-Agent-Version": deps.agentVersion(),
          // Opt into the server-side hold. Ships with RELAY_POLL_TIMEOUT_MS.
          "X-Agent-Wait": String(RELAY_WAIT_SECONDS),
        },
        signal: controller.signal,
      });

      if (res.status === 401) {
        deps.log.warn("[tax-relay] poll HTTP 401 — relay key missing, wrong or revoked");
        return { kind: "unauthorized" };
      }
      if (res.status !== 204 && !res.ok) {
        deps.log.warn(`[tax-relay] poll HTTP ${res.status}`);
        return { kind: "error" };
      }

      // Absent or unreadable hint both mean the old cadence.
      hintMs = readNextPollMs(res) ?? null;
      if (res.status === 204) return { kind: "ok", worked: false, hintMs }; // idle
      task = (await res.json()) as RelayTask;
    } finally {
      clearTimeout(timeout);
      if (pollAbort === controller) pollAbort = null;
    }

    const dedupKey = `${task.taskId}:${task.attempts ?? 0}`;
    if (handled.has(dedupKey)) {
      deps.log.info(`[tax-relay] ${dedupKey} already relayed — skipping`);
      // Report idle, not busy. A skip is not work: treating it as work drops
      // the loop to the 4s poll interval and hammers the server for as long as
      // the task keeps being re-offered.
      return { kind: "ok", worked: false, hintMs };
    }
    rememberHandled(dedupKey);
    deps.log.info(`[tax-relay] ${task.taskId} → ${task.authority} ${task.method} ${task.url}`);

    let httpStatus = 0;
    let body = "";
    try {
      const relayRes = await deps.fetch(task.url, {
        method: task.method || "POST",
        headers: task.headers,
        body: JSON.stringify(task.body),
        signal: AbortSignal.timeout(AUTHORITY_TIMEOUT_MS),
      });
      httpStatus = relayRes.status;
      body = await relayRes.text();
      deps.log.info(`[tax-relay] ${task.authority} → HTTP ${httpStatus}`);
    } catch (e) {
      httpStatus = 0;
      body = JSON.stringify({ error: (e as Error).message });
      deps.log.warn(`[tax-relay] call failed: ${(e as Error).message}`);
    }

    try {
      const ack = await deps.fetch(`${serverUrl}/api/tax-relay/${task.taskId}/result`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ httpStatus, body }),
        signal: AbortSignal.timeout(RESULT_POST_TIMEOUT_MS),
      });
      if (!ack.ok) {
        // Server didn't record it — drop from dedup so the lease reclaim re-offers it.
        handled.delete(dedupKey);
        deps.log.warn(`[tax-relay] ack ${task.taskId} HTTP ${ack.status}`);
      }
    } catch (e) {
      handled.delete(dedupKey);
      deps.log.warn(`[tax-relay] ack ${task.taskId} failed: ${(e as Error).message}`);
    }
    return { kind: "ok", worked: true, hintMs };
  }

  async function cycle(gen: number): Promise<void> {
    let delayMs = IDLE_INTERVAL_MS;
    try {
      const { serverUrl, key, id } = readIdentity();
      identity = id;
      // No key yet: self-idle and look again in 15s, with no request sent.
      if (key) {
        let outcome: PollOutcome;
        try {
          outcome = await pollOnce(serverUrl, key);
        } catch (e) {
          // Aborted by stop/configSaved: not an error, and not ours to reschedule.
          if (gen !== generation) return;
          deps.log.warn(`[tax-relay] poll failed: ${(e as Error).message}`);
          outcome = { kind: "error" };
        }
        const next = nextRelayDelay(outcome, errorStreak);
        errorStreak = next.errorStreak;
        delayMs = next.delayMs;
      }
    } catch (e) {
      deps.log.warn(`[tax-relay] loop error: ${(e as Error).message}`);
    }
    if (gen !== generation) return;
    timer = setTimeout(() => launch(gen), delayMs);
  }

  function launch(gen: number): void {
    if (gen !== generation) return;
    timer = null;
    const p: Promise<void> = cycle(gen).finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
  }

  function halt(): Promise<void> | null {
    running = false;
    generation++;
    if (timer) clearTimeout(timer);
    timer = null;
    pollAbort?.abort();
    return inFlight;
  }

  function begin(after: Promise<void> | null): void {
    running = true;
    errorStreak = 0;
    const gen = ++generation;
    // Wait for a cycle that is past its poll (calling the authority or posting
    // a result) so there is never more than one relay loop alive.
    if (after) void after.then(() => launch(gen));
    else launch(gen);
  }

  return {
    start() {
      if (running) return;
      begin(inFlight);
    },
    stop() {
      halt();
    },
    configSaved() {
      if (!running) return;
      let id: string;
      try {
        id = readIdentity().id;
      } catch {
        return;
      }
      if (id === identity) return;
      deps.log.info("[tax-relay] relay key or server changed — restarting the poll");
      begin(halt());
    },
  };
}
