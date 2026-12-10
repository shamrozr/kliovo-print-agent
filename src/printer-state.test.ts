import { describe, it, expect, vi } from "vitest";
import {
  PrinterStateReporter, COALESCE_MS, OLD_SERVER_MUTE_MS, NETWORK_RETRY_MS,
  PROBE_COOLDOWN_MS, PROBE_TIMEOUT_MS,
  type PrinterStateDeps, type PrinterStateReport, type ReportTarget, type ProbeablePrinter,
} from "./printer-state";

function fakeTime() {
  let now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let seq = 0;
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { const id = ++seq; timers.push({ at: now + ms, fn, id }); return id; },
    clearTimer: (id: unknown) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > target) break;
        now = next.at;
        timers.shift();
        next.fn();
        await settle();
      }
      now = target;
      await settle();
    },
    pending: () => timers.length,
  };
}

const SERVER = "https://dine.test";
const tgt = (printerId: string, agentKey = `key_${printerId}`): ReportTarget => ({ serverUrl: SERVER, printerId, agentKey });
const P1 = tgt("p1");

function make(opts: { status?: number | ((t: ReportTarget) => number | Promise<number>); connect?: PrinterStateDeps["connect"]; busy?: string[] } = {}) {
  const t = fakeTime();
  const posts: { target: ReportTarget; report: PrinterStateReport }[] = [];
  const post = vi.fn(async (target: ReportTarget, report: PrinterStateReport) => {
    posts.push({ target, report: { ...report } });
    const s = opts.status;
    return typeof s === "function" ? s(target) : (s ?? 200);
  });
  const connect = vi.fn(opts.connect ?? (async () => {}));
  const onProbeReachable = vi.fn();
  const r = new PrinterStateReporter({
    now: t.now, setTimer: t.setTimer, clearTimer: t.clearTimer, post, connect,
    isBusy: (id) => (opts.busy ?? []).includes(id), onProbeReachable, log: () => {},
  });
  return { r, t, posts, post, connect, onProbeReachable };
}

