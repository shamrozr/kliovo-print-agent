import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { probeTcp } from "./tcp-sender";

const servers: net.Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))); });

function listen(onSocket: (s: net.Socket) => void): Promise<number> {
  const server = net.createServer(onSocket);
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

describe("probeTcp against a real socket", () => {
  it("connects, writes zero bytes and closes", async () => {
    let received = 0;
    const closed = new Promise<void>((resolveClosed) => {
      void listen((s) => {
        s.on("data", (d) => (received += d.length));
        s.on("end", () => { s.end(); resolveClosed(); });
      }).then(async (port) => {
        await expect(probeTcp("127.0.0.1", port, 2_000)).resolves.toBeUndefined();
      });
    });
    await closed;
    expect(received).toBe(0);
  });

  it("rejects when nothing listens", async () => {
    const port = await listen(() => {});
    await new Promise((r) => servers.pop()!.close(r));
    await expect(probeTcp("127.0.0.1", port, 2_000)).rejects.toThrow();
  });
});
