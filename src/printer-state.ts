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
 *    sent as one POST per printer (agent keys are per printer). A printer
 *    flapping all evening costs at most one request per 5 s, and a healthy
 *    printer costs one request per agent start (unknown -> reachable).
 *  - Probes. A poll response carrying `X-Print-Probe: 1` asks for a check of
 *    THAT printer: one TCP connect (no bytes), at most once per 10 s per
 *    printer, and the result goes out at once.
 *
 * Request budget (the Aug 2026 outage was 30k print polls for 40 jobs):
 *  - No timer-driven reports. The only timers are the 5 s coalesce window and a
 *    single network retry per report.
 *  - A 400/404/405/501 means the server predates this route: drop the report and
 *    send nothing for that printer (state or probe) for OLD_SERVER_MUTE_MS.
 *  - Any other non-2xx: drop. A network error: retry once, then drop.
 *    A lost report costs the panel a stale dot, never a ticket.
 *
 * Probe results are kept apart from the send-derived state on purpose: a probe
 * that says "reachable" must not swallow the "printer is back" report that the
 * first real successful send produces.
 *
 * Pure: no electron, no net, no fetch. Everything external is injected.
 */

/** Body of POST /api/print/agent/printer-state?printerId=X */
export interface PrinterStateReport {
  /** null only on a probe that could not dial (system/USB printer, printer busy). */
  reachable: boolean | null;
  /** ISO time of the observation. */
  at: string;
  /** Raw error or note, at most REASON_MAX chars. */
  reason?: string;
  probe?: true;
  /** Probe only: connect time (or time to failure) in ms. */
  ms?: number;
}

/** Where and as whom one printer's report goes. */
export interface ReportTarget {
  serverUrl: string;
  printerId: string;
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
  /** POST one printer's report. Resolves with the HTTP status; rejects on a network error or timeout. */
  post(target: ReportTarget, report: PrinterStateReport): Promise<number>;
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
export const PROBE_COOLDOWN_MS = 10_000;
export const REASON_MAX = 200;
/** Statuses that mean "this server has no printer-state route". */
const OLD_SERVER_STATUSES = new Set([400, 404, 405, 501]);

const clip = (s: string) => s.slice(0, REASON_MAX);

export class PrinterStateReporter {
  /** Last state seen from a real send, with its reason and where to report it. */
  private observed = new Map<string, boolean>();
  private observedMeta = new Map<string, { target: ReportTarget; reason?: string }>();
  /** Last state the server accepted from us. */
  private reported = new Map<string, boolean>();
  private pending = new Map<string, { report: PrinterStateReport; target: ReportTarget }>();
  private timer: unknown | null = null;
  /** Per printer: no reports until this time (old server answered). */
  private mutedUntil = new Map<string, number>();
  private lastProbeAt = new Map<string, number>();
  private probing = new Map<string, Promise<void>>();

  constructor(private deps: PrinterStateDeps) {}

  private iso(): string {
    return new Date(this.deps.now()).toISOString();
  }

  isMuted(printerId: string): boolean {
    return this.deps.now() < (this.mutedUntil.get(printerId) ?? 0);
  }

  /** Result of a real send attempt. Only a change of state is reported. */
  observe(target: ReportTarget, reachable: boolean, reason?: string): void {
    const { printerId } = target;
    if (this.observed.get(printerId) === reachable) return;
    this.observed.set(printerId, reachable);
    this.observedMeta.set(printerId, { target, reason });
    if (this.isMuted(printerId)) return;
    if (this.reported.get(printerId) === reachable) {
      // Flapped back to what the server already has inside the window.
      this.pending.delete(printerId);
      return;
    }
    this.queue(target, reachable, reason);
  }

  private queue(target: ReportTarget, reachable: boolean, reason?: string): void {
    const report: PrinterStateReport = { reachable, at: this.iso() };
    if (!reachable && reason) report.reason = clip(reason);
    this.pending.set(target.printerId, { report, target });
    if (this.timer === null) {
      this.timer = this.deps.setTimer(() => {
        this.timer = null;
        void this.flush();
      }, COALESCE_MS);
    }
  }

