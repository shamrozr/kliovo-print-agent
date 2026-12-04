import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePollHint } from "./poll-hint";
import { createTaxRelayLoop, nextRelayDelay, RELAY_POLL_TIMEOUT_MS } from "./tax-relay-loop";

const SERVER = "https://dine.test";
const PENDING = `${SERVER}/api/tax-relay/pending`;

type Call = { url: string; init: RequestInit };
type Answer = (call: Call) => Promise<Response> | Response;

function reply(status: number, hint?: string, body?: unknown): Response {
  const headers = new Headers();
  if (hint !== undefined) headers.set("X-Next-Poll-Ms", hint);
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
}

function task(taskId = "t1", attempts = 1) {
  return { taskId, attempts, authority: "PRA", url: "https://pra.test/submit", method: "POST", headers: { a: "b" }, body: { n: 1 } };
}

/** A poll the server is holding: resolves only when the request is aborted. */
function held(call: Call): Promise<Response> {
  return new Promise((_, reject) => {
    call.init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });
}

function harness(pendingAnswers: Answer[], opts: { authority?: Answer; result?: Answer } = {}) {
  const config = { serverUrl: SERVER, taxRelayKey: "trk_one" as string | undefined };
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    if (call.url === PENDING) {
      const answer = pendingAnswers.shift();
      if (!answer) return held(call);
      return answer(call);
    }
    if (call.url.endsWith("/result")) return (opts.result ?? (() => reply(200)))(call);
    return (opts.authority ?? (() => new Response("ok", { status: 200 })))(call);
  });
  const log = { info: vi.fn(), warn: vi.fn() };
  const loop = createTaxRelayLoop({
    loadConfig: () => config,
    agentVersion: () => "9.9.9",
    fetch: fetchMock as unknown as typeof fetch,
    log,
  });
  const polls = () => calls.filter((c) => c.url === PENDING);
  const results = () => calls.filter((c) => c.url.endsWith("/result"));
  const authority = () => calls.filter((c) => c.url === "https://pra.test/submit");
  return { config, loop, polls, results, authority, log };
}

/** Advance fake time, then assert how many polls have been sent. */
async function after(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("X-Next-Poll-Ms reader", () => {
  it("clamps to 250..60000 and reports an absent header as null", () => {
    expect(parsePollHint(null)).toBeNull();
    expect(parsePollHint("250")).toBe(250);
    expect(parsePollHint("15000")).toBe(15_000);
    expect(parsePollHint("0")).toBe(250);
    expect(parsePollHint("999999")).toBe(60_000);
    expect(parsePollHint("soon")).toBeUndefined();
  });
});

describe("nextRelayDelay", () => {
  it("follows the server hint on a 200 or 204", () => {
    expect(nextRelayDelay({ kind: "ok", worked: false, hintMs: 250 }, 0).delayMs).toBe(250);
    expect(nextRelayDelay({ kind: "ok", worked: true, hintMs: 250 }, 0).delayMs).toBe(250);
    expect(nextRelayDelay({ kind: "ok", worked: false, hintMs: 15_000 }, 0).delayMs).toBe(15_000);
  });

  it("keeps the old cadence when the server sent no hint", () => {
    expect(nextRelayDelay({ kind: "ok", worked: false, hintMs: null }, 0).delayMs).toBe(15_000);
    expect(nextRelayDelay({ kind: "ok", worked: true, hintMs: null }, 0).delayMs).toBe(4_000);
  });

  it("waits 60s on a 401", () => {
    expect(nextRelayDelay({ kind: "unauthorized" }, 0).delayMs).toBe(60_000);
  });

  it("backs off 2s, 4s, 8s, 16s, then 30s, and resets on the first 200 or 204", () => {
    let streak = 0;
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      const next = nextRelayDelay({ kind: "error" }, streak);
      streak = next.errorStreak;
      delays.push(next.delayMs);
    }
    expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    streak = nextRelayDelay({ kind: "ok", worked: false, hintMs: 250 }, streak).errorStreak;
    expect(streak).toBe(0);
    expect(nextRelayDelay({ kind: "error" }, streak).delayMs).toBe(2_000);
  });
});