describe("printer state reports: event-driven, coalesced, one POST per printer", () => {
  it("sends nothing without a change, and nothing on a timer", async () => {
    const { r, t, post } = make();
    r.observe(P1, true);
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(1); // unknown -> reachable, once
    for (let i = 0; i < 50; i++) r.observe(P1, true);
    await t.advance(60 * 60 * 1000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(t.pending()).toBe(0);
  });

  it("coalesces for 5 s: latest state per printer, one POST per printer with its own key", async () => {
    const { r, t, posts } = make();
    r.observe(P1, false, "ECONNREFUSED");
    await t.advance(1_000);
    r.observe(tgt("p2"), false, "EHOSTUNREACH");
    r.observe(P1, true);
    r.observe(P1, false, "ETIMEDOUT " + "x".repeat(500));
    expect(posts).toHaveLength(0);
    await t.advance(COALESCE_MS - 1_000);
    expect(posts.map((p) => [p.target.printerId, p.target.agentKey, p.report.reachable])).toEqual([
      ["p1", "key_p1", false],
      ["p2", "key_p2", false],
    ]);
    const r1 = posts[0].report;
    expect(r1.reason!.length).toBe(200);
    expect(r1.reason!.startsWith("ETIMEDOUT")).toBe(true);
    expect(r1.at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Object.keys(r1).sort()).toEqual(["at", "reachable", "reason"]);
  });

  it("a flap back to the state the server already has inside the window sends nothing", async () => {
    const { r, t, post } = make();
    r.observe(P1, true);
    await t.advance(COALESCE_MS);
    r.observe(P1, false, "blip");
    r.observe(P1, true);
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("reports 'printer is back' (unreachable -> reachable) with no reason", async () => {
    const { r, t, posts } = make();
    r.observe(P1, false, "ECONNREFUSED");
    await t.advance(COALESCE_MS);
    r.observe(P1, true);
    await t.advance(COALESCE_MS);
    expect(posts.map((p) => p.report.reachable)).toEqual([false, true]);
    expect(posts[1].report.reason).toBeUndefined();
  });

  it.each([[true, false], [false, true]])("server had %s, report of %s in flight, printer flips back: real state is re-sent", async (initial, flipped) => {
    let release!: (s: number) => void;
    let deferNext = false;
    const { r, t, posts } = make({ status: () => (deferNext ? new Promise<number>((res) => (release = res)) : 200) });
    r.observe(P1, initial, "first");
    await t.advance(COALESCE_MS);
    deferNext = true;
    r.observe(P1, flipped, "second");
    await t.advance(COALESCE_MS); // POST of `flipped` now in flight
    deferNext = false;
    r.observe(P1, initial, "third"); // equals the old reported value
    release(200);
    await t.advance(0);
    await t.advance(COALESCE_MS);
    expect(posts.map((p) => p.report.reachable)).toEqual([initial, flipped, initial]);
  });
});

describe("printer state reports: old server and failures", () => {
  it.each([404, 501, 400, 405])("HTTP %s silences that printer (state AND probe) for 30 min, no retry", async (status) => {
    const { r, t, post, connect } = make({ status: (target) => (target.printerId === "p1" ? status : 200) });
    r.observe(P1, false, "down");
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(1);
    expect(t.pending()).toBe(0); // no retry scheduled
    for (let i = 0; i < 20; i++) {
      r.observe(P1, i % 2 === 0, "flap");
      await t.advance(COALESCE_MS);
    }
    await r.probe({ printerId: "p1", agentKey: "key_p1", host: "10.0.0.5", port: 9100 }, SERVER);
    expect(connect).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    // Another printer is unaffected.
    r.observe(tgt("p2"), false, "down");
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(2);
    await t.advance(OLD_SERVER_MUTE_MS);
    r.observe(P1, true); // loop ended on unreachable; this is a change
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("other non-2xx drops the report without retry or mute", async () => {
    const { r, t, post } = make({ status: 503 });
    r.observe(P1, false, "down");
    await t.advance(COALESCE_MS + NETWORK_RETRY_MS * 3);
    expect(post).toHaveBeenCalledTimes(1);
    r.observe(P1, true);
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("network error retries exactly once after backoff, then drops", async () => {
    const { r, t, post } = make({ status: () => Promise.reject(new Error("ENOTFOUND")) });
    r.observe(P1, false, "down");
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(1);
    await t.advance(NETWORK_RETRY_MS);
    expect(post).toHaveBeenCalledTimes(2);
    await t.advance(10 * 60 * 1000);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("a late retry never overwrites a newer state", async () => {
    let fail = true;
    const { r, t, posts } = make({ status: () => (fail ? Promise.reject(new Error("offline")) : 200) });
    r.observe(P1, false, "down");
    await t.advance(COALESCE_MS); // fails, retry armed
    fail = false;
    r.observe(P1, true);
    await t.advance(NETWORK_RETRY_MS);
    expect(posts.slice(1).map((p) => p.report.reachable)).toEqual([true]);
  });
});

describe("check now probes", () => {
  const net = (id: string, host = "10.0.0.20"): ProbeablePrinter => ({ printerId: id, agentKey: `key_${id}`, host, port: 9100, connection: "network" });

  it("dials once with no bytes and reports immediately with probe and ms", async () => {
    const { r, t, posts, connect, onProbeReachable } = make();
    await r.probe(net("p1"), SERVER);
    expect(connect).toHaveBeenCalledWith("10.0.0.20", 9100, PROBE_TIMEOUT_MS);
    expect(posts).toHaveLength(1); // not coalesced: sent without advancing time
    expect(posts[0].target).toEqual(tgt("p1"));
    expect(posts[0].report).toMatchObject({ reachable: true, probe: true, ms: 0 });
    expect(onProbeReachable).toHaveBeenCalledWith("p1");
    expect(t.pending()).toBe(0);
  });

  it("reports a refused connect as unreachable with the error", async () => {
    const { r, posts, onProbeReachable } = make({ connect: async () => { throw new Error("connect ECONNREFUSED"); } });
    await r.probe(net("p1"), SERVER);
    expect(posts[0].report).toMatchObject({ reachable: false, probe: true, reason: "connect ECONNREFUSED" });
    expect(onProbeReachable).not.toHaveBeenCalled();
  });

  it("a system/USB printer is never dialed: reachable null, reason system printer", async () => {
    const { r, posts, connect } = make();
    await r.probe({ printerId: "usb", agentKey: "key_usb", host: "", port: 0, connection: "system" }, SERVER);
    expect(connect).not.toHaveBeenCalled();
    expect(posts[0].report).toMatchObject({ reachable: null, probe: true, reason: "system printer" });
  });

  it("never probes the same printer more than once per 10 s", async () => {
    const { r, t, connect } = make();
    await r.probe(net("p1"), SERVER);
    await r.probe(net("p1"), SERVER);
    await t.advance(PROBE_COOLDOWN_MS - 1);
    await r.probe(net("p1"), SERVER);
    expect(connect).toHaveBeenCalledTimes(1);
    await r.probe(net("p2"), SERVER); // other printers have their own limit
    expect(connect).toHaveBeenCalledTimes(2);
    await t.advance(1);
    await r.probe(net("p1"), SERVER);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("does not dial a printer that is mid-send", async () => {
    const { r, connect, posts } = make({ busy: ["p1"] });
    await r.probe(net("p1"), SERVER);
    expect(connect).not.toHaveBeenCalled();
    expect(posts[0].report).toMatchObject({ reachable: null, probe: true });
  });

  it("probe results do not swallow the send-derived 'printer is back' report", async () => {
    const { r, t, posts } = make();
    r.observe(P1, false, "down");
    await t.advance(COALESCE_MS);
    await r.probe(net("p1"), SERVER);
    r.observe(P1, true);
    await t.advance(COALESCE_MS);
    expect(posts.map((p) => [p.report.reachable, !!p.report.probe])).toEqual([[false, false], [true, true], [true, false]]);
  });

  it("a real send waits for an in-flight probe on the same printer", async () => {
    let release!: () => void;
    const { r } = make({ connect: () => new Promise<void>((res) => (release = res)) });
    const probing = r.probe(net("p1"), SERVER);
    let waited = false;
    const wait = r.waitForProbe("p1").then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false);
    release();
    await probing;
    await wait;
    expect(waited).toBe(true);
  });
});
