/**
 * Printer reachability reports and "Check now" probes (v2.16.0).
 *
 * The counter's Printers panel wants to show whether each printer is actually
 * answering, and to let a cashier ask "is it back yet?". Both are answered
 * from things the agent already does, never from a timer:
 *
 *  - State changes. Every real send to a network printer tells us something:
 *    a pre-connect failure means unreachable, a connect means reachable. Only a
 *    CHANGE is queued, coalesced for COALESCE_MS (latest per printer wins), and
 *    sent as one POST per agent key. A printer flapping all evening costs at
 *    most one request per 5 s, and a healthy printer costs one request per agent
 *    start (unknown -> reachable), then nothing.
 *  - Probes. The server can list printer ids in `probe` on a poll response. Each
 *    known one gets ONE TCP connect (no bytes), capped per response and per
 *    printer, and the results go out at once.
 *
 * Request budget (the Aug 2026 outage was 30k print polls for 40 jobs):
 *  - No timer-driven reports. The only timers are the 5 s coalesce window and a
 *    single network retry per batch.
 *  - A 400/404/405/501 means the server predates this route: drop the batch and
 *    send nothing (state or probe) for OLD_SERVER_MUTE_MS.
 *  - Any other non-2xx: drop the batch. A network error: retry once, then drop.
 *    A lost report costs the panel a stale dot, never a ticket.
 *
 * Probe results are kept apart from the send-derived state on purpose: a probe
 * that says "reachable" must not swallow the "printer is back" report that the
 * first real successful send produces.
 *
 * Pure: no electron, no net, no fetch. Everything external is injected.
 */

export interface PrinterStateEntry {
  printerId: string;
  /** null only for a probe that cannot be answered (system/USB printer, busy printer). */
  reachable: boolean | null;
  /** ISO time of the observation. */
  at: string;
  /** Raw error or note, at most REASON_MAX chars. */
  reason?: string;
  probe?: true;
  /** Probe only: connect time (or time to failure) in ms. */
  ms?: number;
}

export interface ReportTarget {
  serverUrl: string;
  agentKey: string;
}

export interface ProbeablePrinter {
  printerId: string;
  agentKey: string;
  connection?: "network" | "system";
  host: string;
  port: number;
}

export interface PrinterStateDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** POST the batch. Resolves with the HTTP status; rejects on a network error or timeout. */
  post(target: ReportTarget, entries: PrinterStateEntry[]): Promise<number>;
  /** Open one TCP connection, send nothing, close. Rejects when it cannot connect. */
  connect(host: string, port: number, timeoutMs: number): Promise<void>;
  /** A real ticket is being sent to this printer right now: do not dial it. */
  isBusy(printerId: string): boolean;
  /** A probe connected. Lets the caller retry a held queue now instead of at its next backoff. */
  onProbeReachable?(printerId: string): void;
  log(msg: string): void;
}

export const COALESCE_MS = 5_000;
export const OLD_SERVER_MUTE_MS = 30 * 60 * 1000;
export const NETWORK_RETRY_MS = 15_000;
export const PROBE_TIMEOUT_MS = 2_000;
export const PROBE_MAX_PER_RESPONSE = 10;
export const PROBE_COOLDOWN_MS = 10_000;
export const REASON_MAX = 200;
/** Statuses that mean "this server has no printer-state route". */
const OLD_SERVER_STATUSES = new Set([400, 404, 405, 501]);

const targetKey = (t: ReportTarget) => `${t.serverUrl}\n${t.agentKey}`;
const clip = (s: string) => s.slice(0, REASON_MAX);

export class PrinterStateReporter {
  /** Last state seen from a real send, with its reason and the key to report it under. */
  private observed = new Map<string, boolean>();
  private observedMeta = new Map<string, { target: ReportTarget; reason?: string }>();
  /** Last state the server accepted from us. */
  private reported = new Map<string, boolean>();
  private pending = new Map<string, { entry: PrinterStateEntry; target: ReportTarget }>();
  private timer: unknown | null = null;
  private mutedUntil = 0;
  private lastProbeAt = new Map<string, number>();
  private probing = new Map<string, Promise<void>>();

  constructor(private deps: PrinterStateDeps) {}

  private iso(): string {
    return new Date(this.deps.now()).toISOString();
  }

  isMuted(): boolean {
    return this.deps.now() < this.mutedUntil;
  }

  /** Result of a real send attempt. Only a change of state is reported. */
  observe(target: ReportTarget, printerId: string, reachable: boolean, reason?: string): void {
    if (this.observed.get(printerId) === reachable) return;
    this.observed.set(printerId, reachable);
    this.observedMeta.set(printerId, { target, reason });
    if (this.isMuted()) return;
    if (this.reported.get(printerId) === reachable) {
      // Flapped back to what the server already has inside the window.
      this.pending.delete(printerId);
      return;
    }
    this.queue(target, printerId, reachable, reason);
  }

  private queue(target: ReportTarget, printerId: string, reachable: boolean, reason?: string): void {
    const entry: PrinterStateEntry = { printerId, reachable, at: this.iso() };
    if (!reachable && reason) entry.reason = clip(reason);
    this.pending.set(printerId, { entry, target });
    if (this.timer === null) {
      this.timer = this.deps.setTimer(() => {
        this.timer = null;
        void this.flush();
      }, COALESCE_MS);
    }
  }

