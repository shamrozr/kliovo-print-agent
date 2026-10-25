import {beforeEach,describe,expect,it,vi} from "vitest";
const dep=vi.hoisted(()=>({validate:vi.fn(),begin:vi.fn(),uncertain:vi.fn()}));
vi.mock("./held-validation",()=>({authorizeHeldDelivery:dep.validate}));
vi.mock("./store/print-ledger",()=>({beginSendAttempt:dep.begin,uncertainSend:dep.uncertain}));
import {reserveBridgeDelivery,structuredKitchenBridgeBlock} from "./cloud-delivery-guard";
beforeEach(()=>{vi.resetAllMocks();dep.begin.mockReturnValue(true);dep.validate.mockResolvedValue(undefined);});
describe("bridge enforces the server document before device I/O",()=>{
 it("checks server state before durable send reservation",async()=>{
  await reserveBridgeDelivery("https://test.invalid","job","kitchen","secret");
  expect(dep.validate).toHaveBeenCalledWith("https://test.invalid","job","secret");
  expect(dep.validate.mock.invocationCallOrder[0]).toBeLessThan(dep.begin.mock.invocationCallOrder[0]);
 });
 it("does not reserve queued/failed/cancelled jobs rejected by server",async()=>{
  dep.validate.mockRejectedValue(new Error("no longer printing"));
  await expect(reserveBridgeDelivery("server","job","printer","key")).rejects.toThrow();
  expect(dep.begin).not.toHaveBeenCalled();
 });
 it("does not contact or resend a known uncertain job",async()=>{
  dep.uncertain.mockReturnValue(true);
  await expect(reserveBridgeDelivery("server","job","printer","key")).rejects.toThrow(/uncertain/);
  expect(dep.validate).not.toHaveBeenCalled();expect(dep.begin).not.toHaveBeenCalled();
 });
 it("refuses a second atomic reservation",async()=>{
  dep.begin.mockReturnValue(false);
  await expect(reserveBridgeDelivery("server","job","printer","key")).rejects.toThrow(/reserved/);
 });
});

describe("structured kitchen bridge cannot bypass the canonical food ledger",()=>{
 for(const kind of ["kot","master_kot","void_kot"]) it(`blocks ${kind} before any transport or live-order renderer`,()=>{
  expect(structuredKitchenBridgeBlock(kind)).toMatchObject({code:"KOT_CANONICAL_DELIVERY_REQUIRED",endpoint:"/local/print/kot"});
  expect(dep.validate).not.toHaveBeenCalled();expect(dep.begin).not.toHaveBeenCalled();
 });
 it("preserves non-kitchen receipt and label compatibility",()=>{
  for(const kind of ["receipt","label"]) expect(structuredKitchenBridgeBlock(kind)).toBeNull();
 });
});
