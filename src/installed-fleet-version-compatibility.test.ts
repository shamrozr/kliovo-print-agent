import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const dep = vi.hoisted(() => ({ db: null as unknown as DatabaseSync, ledger: null as any, version: "", deliver: vi.fn() }));
vi.mock("electron", () => ({ app: { getVersion: () => dep.version } }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./config", () => ({ loadConfig: () => ({ printers: [], printHoldMs: 60000 }) }));
vi.mock("./deliver", () => ({ deliverToPrinter: dep.deliver }));
vi.mock("./tcp-sender", () => ({ sendRawToPrinter: dep.deliver, RetryableSendError: class RetryableSendError extends Error {} }));
vi.mock("./held-validation",()=>({authorizeHeldDelivery:vi.fn().mockResolvedValue(undefined)}));
vi.mock("./health", () => ({ recordResult: vi.fn() }));
vi.mock("./store/db", () => ({ getStore: () => dep.db }));
vi.mock("./store/print-ledger", () => ({
 hasPrinted: (...args: any[]) => dep.ledger.hasPrinted(...args),
 beginSendAttempt: (...args: any[])=>dep.ledger.beginSendAttempt(...args), clearSendAttempt: (...args: any[])=>dep.ledger.clearSendAttempt(...args), pendingUncertainSends:()=>dep.ledger.pendingUncertainSends(), uncertainSend:(...args:any[])=>dep.ledger.uncertainSend(...args),
 isLedgerReady: () => dep.ledger.isLedgerReady(), markPrinted: (...args: any[]) => dep.ledger.markPrinted(...args),
 markAcked: (...args: any[]) => dep.ledger.markAcked(...args), pendingAcks: () => dep.ledger.pendingAcks(),
}));
import { legacyPollPrinter as v2_6_0, flushPendingAcks as flush_v2_6_0 } from "./polling-v2.6.0.fixture";
import * as ledger_v2_6_0 from "./store/print-ledger-v2.6.0.fixture";
import { legacyPollPrinter as v2_9_2, flushPendingAcks as flush_v2_9_2 } from "./polling-v2.9.2.fixture";
import * as ledger_v2_9_2 from "./store/print-ledger-v2.9.2.fixture";
import { legacyPollPrinter as v2_9_7, flushPendingAcks as flush_v2_9_7 } from "./polling-v2.9.7.fixture";
import * as ledger_v2_9_7 from "./store/print-ledger-v2.9.7.fixture";
import { legacyPollPrinter as v2_9_10, flushPendingAcks as flush_v2_9_10 } from "./polling-v2.9.10.fixture";
import * as ledger_v2_9_10 from "./store/print-ledger-v2.9.10.fixture";
import { legacyPollPrinter as v2_10_0, flushPendingAcks as flush_v2_10_0 } from "./polling-v2.10.0.fixture";
import * as ledger_v2_10_0 from "./store/print-ledger-v2.10.0.fixture";
import { legacyPollPrinter as v2_11_0, flushPendingAcks as flush_v2_11_0 } from "./polling-v2.11.0.fixture";
import * as ledger_v2_11_0 from "./store/print-ledger-v2.11.0.fixture";
import { legacyPollPrinter as v2_11_4, flushPendingAcks as flush_v2_11_4 } from "./polling-v2.11.4.fixture";
import * as ledger_v2_11_4 from "./store/print-ledger-v2.11.4.fixture";
import { legacyHeldPollPrinter as v2_13_0, flushPendingAcks as flush_v2_13_0 } from "./polling-v2.13.0.fixture";
import * as ledger_v2_13_0 from "./store/print-ledger-v2.13.0.fixture";
import { legacyPollPrinter as v1_7_1 } from "./polling-v1.7.1.fixture";
import { legacyPollPrinter as v2_2_0 } from "./polling-v2.2.0.fixture";
import {legacyPollPrinter as v2_15_1,flushPendingAcks as flush_v2_15_1} from "./polling-v2.15.1.fixture";
import * as ledger_v2_15_1 from "./store/print-ledger-v2.15.1.fixture";
const printer = { printerId: "fixture-kitchen", name: "Fixture Kitchen", agentKey: "fixture-secret", connection: "network", host: "fake.invalid", port: 9100 } as never;
const response = () => new Response(JSON.stringify({printJobId:"immutable-doc",bytesBase64:Buffer.from("KOT#1 exact original food").toString("base64"), templateType:"kitchen_ticket",printHoldMs:0,roundId:"fixed-round",deliveryCompatibility:"legacy"}),{status:200});
beforeEach(() => { vi.resetAllMocks(); dep.deliver.mockResolvedValue(undefined); dep.db = new DatabaseSync(":memory:"); dep.db.exec("CREATE TABLE printed_jobs (print_job_id TEXT PRIMARY KEY,printer_id TEXT,agent_key TEXT,printed_at INTEGER NOT NULL,acked INTEGER NOT NULL DEFAULT 0)"); });
afterEach(() => { dep.db.close(); vi.unstubAllGlobals(); });
const modern = [
 {version:"2.15.1",poll:v2_15_1,flush:flush_v2_15_1,ledger:ledger_v2_15_1,nack:true},
 {version:"2.6.0",poll:v2_6_0,flush:flush_v2_6_0,ledger:ledger_v2_6_0,nack:false},
 {version:"2.9.2",poll:v2_9_2,flush:flush_v2_9_2,ledger:ledger_v2_9_2,nack:true},
 {version:"2.9.7",poll:v2_9_7,flush:flush_v2_9_7,ledger:ledger_v2_9_7,nack:true},
 {version:"2.9.10",poll:v2_9_10,flush:flush_v2_9_10,ledger:ledger_v2_9_10,nack:true},
 {version:"2.10.0",poll:v2_10_0,flush:flush_v2_10_0,ledger:ledger_v2_10_0,nack:true},
 {version:"2.11.0",poll:v2_11_0,flush:flush_v2_11_0,ledger:ledger_v2_11_0,nack:true},
 {version:"2.11.4",poll:v2_11_4,flush:flush_v2_11_4,ledger:ledger_v2_11_4,nack:true},
 {version:"2.13.0",poll:v2_13_0,flush:flush_v2_13_0,ledger:ledger_v2_13_0,nack:true},
 ];
for (const client of modern) describe(`exact tagged ${client.version} polling + its real SQLite ledger`, () => {
 beforeEach(() => { dep.version = client.version; dep.ledger = client.ledger; client.ledger.initPrintLedger(); });
 it("accepts immutable response bytes and extra fields; bearer ACK retains original job identity", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response("{}",{status:200})); vi.stubGlobal("fetch",fetch);
  await client.poll("https://fixture.invalid",printer);
  expect(dep.deliver).toHaveBeenCalledOnce(); expect(dep.deliver.mock.calls[0].find(value=>Buffer.isBuffer(value))?.toString()).toBe("KOT#1 exact original food");
  expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer fixture-secret"); expect(fetch.mock.calls[0][1].headers["X-Agent-Version"]).toBe(client.version);
  expect(fetch.mock.calls[1][0]).toBe("https://fixture.invalid/api/print/immutable-doc"); expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer fixture-secret");
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({action:"ack"}); expect(client.ledger.hasPrinted("immutable-doc")).toBe(true); expect(client.ledger.pendingAcks()).toEqual([]);
 });
 it("retains lost ACK in the exact installed ledger and retries only the ACK after ledger reinitialization", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error("ACK connection lost")).mockResolvedValueOnce(new Response("{}",{status:200})); vi.stubGlobal("fetch",fetch);
  await client.poll("https://fixture.invalid",printer); expect(client.ledger.pendingAcks()).toMatchObject([{printJobId:"immutable-doc"}]);
  client.ledger.initPrintLedger(); await client.flush("https://fixture.invalid");
  expect(dep.deliver).toHaveBeenCalledOnce(); expect(fetch).toHaveBeenCalledTimes(3); expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({action:"ack"}); expect(client.ledger.pendingAcks()).toEqual([]);
 });
 it("refuses a physical resend for the same already-delivered immutable job", async () => {
  client.ledger.markPrinted("immutable-doc","fixture-kitchen","fixture-secret");
  const fetch=vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response("{}",{status:200})); vi.stubGlobal("fetch",fetch);
  await client.poll("https://fixture.invalid",printer); expect(dep.deliver).not.toHaveBeenCalled(); expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({action:"ack"});
 });
 it("preserves 204 idle with no JSON/body or printer I/O", async () => {
  const fetch=vi.fn().mockResolvedValue(new Response(null,{status:204}));vi.stubGlobal("fetch",fetch); await client.poll("https://fixture.invalid",printer);expect(dep.deliver).not.toHaveBeenCalled();expect(fetch).toHaveBeenCalledOnce();
 });
 it("never records failed transport as printed and exposes the version's exact failure-report capability", async () => {
  dep.deliver.mockRejectedValue(new Error("TCP connect timeout")); const fetch=vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response("{}",{status:200})); vi.stubGlobal("fetch",fetch);
  if(client.nack) await client.poll("https://fixture.invalid",printer); else await expect(client.poll("https://fixture.invalid",printer)).rejects.toThrow("TCP connect timeout");
  expect(client.ledger.hasPrinted("immutable-doc")).toBe(false); expect(dep.deliver).toHaveBeenCalledOnce();
  if(client.nack){expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer fixture-secret");expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({action:"nack",error:"TCP connect timeout"});}else expect(fetch).toHaveBeenCalledOnce();
 });
});
const obsolete = [
 {version:"1.7.1",poll:v1_7_1},
 {version:"2.2.0",poll:v2_2_0},
 ];