  /** Send everything coalesced so far. Called by the coalesce timer. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    const batch = [...this.pending.values()];
    this.pending.clear();
    if (batch.length === 0 || this.isMuted()) return;
    await Promise.all(this.group(batch).map(([target, entries]) => this.send(target, entries, true)));
  }

  private group(items: { entry: PrinterStateEntry; target: ReportTarget }[]): [ReportTarget, PrinterStateEntry[]][] {
    const groups = new Map<string, [ReportTarget, PrinterStateEntry[]]>();
    for (const { entry, target } of items) {
      const k = targetKey(target);
      const g = groups.get(k);
      if (g) g[1].push(entry);
      else groups.set(k, [target, [entry]]);
    }
    return [...groups.values()];
  }

  private async send(target: ReportTarget, entries: PrinterStateEntry[], mayRetry: boolean): Promise<void> {
    if (this.isMuted() || entries.length === 0) return;
    let status: number;
    try {
      status = await this.deps.post(target, entries);
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      if (!mayRetry) {
        this.deps.log(`[printer-state] report dropped after retry: ${msg}`);
        return;
      }
      this.deps.log(`[printer-state] report failed (${msg}); one retry in ${NETWORK_RETRY_MS / 1000}s`);
      this.deps.setTimer(() => {
        // A newer real-send state may have replaced these by now; never let a
        // late retry overwrite it on the server.
        const fresh = entries.filter((e) => e.probe || this.observed.get(e.printerId) === e.reachable);
        void this.send(target, fresh, false);
      }, NETWORK_RETRY_MS);
      return;
    }
    if (status >= 200 && status < 300) {
      for (const e of entries) {
        if (e.probe || typeof e.reachable !== "boolean") continue;
        this.reported.set(e.printerId, e.reachable);
        // The printer changed again while this POST was in flight, and that
        // change was dropped as "already reported". Queue the real state now,
        // or the panel stays wrong until the next flap.
        const now = this.observed.get(e.printerId);
        const meta = this.observedMeta.get(e.printerId);
        if (now !== undefined && now !== e.reachable && meta && !this.pending.has(e.printerId)) {
          this.queue(meta.target, e.printerId, now, meta.reason);
        }
      }
      return;
    }
    if (OLD_SERVER_STATUSES.has(status)) {
      this.mutedUntil = this.deps.now() + OLD_SERVER_MUTE_MS;
      this.pending.clear();
      if (this.timer !== null) {
        this.deps.clearTimer(this.timer);
        this.timer = null;
      }
      this.deps.log(`[printer-state] server answered ${status}; printer-state reports off for 30 min`);
      return;
    }
    this.deps.log(`[printer-state] report dropped: HTTP ${status}`);
  }

  /** Resolves when no probe is dialing this printer (a real send waits for it). */
  waitForProbe(printerId: string): Promise<void> {
    return this.probing.get(printerId) ?? Promise.resolve();
  }

  /**
   * Handle a `probe` list from a poll response. Never throws. Unknown ids,
   * duplicates, printers probed in the last PROBE_COOLDOWN_MS and anything past
   * PROBE_MAX_PER_RESPONSE are skipped silently.
   */
  async probe(ids: unknown, printers: ProbeablePrinter[], serverUrl: string): Promise<void> {
    if (!Array.isArray(ids) || ids.length === 0 || this.isMuted()) return;
    const known = new Map(printers.map((p) => [p.printerId, p]));
    const chosen: ProbeablePrinter[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (chosen.length >= PROBE_MAX_PER_RESPONSE) break;
      if (typeof id !== "string" || seen.has(id)) continue;
      seen.add(id);
      const p = known.get(id);
      if (!p) continue;
      const last = this.lastProbeAt.get(id);
      if (last !== undefined && this.deps.now() - last < PROBE_COOLDOWN_MS) continue;
      this.lastProbeAt.set(id, this.deps.now());
      chosen.push(p);
    }
    if (chosen.length === 0) return;
    const results = await Promise.all(chosen.map((p) => this.probeOne(p)));
    const items = results.map((entry, i) => ({ entry, target: { serverUrl, agentKey: chosen[i].agentKey } }));
    await Promise.all(this.group(items).map(([target, entries]) => this.send(target, entries, true)));
  }

  private async probeOne(p: ProbeablePrinter): Promise<PrinterStateEntry> {
    const base = { printerId: p.printerId, probe: true as const };
    if (p.connection === "system") {
      return { ...base, reachable: null, at: this.iso(), reason: "system printer", ms: 0 };
    }
    if (this.deps.isBusy(p.printerId)) {
      // Many cheap 9100 printers take one connection at a time: a dial now
      // could push the real ticket into hold, or read as a false "down".
      return { ...base, reachable: null, at: this.iso(), reason: "printer busy printing, check skipped", ms: 0 };
    }
    const started = this.deps.now();
    let done!: () => void;
    this.probing.set(p.printerId, new Promise<void>((r) => (done = r)));
    try {
      await this.deps.connect(p.host, p.port || 9100, PROBE_TIMEOUT_MS);
      const entry: PrinterStateEntry = { ...base, reachable: true, at: this.iso(), ms: this.deps.now() - started };
      this.deps.onProbeReachable?.(p.printerId);
      return entry;
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      return { ...base, reachable: false, at: this.iso(), reason: clip(msg), ms: this.deps.now() - started };
    } finally {
      this.probing.delete(p.printerId);
      done();
    }
  }
}
