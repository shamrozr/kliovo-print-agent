import { describe, it, expect, vi } from "vitest";
import {
  PrinterStateReporter, COALESCE_MS, OLD_SERVER_MUTE_MS, NETWORK_RETRY_MS,
  PROBE_COOLDOWN_MS, PROBE_MAX_PER_RESPONSE, PROBE_TIMEOUT_MS,
  type PrinterStateDeps, type PrinterStateEntry, type ReportTarget, type ProbeablePrinter,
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

const T: ReportTarget = { serverUrl: "https://dine.test", agentKey: "k1" };

function make(opts: { status?: number | (() => number | Promise<number>); connect?: PrinterStateDeps["connect"]; busy?: string[] } = {}) {
  const t = fakeTime();
  const posts: { target: ReportTarget; entries: PrinterStateEntry[] }[] = [];
  const post = vi.fn(async (target: ReportTarget, entries: PrinterStateEntry[]) => {
    posts.push({ target, entries: entries.map((e) => ({ ...e })) });
    const s = opts.status;
    return typeof s === "function" ? s() : (s ?? 200);
  });
  const connect = vi.fn(opts.connect ?? (async () => {}));
  const onProbeReachable = vi.fn();
  const r = new PrinterStateReporter({
    now: t.now, setTimer: t.setTimer, clearTimer: t.clearTimer, post, connect,
    isBusy: (id) => (opts.busy ?? []).includes(id), onProbeReachable, log: () => {},
  });
  return { r, t, posts, post, connect, onProbeReachable };
}

describe("printer state reports: event-driven, coalesced", () => {
  it("sends nothing without a change, and nothing on a timer", async () => {
    const { r, t, post } = make();
    r.observe(T, "p1", true);
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(1); // unknown -> reachable, once
    for (let i = 0; i < 50; i++) r.observe(T, "p1", true);
    await t.advance(60 * 60 * 1000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(t.pending()).toBe(0);
  });

  it("coalesces changes for 5 s into one POST with the latest state per printer", async () => {
    const { r, t, posts } = make();
    r.observe(T, "p1", false, "ECONNREFUSED");
    await t.advance(1_000);
    r.observe(T, "p2", false, "EHOSTUNREACH");
    r.observe(T, "p1", true);
    r.observe(T, "p1", false, "ETIMEDOUT " + "x".repeat(500));
    expect(posts).toHaveLength(0);
    await t.advance(COALESCE_MS - 1_000);
    expect(posts).toHaveLength(1);
    const entries = posts[0].entries;
    expect(entries.map((e) => [e.printerId, e.reachable])).toEqual([["p1", false], ["p2", false]]);
    expect(entries[0].reason!.length).toBe(200);
    expect(entries[0].reason!.startsWith("ETIMEDOUT")).toBe(true);
    expect(entries[0].at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(entries[0].probe).toBeUndefined();
  });

  it("a flap back to the state the server already has inside the window sends nothing", async () => {
    const { r, t, post } = make();
    r.observe(T, "p1", true);
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(1);
    r.observe(T, "p1", false, "blip");
    r.observe(T, "p1", true);
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("reports 'printer is back' (unreachable -> reachable)", async () => {
    const { r, t, posts } = make();
    r.observe(T, "p1", false, "ECONNREFUSED");
    await t.advance(COALESCE_MS);
    r.observe(T, "p1", true);
    await t.advance(COALESCE_MS);
    expect(posts.map((p) => p.entries[0].reachable)).toEqual([false, true]);
    expect(posts[1].entries[0].reason).toBeUndefined();
  });

  it("sends one POST per agent key, never mixing printers of different keys", async () => {
    const { r, t, posts } = make();
    r.observe(T, "p1", false, "x");
    r.observe({ ...T, agentKey: "k2" }, "p2", false, "y");
    await t.advance(COALESCE_MS);
    expect(posts).toHaveLength(2);
    expect(posts.map((p) => [p.target.agentKey, p.entries.map((e) => e.printerId)])).toEqual([["k1", ["p1"]], ["k2", ["p2"]]]);
  });
});

describe("printer state reports: old server and failures", () => {
  it.each([404, 501, 400, 405])("HTTP %s silences state AND probe reports for 30 min, no retry", async (status) => {
    const { r, t, post, connect } = make({ status });
    r.observe(T, "p1", false, "down");
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(1);
    expect(t.pending()).toBe(0); // no retry scheduled
    for (let i = 0; i < 20; i++) {
      r.observe(T, "p1", i % 2 === 0, "flap");
      await t.advance(COALESCE_MS);
    }
    await r.probe(["p1"], [{ printerId: "p1", agentKey: "k1", host: "10.0.0.5", port: 9100 }], T.serverUrl);
    expect(connect).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    await t.advance(OLD_SERVER_MUTE_MS);
    r.observe(T, "p1", true); // loop ended on unreachable; this is a change
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("other non-2xx drops the batch without retry or mute", async () => {
    const { r, t, post } = make({ status: 503 });
    r.observe(T, "p1", false, "down");
    await t.advance(COALESCE_MS + NETWORK_RETRY_MS * 3);
    expect(post).toHaveBeenCalledTimes(1);
    r.observe(T, "p1", true);
    await t.advance(COALESCE_MS);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("network error retries exactly once after backoff, then drops", async () => {
    const { r, t, post } = make({ status: () => Promise.reject(new Error("ENOTFOUND")) });
    r.observe(T, "p1", false, "down");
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
    r.observe(T, "p1", false, "down");
    await t.advance(COALESCE_MS); // fails, retry armed
    fail = false;
    r.observe(T, "p1", true);
    await t.advance(NETWORK_RETRY_MS);
    // The retry's stale "false" was filtered; only the fresh "true" went out.
    expect(posts.slice(1).flatMap((p) => p.entries.map((e) => e.reachable))).toEqual([true]);
  });
});

describe("check now probes", () => {
  const net = (id: string, key = "k1"): ProbeablePrinter => ({ printerId: id, agentKey: key, host: `10.0.0.${id.length}`, port: 9100, connection: "network" });

  it("dials each known network printer once with no bytes, reports immediately with probe and ms", async () => {
    const { r, t, posts, connect, onProbeReachable } = make({
      connect: async (host) => { if (host === "10.0.0.99") throw new Error("ECONNREFUSED"); },
    });
    const printers = [net("p1"), { ...net("p2"), host: "10.0.0.99" }, { printerId: "usb", agentKey: "k1", host: "", port: 0, connection: "system" as const }];
    await r.probe(["p1", "p2", "usb", "ghost", "p1"], printers, T.serverUrl);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls[0]).toEqual(["10.0.0.2", 9100, PROBE_TIMEOUT_MS]);
    expect(posts).toHaveLength(1); // not coalesced: sent without advancing time
    const byId = Object.fromEntries(posts[0].entries.map((e) => [e.printerId, e]));
    expect(byId.p1).toMatchObject({ reachable: true, probe: true, ms: 0 });
    expect(byId.p2).toMatchObject({ reachable: false, probe: true, reason: "ECONNREFUSED" });
    expect(byId.usb).toMatchObject({ reachable: null, probe: true, reason: "system printer" });
    expect(byId.ghost).toBeUndefined();
    expect(onProbeReachable).toHaveBeenCalledWith("p1");
    expect(onProbeReachable).not.toHaveBeenCalledWith("p2");
    expect(t.pending()).toBe(0);
  });

  it("never probes more than 10 printers per response", async () => {
    const { r, connect, posts } = make();
    const printers = Array.from({ length: 25 }, (_, i) => net(`p${i}`));
    await r.probe(printers.map((p) => p.printerId), printers, T.serverUrl);
    expect(connect).toHaveBeenCalledTimes(PROBE_MAX_PER_RESPONSE);
    expect(posts[0].entries).toHaveLength(PROBE_MAX_PER_RESPONSE);
  });

  it("never probes the same printer more than once per 10 s", async () => {
    const { r, t, connect } = make();
    const printers = [net("p1")];
    await r.probe(["p1"], printers, T.serverUrl);
    await r.probe(["p1"], printers, T.serverUrl);
    await t.advance(PROBE_COOLDOWN_MS - 1);
    await r.probe(["p1"], printers, T.serverUrl);
    expect(connect).toHaveBeenCalledTimes(1);
    await t.advance(1);
    await r.probe(["p1"], printers, T.serverUrl);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("does not dial a printer that is mid-send", async () => {
    const { r, connect, posts } = make({ busy: ["p1"] });
    await r.probe(["p1"], [net("p1")], T.serverUrl);
    expect(connect).not.toHaveBeenCalled();
    expect(posts[0].entries[0]).toMatchObject({ printerId: "p1", reachable: null, probe: true });
  });

  it("ignores junk probe fields", async () => {
    const { r, connect, post } = make();
    for (const junk of [null, "p1", 5, {}, [], [1, null, {}]]) await r.probe(junk, [net("p1")], T.serverUrl);
    expect(connect).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("probe results do not swallow the send-derived 'printer is back' report", async () => {
    const { r, t, posts } = make();
    r.observe(T, "p1", false, "down");
    await t.advance(COALESCE_MS);
    await r.probe(["p1"], [net("p1")], T.serverUrl);
    r.observe(T, "p1", true);
    await t.advance(COALESCE_MS);
    expect(posts.map((p) => [p.entries[0].reachable, !!p.entries[0].probe])).toEqual([[false, false], [true, true], [true, false]]);
  });

  it("a real send waits for an in-flight probe on the same printer", async () => {
    let release!: () => void;
    const { r } = make({ connect: () => new Promise<void>((res) => (release = res)) });
    const probing = r.probe(["p1"], [net("p1")], T.serverUrl);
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

describe("a change while a report is in flight", () => {
  it.each([[true, false], [false, true]])("server had %s, report of %s in flight, printer flips back: real state is re-sent", async (initial, flipped) => {
    let release!: (s: number) => void;
    let deferNext = false;
    const { r, t, posts } = make({ status: () => (deferNext ? new Promise<number>((res) => (release = res)) : 200) });
    r.observe(T, "p1", initial, "first");
    await t.advance(COALESCE_MS);
    deferNext = true;
    r.observe(T, "p1", flipped, "second");
    await t.advance(COALESCE_MS); // POST of `flipped` now in flight
    deferNext = false;
    r.observe(T, "p1", initial, "third"); // equals the old reported value: dropped as a no-op today
    release(200);
    await t.advance(0); // let the in-flight POST settle
    await t.advance(COALESCE_MS);
    expect(posts.map((p) => p.entries[0].reachable)).toEqual([initial, flipped, initial]);
  });
});
