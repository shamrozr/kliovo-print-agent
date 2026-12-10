import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dep = vi.hoisted(() => {
  class RetryableSendError extends Error {}
  return {
    RetryableSendError,
    printers: [] as any[],
    send: vi.fn(),
    probe: vi.fn(),
    validate: vi.fn(),
    printed: new Set<string>(),
  };
});
vi.mock("electron", () => ({ app: { getVersion: () => "2.16.0" } }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./config", () => ({ loadConfig: () => ({ serverUrl: "https://dine.test", printers: dep.printers, printHoldMs: 60_000 }) }));
vi.mock("./deliver", () => ({ deliverToPrinter: vi.fn() }));
vi.mock("./tcp-sender", () => ({ sendRawToPrinter: dep.send, probeTcp: dep.probe, RetryableSendError: dep.RetryableSendError }));
vi.mock("./held-validation", () => ({ authorizeHeldDelivery: dep.validate }));
vi.mock("./health", () => ({ recordResult: vi.fn() }));
vi.mock("./store/print-ledger", () => ({
  deliveryClaimHeaders: () => ({}), deliveryClaimBody: () => ({}), rememberDeliveryClaim: () => true,
  hasPrinted: (id: string) => dep.printed.has(id),
  beginSendAttempt: () => true, clearSendAttempt: () => {}, pendingUncertainSends: () => [], uncertainSend: () => false,
  isLedgerReady: () => true, markAcked: () => {}, markPrinted: (id: string) => dep.printed.add(id), pendingAcks: () => [],
}));

const A = { printerId: "prn_a", name: "Counter", agentKey: "key_a", connection: "network", host: "10.0.0.10", port: 9100, paperWidth: 80 };
const B = { printerId: "prn_b", name: "Backup", agentKey: "key_b", connection: "network", host: "10.0.0.11", port: 9100, paperWidth: 80 };
const USB = { printerId: "prn_usb", name: "USB", agentKey: "key_u", connection: "system", host: "", port: 0, systemPrinterName: "XP-58", paperWidth: 58 };

const job = (id: string, templateType: string) =>
  new Response(JSON.stringify({ printJobId: id, templateType, bytesBase64: Buffer.from(`${templateType} ${id}`).toString("base64"), printHoldMs: 60_000 }), { status: 200 });
const ok = () => new Response(JSON.stringify({ success: true }), { status: 200 });

let fetchMock: ReturnType<typeof vi.fn>;
const calls = () => fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init: init as RequestInit, body: init?.body ? JSON.parse(String(init.body)) : undefined }));
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

async function load() {
  vi.resetModules();
  return import("./polling");
}