for (const client of obsolete) describe(`exact tagged ${client.version}: known unsupported authenticated receipt`, () => {
 beforeEach(() => { dep.version=client.version; });
 it("receives immutable bytes but ACK omits authorization: 401 is a release limitation, never a successful receipt", async () => {
  const fetch=vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response("{}",{status:401}));vi.stubGlobal("fetch",fetch);
  await client.poll("https://fixture.invalid",printer);expect(dep.deliver.mock.calls[0].find(value=>Buffer.isBuffer(value))?.toString()).toBe("KOT#1 exact original food");expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer fixture-secret");
  expect(fetch.mock.calls[1][1].headers.Authorization).toBeUndefined();expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({action:"ack"});
 });
 it("has no durable dedup: replay would physically duplicate, so server KOT reclaim must stay disabled", async () => {
  const fetch=vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response("{}",{status:401})).mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response("{}",{status:401}));vi.stubGlobal("fetch",fetch);
  await client.poll("https://fixture.invalid",printer);await client.poll("https://fixture.invalid",printer);expect(dep.deliver).toHaveBeenCalledTimes(2);
 });
 it("accepts bodyless 204 without printer I/O", async () => {const fetch=vi.fn().mockResolvedValue(new Response(null,{status:204}));vi.stubGlobal("fetch",fetch);await client.poll("https://fixture.invalid",printer);expect(dep.deliver).not.toHaveBeenCalled();expect(fetch).toHaveBeenCalledOnce();});
});

describe("exact installed2.15.1 interrupted network send",()=>{
 it("retains a send intent across initialization and NACKs uncertainty without another physical attempt",async()=>{
  dep.version="2.15.1";dep.ledger=ledger_v2_15_1;ledger_v2_15_1.initPrintLedger();
  expect(ledger_v2_15_1.beginSendAttempt("immutable-doc","fixture-kitchen","fixture-secret")).toBe(true);ledger_v2_15_1.initPrintLedger();
  const fetch=vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response("{}",{status:200}));vi.stubGlobal("fetch",fetch);
  await v2_15_1("https://fixture.invalid",printer);expect(dep.deliver).not.toHaveBeenCalled();expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({action:"nack",error:expect.stringMatching(/interrupted/)});expect(ledger_v2_15_1.hasPrinted("immutable-doc")).toBe(false);
 });
});
