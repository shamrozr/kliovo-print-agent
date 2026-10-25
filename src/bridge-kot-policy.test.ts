import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
const dep=vi.hoisted(()=>({handler:null as any,render:vi.fn(),send:vi.fn(),reserve:vi.fn(),mark:vi.fn()}));
vi.mock("http",()=>({default:{createServer:(handler:any)=>{dep.handler=handler;return {on:vi.fn(),listen:vi.fn()};}}}));
vi.mock("./config",()=>({loadConfig:()=>({lanAccess:false,printers:[{printerId:"kitchen",name:"Fixture Kitchen",agentKey:"fixture-key"}]})}));
vi.mock("./logger",()=>({logger:{info:vi.fn(),warn:vi.fn(),error:vi.fn()}}));
vi.mock("./render",()=>({renderJob:dep.render,renderContextFromPrinter:vi.fn(()=>({}))}));
vi.mock("./deliver",()=>({deliverToPrinter:dep.send}));
vi.mock("./store/print-ledger",()=>({deliveryClaimHeaders:()=>({}),deliveryClaimBody:()=>({}),clearSendAttempt:vi.fn(),hasPrinted:()=>false,markPrinted:dep.mark}));
vi.mock("./cloud-delivery-guard",async importOriginal=>({...await importOriginal<typeof import("./cloud-delivery-guard")>(),reserveBridgeDelivery:dep.reserve}));
vi.mock("./tcp-sender",()=>({RetryableSendError:class RetryableSendError extends Error{}}));
vi.mock("./health",()=>({recordResult:vi.fn(),getHealthSnapshot:vi.fn()}));
vi.mock("./store/repo",()=>({getPairingSecret:vi.fn(),setPairingSecret:vi.fn(),getStatus:vi.fn(),getCredentialsSyncedAt:vi.fn(),getUnsynced:vi.fn(),applyMirror:vi.fn(),markSynced:vi.fn(),setState:vi.fn(),setOwnTerminalId:vi.fn()}));
vi.mock("./biometric/adms-receiver",()=>({handleAdmsRequest:vi.fn()}));
vi.mock("./biometric/attendance-store",()=>({getQueueDepth:vi.fn()}));
vi.mock("./biometric/attendance-sync",()=>({getLastSyncAt:vi.fn()}));
vi.mock("./biometric/zk-adapter",()=>({getDeviceStatuses:vi.fn()}));
vi.mock("./store/pos-repo",()=>({authenticate:vi.fn(),verifyToken:vi.fn(),getMenu:vi.fn(),getTables:vi.fn(),getCombos:vi.fn(),getPaymentConfig:vi.fn(),listOrders:vi.fn(),createOrder:vi.fn(),addPayment:vi.fn(),updateStatus:vi.fn(),addItem:vi.fn(),voidItem:vi.fn(),refundPayment:vi.fn(),getOrder:vi.fn()}));
vi.mock("./store/idempotency",()=>({getAppliedOrderId:vi.fn(),recordApplied:vi.fn(),applyIdempotentOrderMutation:vi.fn()}));
vi.mock("./store/print-repo",()=>({getPrintDiagnostics:vi.fn()}));
vi.mock("./store/kot-auth",()=>({assertLocalKotActor:vi.fn()}));
vi.mock("./print/fire",()=>({fireOnCreate:vi.fn(),fireOnAddItem:vi.fn(),fireReceipt:vi.fn(),fireReceiptOnCreate:vi.fn()}));
import {startBridgeServer} from "./bridge-server";
async function post(body:object){
 const req=Object.assign(new EventEmitter(),{method:"POST",url:"/render-print",socket:{remoteAddress:"127.0.0.1"}});
 let status=0;const done= new Promise<{status:number;body:any}>(resolve=>{dep.handler(req,{writeHead:(value:number)=>{status=value;},end:(value:string)=>resolve({status,body:JSON.parse(value)})});});
 req.emit("data",JSON.stringify(body));req.emit("end");return done;
}
beforeEach(()=>{vi.resetAllMocks();dep.render.mockReturnValue(Buffer.from("receipt"));dep.send.mockResolvedValue(undefined);dep.reserve.mockResolvedValue(undefined);startBridgeServer();});
describe("actual bridge handler uses canonical kitchen policy before mutable render/dedup/device calls",()=>{
 for(const kind of ["kot","master_kot","void_kot"])for(const id of [undefined,"OFF:arbitrary","real-cloud-id"])it(`refuses ${kind} with ${id??"no job ID"}`,async()=>{
  const response=await post({printerId:"kitchen",printJobId:id,idempotencyKey:"same-untrusted-key",job:{kind,input:{orderId:"untrusted-live-food"}}});
  expect(response).toMatchObject({status:409,body:{ok:false,code:"KOT_CANONICAL_DELIVERY_REQUIRED",endpoint:"/local/print/kot"}});
  expect(dep.render).not.toHaveBeenCalled();expect(dep.send).not.toHaveBeenCalled();expect(dep.reserve).not.toHaveBeenCalled();expect(dep.mark).not.toHaveBeenCalled();
 });
 for(const kind of ["receipt","label"])it(`preserves ${kind} structured delivery`,async()=>{
  const response=await post({printerId:"kitchen",job:{kind,input:{}}});expect(response).toMatchObject({status:200,body:{ok:true,rendered:true}});expect(dep.render).toHaveBeenCalledOnce();expect(dep.send).toHaveBeenCalledOnce();
 });
});