describe("relay loop", () => {
  it("opts into the hold and gives the request 35s", async () => {
    const h = harness([]);
    h.loop.start();
    await after(0);
    expect(h.polls()).toHaveLength(1);
    const headers = h.polls()[0].init.headers as Record<string, string>;
    expect(headers["X-Agent-Wait"]).toBe("25");
    expect(headers.Authorization).toBe("Bearer trk_one");
    expect(headers["X-Agent-Version"]).toBe("9.9.9");

    // Still held at 34.9s; our own timeout fires at 35s and counts as an error (2s backoff).
    await after(RELAY_POLL_TIMEOUT_MS - 100);
    expect(h.polls()).toHaveLength(1);
    await after(100);
    await after(1_999);
    expect(h.polls()).toHaveLength(1);
    await after(1);
    expect(h.polls()).toHaveLength(2);
    h.loop.stop();
  });

  it("re-arms 250ms after a held 204", async () => {
    const h = harness([() => reply(204, "250")]);
    h.loop.start();
    await after(249);
    expect(h.polls()).toHaveLength(1);
    await after(1);
    expect(h.polls()).toHaveLength(2);
    h.loop.stop();
  });

  it("waits 15s when the server says it did not hold", async () => {
    const h = harness([() => reply(204, "15000")]);
    h.loop.start();
    await after(14_999);
    expect(h.polls()).toHaveLength(1);
    await after(1);
    expect(h.polls()).toHaveLength(2);
    h.loop.stop();
  });

  it("against an older server (no hint) idles 15s and runs 4s after a task", async () => {
    const h = harness([() => reply(204), () => reply(200, undefined, task()), () => reply(204)]);
    h.loop.start();
    await after(14_999);
    expect(h.polls()).toHaveLength(1);
    await after(1);
    expect(h.polls()).toHaveLength(2);
    expect(h.results()).toHaveLength(1);
    await after(3_999);
    expect(h.polls()).toHaveLength(2);
    await after(1);
    expect(h.polls()).toHaveLength(3);
    h.loop.stop();
  });

  it("relays a task, posts the result, then polls after the hint on the 200", async () => {
    const h = harness([() => reply(200, "250", task())]);
    h.loop.start();
    await after(0);
    expect(h.authority()).toHaveLength(1);
    expect(h.authority()[0].init.body).toBe(JSON.stringify({ n: 1 }));
    expect(h.results()).toHaveLength(1);
    expect(h.results()[0].url).toBe(`${SERVER}/api/tax-relay/t1/result`);
    expect(JSON.parse(h.results()[0].init.body as string)).toEqual({ httpStatus: 200, body: "ok" });
    await after(249);
    expect(h.polls()).toHaveLength(1);
    await after(1);
    expect(h.polls()).toHaveLength(2);
    h.loop.stop();
  });

  it("reports httpStatus 0 when the call to the authority fails", async () => {
    const h = harness([() => reply(200, "250", task())], {
      authority: () => { throw new Error("line down"); },
    });
    h.loop.start();
    await after(0);
    expect(JSON.parse(h.results()[0].init.body as string)).toEqual({
      httpStatus: 0,
      body: JSON.stringify({ error: "line down" }),
    });
    h.loop.stop();
  });

  it("skips a task it already relayed and treats the skip as idle", async () => {
    // Same taskId:attempts offered twice, the second time by an older server.
    const h = harness([() => reply(200, "250", task()), () => reply(200, undefined, task()), () => reply(204)]);
    h.loop.start();
    await after(250);
    expect(h.polls()).toHaveLength(2);
    expect(h.authority()).toHaveLength(1);
    expect(h.results()).toHaveLength(1);
    // Idle 15s, not the 4s busy pace.
    await after(14_999);
    expect(h.polls()).toHaveLength(2);
    await after(1);
    expect(h.polls()).toHaveLength(3);
    h.loop.stop();
  });

  it("a skipped task follows the hint when there is one", async () => {
    const h = harness([() => reply(200, "250", task()), () => reply(200, "15000", task())]);
    h.loop.start();
    await after(250);
    expect(h.polls()).toHaveLength(2);
    await after(14_999);
    expect(h.polls()).toHaveLength(2);
    await after(1);
    expect(h.polls()).toHaveLength(3);
    expect(h.authority()).toHaveLength(1);
    h.loop.stop();
  });

  it("relays the same task again on a new attempt number", async () => {
    const h = harness([() => reply(200, "250", task("t1", 1)), () => reply(200, "250", task("t1", 2))]);
    h.loop.start();
    await after(250);
    expect(h.authority()).toHaveLength(2);
    h.loop.stop();
  });

  it("forgets a task whose result post failed, so a re-offer is relayed again", async () => {
    let first = true;
    const h = harness([() => reply(200, "250", task()), () => reply(200, "250", task())], {
      result: () => { if (first) { first = false; return reply(500); } return reply(200); },
    });
    h.loop.start();
    await after(250);
    expect(h.authority()).toHaveLength(2);
    expect(h.results()).toHaveLength(2);
    h.loop.stop();
  });

  it("waits 60s between polls on a 401", async () => {
    const h = harness([() => reply(401), () => reply(401)]);
    h.loop.start();
    await after(59_999);
    expect(h.polls()).toHaveLength(1);
    await after(1);
    expect(h.polls()).toHaveLength(2);
    h.loop.stop();
  });

  it("backs off on errors and returns to normal on the first 204", async () => {
    const h = harness([
      () => reply(503),
      () => { throw new Error("network"); },
      () => reply(500),
      () => reply(204, "250"),
      () => reply(502),
    ]);
    h.loop.start();
    await after(1_999);
    expect(h.polls()).toHaveLength(1);
    await after(1);
    expect(h.polls()).toHaveLength(2);
    await after(4_000);
    expect(h.polls()).toHaveLength(3);
    await after(7_999);
    expect(h.polls()).toHaveLength(3);
    await after(1);
    expect(h.polls()).toHaveLength(4); // the 204
    await after(250);
    expect(h.polls()).toHaveLength(5); // the 502, streak restarted
    await after(1_999);
    expect(h.polls()).toHaveLength(5);
    await after(1);
    expect(h.polls()).toHaveLength(6);
    h.loop.stop();
  });

  it("never has two polls in flight", async () => {
    const h = harness([]);
    h.loop.start();
    h.loop.start();
    await after(20_000);
    expect(h.polls()).toHaveLength(1);
    h.loop.stop();
  });

  it("sends nothing while no relay key is set, then starts when one is saved", async () => {
    const h = harness([]);
    h.config.taxRelayKey = undefined;
    h.loop.start();
    await after(60_000);
    expect(h.polls()).toHaveLength(0);
    h.config.taxRelayKey = "trk_new";
    h.loop.configSaved();
    await after(0);
    expect(h.polls()).toHaveLength(1);
    h.loop.stop();
  });

  it("a key change aborts the held poll and starts a fresh one with the new key", async () => {
    const h = harness([]);
    h.loop.start();
    await after(5_000);
    expect(h.polls()).toHaveLength(1);
    const firstSignal = h.polls()[0].init.signal as AbortSignal;

    h.config.taxRelayKey = "trk_two";
    h.loop.configSaved();
    await after(0);
    expect(firstSignal.aborted).toBe(true);
    expect(h.polls()).toHaveLength(2);
    expect((h.polls()[1].init.headers as Record<string, string>).Authorization).toBe("Bearer trk_two");

    // The abort is not an error: no backoff poll shows up from the old loop.
    await after(30_000);
    expect(h.polls()).toHaveLength(2);
    h.loop.stop();
  });

  it("a key change breaks the 60s wait after a 401", async () => {
    const h = harness([() => reply(401)]);
    h.loop.start();
    await after(1_000);
    expect(h.polls()).toHaveLength(1);
    h.config.taxRelayKey = "trk_two";
    h.loop.configSaved();
    await after(0);
    expect(h.polls()).toHaveLength(2);
    h.loop.stop();
  });

  it("a settings save that leaves the key alone does not touch the held poll", async () => {
    const h = harness([]);
    h.loop.start();
    await after(5_000);
    h.loop.configSaved();
    await after(0);
    expect((h.polls()[0].init.signal as AbortSignal).aborted).toBe(false);
    expect(h.polls()).toHaveLength(1);
    h.loop.stop();
  });

  it("stop aborts the held poll and nothing polls afterwards", async () => {
    const h = harness([]);
    h.loop.start();
    await after(1_000);
    h.loop.stop();
    await after(120_000);
    expect((h.polls()[0].init.signal as AbortSignal).aborted).toBe(true);
    expect(h.polls()).toHaveLength(1);
  });

  it("a key change during the call to the authority lets that call and its result post finish", async () => {
    let release: (r: Response) => void = () => {};
    const h = harness([() => reply(200, "250", task())], {
      authority: () => new Promise<Response>((resolve) => { release = resolve; }),
    });
    h.loop.start();
    await after(0);
    expect(h.authority()).toHaveLength(1);

    h.config.taxRelayKey = "trk_two";
    h.loop.configSaved();
    await after(1_000);
    // The new poll waits for the old cycle; one loop alive at a time.
    expect(h.polls()).toHaveLength(1);

    release(new Response("done", { status: 200 }));
    await after(0);
    expect(h.results()).toHaveLength(1);
    expect((h.results()[0].init.headers as Record<string, string>).Authorization).toBe("Bearer trk_one");
    expect(h.polls()).toHaveLength(2);
    expect((h.polls()[1].init.headers as Record<string, string>).Authorization).toBe("Bearer trk_two");
    h.loop.stop();
  });
});