beforeEach(() => {
  vi.useFakeTimers();
  dep.printers = [A, B, USB];
  dep.printed.clear();
  dep.send.mockReset().mockResolvedValue(undefined);
  dep.probe.mockReset().mockResolvedValue(undefined);
  dep.validate.mockReset().mockResolvedValue(undefined);
  fetchMock = vi.fn(async () => ok());
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("poll capabilities (v2.16.0)", () => {
  it("keeps X-Agent-Held-Validation: 1 exactly, adds X-Agent-Probes: 1, and adds no query params", async () => {
    const { pollPrinter } = await load();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await pollPrinter("https://dine.test", A as never);
    const [first] = calls();
    expect(first.url).toBe("https://dine.test/api/print/pending?printerId=prn_a");
    const h = first.init.headers as Record<string, string>;
    expect(h["X-Agent-Held-Validation"]).toBe("1");
    expect(h["X-Agent-Probes"]).toBe("1");
    expect(h["X-Agent-Version"]).toBe("2.16.0");
  });
});

describe("held receipts and labels are validated before every retry", () => {
  it.each(["receipt", "label", "kitchen_ticket"])("%s: validate precedes each held attempt", async (templateType) => {
    const { pollPrinter } = await load();
    const order: string[] = [];
    let attempts = 0;
    dep.send.mockImplementation(async () => {
      order.push("send");
      attempts += 1;
      if (attempts <= 2) throw new dep.RetryableSendError("connect ECONNREFUSED 10.0.0.10:9100");
    });
    dep.validate.mockImplementation(async () => { order.push("validate"); });
    fetchMock.mockResolvedValueOnce(job("job_1", templateType));
    await pollPrinter("https://dine.test", A as never);
    expect(calls().some((c) => c.body?.action === "hold")).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000); // held attempt 1: fails
    await vi.advanceTimersByTimeAsync(5_000); // held attempt 2: prints
    expect(order).toEqual(["send", "validate", "send", "validate", "send"]);
    expect(dep.validate).toHaveBeenCalledWith("https://dine.test", "job_1", "key_a");
    expect(calls().some((c) => c.url.endsWith("/api/print/job_1") && c.body?.action === "ack")).toBe(true);
  });

  it("a held ticket moved to another printer prints there once, and the old printer drops it", async () => {
    const { pollPrinter } = await load();
    dep.send.mockImplementation(async (host: string) => {
      if (host === A.host) throw new dep.RetryableSendError("connect EHOSTUNREACH");
    });
    fetchMock.mockResolvedValueOnce(job("job_r", "receipt"));
    await pollPrinter("https://dine.test", A as never);
    fetchMock.mockResolvedValueOnce(job("job_r", "receipt"));
    await pollPrinter("https://dine.test", B as never);
    expect(dep.send.mock.calls.filter(([host]) => host === B.host)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dep.send.mock.calls.filter(([host]) => host === A.host)).toHaveLength(1); // never retried on A
    expect(dep.validate).not.toHaveBeenCalled();
  });
});

describe("printer state and check now, end to end", () => {
  const statePosts = () => calls().filter((c) => c.url.startsWith("https://dine.test/api/print/agent/printer-state"));

  it.each([204, 200])("X-Print-Probe: 1 on a %s poll dials that printer once, sends no bytes, posts the result", async (status) => {
    const { pollPrinter } = await load();
    fetchMock.mockResolvedValueOnce(status === 204
      ? new Response(null, { status: 204, headers: { "X-Print-Probe": "1" } })
      : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "X-Print-Probe": "1" } }));
    await pollPrinter("https://dine.test", A as never);
    await settle();
    expect(dep.send).not.toHaveBeenCalled();
    expect(dep.probe).toHaveBeenCalledTimes(1);
    expect(dep.probe).toHaveBeenCalledWith("10.0.0.10", 9100, 2_000);
    expect(statePosts()).toHaveLength(1);
    const [post] = statePosts();
    expect(post.url).toBe("https://dine.test/api/print/agent/printer-state?printerId=prn_a");
    expect(post.init.method).toBe("POST");
    expect((post.init.headers as Record<string, string>).Authorization).toBe("Bearer key_a");
    expect(post.body).toEqual({ reachable: true, at: expect.any(String), probe: true, ms: expect.any(Number) });
  });

  it("a probe of a USB printer reports reachable null without dialing", async () => {
    const { pollPrinter } = await load();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { "X-Print-Probe": "1" } }));
    await pollPrinter("https://dine.test", USB as never);
    await settle();
    expect(dep.probe).not.toHaveBeenCalled();
    expect(statePosts()[0].url).toBe("https://dine.test/api/print/agent/printer-state?printerId=prn_usb");
    expect(statePosts()[0].body).toMatchObject({ reachable: null, reason: "system printer", probe: true });
  });

  it("no probe header, no dial", async () => {
    const { pollPrinter } = await load();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await pollPrinter("https://dine.test", A as never);
    await settle();
    expect(dep.probe).not.toHaveBeenCalled();
    expect(statePosts()).toHaveLength(0);
  });

  it("state change from a real send is reported once after 5 s; old-server 404 silences it", async () => {
    const { pollPrinter } = await load();
    dep.send.mockRejectedValue(new dep.RetryableSendError("connect ECONNREFUSED 10.0.0.10:9100"));
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/printer-state")) return new Response("Not found", { status: 404 });
      return ok();
    });
    fetchMock.mockResolvedValueOnce(job("job_s", "receipt"));
    await pollPrinter("https://dine.test", A as never);
    expect(statePosts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(statePosts()).toHaveLength(1);
    expect(statePosts()[0].url).toBe("https://dine.test/api/print/agent/printer-state?printerId=prn_a");
    expect(statePosts()[0].body).toMatchObject({ reachable: false, reason: "connect ECONNREFUSED 10.0.0.10:9100" });
    // Printer comes back and a probe is asked for: the old server hears nothing more.
    dep.send.mockReset().mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { "X-Print-Probe": "1" } }));
    await pollPrinter("https://dine.test", A as never);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(statePosts()).toHaveLength(1);
    expect(dep.probe).not.toHaveBeenCalled();
  });
});
