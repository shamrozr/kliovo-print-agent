import { describe, expect, it, vi } from "vitest";
const dep=vi.hoisted(()=>({send:vi.fn()}));
vi.mock("electron",()=>({app:{getVersion:()=>"2.13.0"}}));
vi.mock("./logger",()=>({logger:{info:vi.fn(),warn:vi.fn(),error:vi.fn()}}));
vi.mock("./config",()=>({loadConfig:()=>({printHoldMs:60000,printers:[]})}));
vi.mock("./deliver",()=>({deliverToPrinter:dep.send}));
vi.mock("./health",()=>({recordResult:vi.fn()}));
vi.mock("./store/print-ledger",()=>({hasPrinted:()=>false,markPrinted:vi.fn(),markAcked:vi.fn(),isLedgerReady:()=>true,pendingAcks:()=>[]}));
vi.mock("./tcp-sender",()=>({sendRawToPrinter:dep.send,RetryableSendError:class RetryableSendError extends Error{}}));
import {RetryableSendError} from "./tcp-sender";
import {legacyHeldPollPrinter,heldCount,resolveHoldMs} from "./polling-v2.13.0.fixture";
describe("exact installed 2.13.0 RAM-hold adapter",()=>{
 it("responsehold0 overrides local60s without changing config and NACKs a preconnectfailure instead of retaining bytes",async()=>{
  dep.send.mockRejectedValue(new RetryableSendError("TCP connect timeout"));
  const fetch=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({printJobId:"immutable-doc",bytesBase64:"Zm9vZA==",printHoldMs:0,printCompatibilityReason:"KOT_LEGACY_HOLD_REQUIRES_SERVER_VALIDATION"}),{status:200})).mockResolvedValueOnce(new Response("{}",{status:200}));vi.stubGlobal("fetch",fetch);
  await legacyHeldPollPrinter("https://test.invalid",{printerId:"kitchen",name:"Kitchen",agentKey:"test-secret",connection:"network",host:"fake.invalid",port:9100} as never);
  expect(resolveHoldMs("kitchen",60000)).toBe(0);expect(heldCount("kitchen")).toBe(0);
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({action:"nack",error:"TCP connect timeout"});
  expect(dep.send).toHaveBeenCalledOnce();
 });
});