  /** Send everything coalesced so far, one POST per printer. Called by the coalesce timer. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    const batch = [...this.pending.values()];
    this.pending.clear();
    await Promise.all(batch.map(({ target, report }) => this.send(target, report, true)));
  }

  private async send(target: ReportTarget, report: PrinterStateReport, mayRetry: boolean): Promise<void> {
    const { printerId } = target;
    if (this.isMuted(printerId)) return;
    let status: number;
    try {
      status = await this.deps.post(target, report);
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      if (!mayRetry) {
        this.deps.log(`[printer-state] ${printerId} report dropped after retry: ${msg}`);
        return;
      }
      this.deps.log(`[printer-state] ${printerId} report failed (${msg}); one retry in ${NETWORK_RETRY_MS / 1000}s`);
      this.deps.setTimer(() => {
        // A newer real-send state may have replaced this by now; never let a
        // late retry overwrite it on the server.
        if (!report.probe && this.observed.get(printerId) !== report.reachable) return;
        void this.send(target, report, false);
      }, NETWORK_RETRY_MS);
      return;
    }
    if (status >= 200 && status < 300) {
      if (report.probe || typeof report.reachable !== "boolean") return;
      this.reported.set(printerId, report.reachable);
      // The printer changed again while this POST was in flight, and that
      // change was dropped as "already reported". Queue the real state now,
      // or the panel stays wrong until the next flap.
      const now = this.observed.get(printerId);
      const meta = this.observedMeta.get(printerId);
      if (now !== undefined && now !== report.reachable && meta && !this.pending.has(printerId)) {
        this.queue(meta.target, now, meta.reason);
      }
      return;
    }
    if (OLD_SERVER_STATUSES.has(status)) {
      this.mutedUntil.set(printerId, this.deps.now() + OLD_SERVER_MUTE_MS);
      this.pending.delete(printerId);
      this.deps.log(`[printer-state] ${printerId}: server answered ${status}; state reports off for 30 min`);
      return;
    }
    this.deps.log(`[printer-state] ${printerId} report dropped: HTTP ${status}`);
  }

  /** Resolves when no probe is dialing this printer (a real send waits for it). */
  waitForProbe(printerId: string): Promise<void> {
    return this.probing.get(printerId) ?? Promise.resolve();
  }

  /**
   * The server asked to check this printer (`X-Print-Probe: 1`). Never throws.
   * Skipped silently when muted or when this printer was probed in the last
   * PROBE_COOLDOWN_MS.
   */
  async probe(p: ProbeablePrinter, serverUrl: string): Promise<void> {
    if (this.isMuted(p.printerId)) return;
    const last = this.lastProbeAt.get(p.printerId);
    if (last !== undefined && this.deps.now() - last < PROBE_COOLDOWN_MS) return;
    this.lastProbeAt.set(p.printerId, this.deps.now());
    const report = await this.probeOne(p);
    await this.send({ serverUrl, printerId: p.printerId, agentKey: p.agentKey }, report, true);
  }

  private async probeOne(p: ProbeablePrinter): Promise<PrinterStateReport> {
    if (p.connection === "system") {
      return { reachable: null, at: this.iso(), reason: "system printer", probe: true, ms: 0 };
    }
    if (this.deps.isBusy(p.printerId)) {
      // Many cheap 9100 printers take one connection at a time: a dial now
      // could push the real ticket into hold, or read as a false "down".
      return { reachable: null, at: this.iso(), reason: "printer busy printing, check skipped", probe: true, ms: 0 };
    }
    const started = this.deps.now();
    let done!: () => void;
    this.probing.set(p.printerId, new Promise<void>((r) => (done = r)));
    try {
      await this.deps.connect(p.host, p.port || 9100, PROBE_TIMEOUT_MS);
      const report: PrinterStateReport = { reachable: true, at: this.iso(), probe: true, ms: this.deps.now() - started };
      this.deps.onProbeReachable?.(p.printerId);
      return report;
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      return { reachable: false, at: this.iso(), reason: clip(msg), probe: true, ms: this.deps.now() - started };
    } finally {
      this.probing.delete(p.printerId);
      done();
    }
  }
}
