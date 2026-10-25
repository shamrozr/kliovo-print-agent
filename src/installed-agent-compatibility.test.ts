import { beforeEach, describe, expect, it, vi } from "vitest";
const dep=vi.hoisted(()=>({deliver:vi.fn(),hasPrinted:vi.fn(),markPrinted:vi.fn(),markAcked:vi.fn()}));
vi.mock("electron",()=>({app:{getVersion:()=>"2.11.4"}}));
vi.mock("./logger",()=>({logger:{info:vi.fn(),warn:vi.fn(),error:vi.fn()}}));
vi.mock("./config",()=>({loadConfig:()=>({printers:[]})}));
vi.mock("./deliver",()=>({deliverToPrinter:dep.deliver}));
vi.mock("./health",()=>({recordResult:vi.fn()}));
vi.mock("./store/print-ledger",()=>({hasPrinted:dep.hasPrinted,markPrinted:dep.markPrinted,markAcked:dep.markAcked,isLedgerReady:()=>true,pendingAcks:()=>[]}));
import { legacyPollPrinter } from "./polling-v2.11.4.fixture";
const printer={printerId:"kitchen",name:"Kitchen",agentKey:"test-secret",connection:"network",host:"fake.invalid",port:9100} as never;
beforeEach(()=>{vi.resetAllMocks();dep.deliver.mockResolvedValue(undefined);});
describe("exact v2.11.4 installed-family polling against compatible server response",()=>{
 it("accepts frozen bytes and unknown added response fields, then bearer ACKs the same identity",async()=>{
  const fetch=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({printJobId:"immutable-doc",bytesBase64:Buffer.from("KOT#1 fixed food").toString("base64"),templateType:"kitchen_ticket",openDrawer:false,printHoldMs:null,roundId:"round-1"}),{status:200})).mockResolvedValueOnce(new Response(JSON.stringify({success:true}),{status:200}));
  vi.stubGlobal("fetch",fetch);
  await legacyPollPrinter("https://test.invalid",printer);
  expect(dep.deliver).toHaveBeenCalledOnce();expect(dep.deliver.mock.calls[0][1].toString()).toBe("KOT#1 fixed food");
  expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer test-secret");
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({action:"ack"});
  expect(fetch.mock.calls[1][0]).toContain("immutable-doc");
 });
 it("does not resend physical bytes after an ACK loss when the job is redelivered",async()=>{
  dep.hasPrinted.mockReturnValue(true);
  const fetch=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({printJobId:"immutable-doc",bytesBase64:"Zm9vZA=="}),{status:200})).mockResolvedValueOnce(new Response("{}",{status:200}));vi.stubGlobal("fetch",fetch);
  await legacyPollPrinter("https://test.invalid",printer);
  expect(dep.deliver).not.toHaveBeenCalled();expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({action:"ack"});
 });
 it("keeps 204 idle responses bodyless and does not attempt to render food",async()=>{
  vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response(null,{status:204})));
  await legacyPollPrinter("https://test.invalid",printer);expect(dep.deliver).not.toHaveBeenCalled();
 });
});
