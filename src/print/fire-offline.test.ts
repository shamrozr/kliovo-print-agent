import { DatabaseSync } from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import { generateKeyPairSync, sign } from 'node:crypto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const state=vi.hoisted(()=>({db:null as any,order:null as any,items:[] as any[],printers:[] as any[],deliver:vi.fn(),render:vi.fn(),renderer:null as any}));
vi.mock('../store/db',()=>({getStore:()=>state.db}));
vi.mock('../store/print-repo',()=>({getOrderRow:()=>state.order,getOrderItems:()=>state.items,getResolvablePrinters:()=>state.printers,getStation:()=>null,getTableName:()=> 'T1'}));
vi.mock('../store/repo',()=>({getOwnTerminalId:()=> 'terminal'}));
vi.mock('../kot-grant-client',()=>({offlineKotDeviceId:()=> 'device'}));
vi.mock('../deliver',()=>({deliverToPrinter:(...args:any[])=>state.deliver(...args)}));
vi.mock('../store/print-ledger',()=>({hasPrinted:()=>false,markPrinted:vi.fn()}));
vi.mock('../health',()=>({recordResult:vi.fn(),recordFallbackRoute:vi.fn()}));
vi.mock('../logger',()=>({logger:{info:vi.fn(),warn:vi.fn(),error:vi.fn()}}));
vi.mock('./logo',()=>({loadReceiptLogo:()=>null}));
vi.mock('./shared-kot-engine',()=>({loadKotRenderer:async()=>state.renderer ?? ({metadata:{templates:[{id:'template',type:'kitchen_ticket',blocks:{}}],identity:{timezone:'Asia/Karachi'},assets:[]},engine:{kotScopeForJob:(kind:any)=>kind,assemblePrintContext:(input:any)=>({...input,kotItems:input.kotSnapshot.items}),renderDocument:(input:any)=>state.render(input)},scriptRaster:()=>null}),hydrateKotAssets:()=>({}),freezeKotRenderRequest:(input:any)=>JSON.parse(JSON.stringify(input)),hydrateStoredKotRequest:(input:any)=>({...input,renderedAt:new Date(input.renderedAt)})}));
import { fireOnCreate, fireOnAddItem, fireStaffKot, repeatOfflineKot, offlineKotStatus, startOfflineKotTimers, confirmOfflineKotReceived, resumeReservedOfflineKotDeliveries } from './fire';
import { canonicalKotGrant } from '../store/kot-grant';
import { saveKotGrant, getKotEvidence, readKotDocuments, freezeKotSyncFrame, acceptKotSyncFrame } from '../store/kot-ledger';
import { RetryableSendError } from '../tcp-sender';
const {privateKey,publicKey}=generateKeyPairSync('ed25519');const key=publicKey.export({format:'pem',type:'spki'}).toString();
function grant(overrides:any={}) {
 const body:any={protocol:1,tenantId:'tenant',deviceId:'device',terminalId:'terminal',ownerEpoch:'epoch',revision:String(Math.random()),scope:'born_offline_only',issuedAt:'2026-01-01',expiresAt:'2099-01-01',printerIds:['printer','copy'],templateIds:['template'],decisions:['created','first_send','addition','manual','copy','recover'].map(action=>({creatorUserId:'cashier',assignedStaffId:null,terminalId:'terminal',category:overrides.category ?? 'dine_in',action,allowed:true,reason:'ON',printerId:'printer',templateId:'template',grouping:'combined',additionMode:'immediate',...overrides[action]})),...overrides.body};
 saveKotGrant({body,sig:sign(null,Buffer.from(canonicalKotGrant(body)),privateKey).toString('base64')},key);
}
function item(id='burger',quantity=1,extra:any={}){return {id,name:id,quantity,station_id:null,station_ids:null,kot_routing:null,modifiers:'[]',notes:null,kitchen_status:'pending',...extra};}
beforeEach(()=>{
 const db=new DatabaseSync(':memory:');state.db={exec:(sql:string)=>db.exec(sql),prepare:(sql:string)=>db.prepare(sql),close:()=>db.close(),transaction:(fn:Function)=>()=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}};
 state.db.exec("CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,permissions TEXT,is_active INTEGER); INSERT INTO users VALUES ('cashier','cashier','{\"allowedRoutes\":[\"/pos\"]}',1),('other-cashier','cashier','{\"allowedRoutes\":[\"/orders\"]}',1),('blocked','staff','{\"allowedRoutes\":[\"/settings\"]}',1),('disabled','owner','{}',0)");
 state.db.exec("CREATE TABLE orders(id TEXT PRIMARY KEY,status TEXT,synced_at INTEGER); INSERT INTO orders VALUES ('order','pending',NULL)");
 state.db.exec("CREATE TABLE order_kot_context(order_id TEXT PRIMARY KEY,creator_user_id TEXT,assigned_staff_id TEXT,terminal_id TEXT,category TEXT); INSERT INTO order_kot_context VALUES ('order','cashier',NULL,'terminal','foodpanda')");
 state.order={id:'order',reference:'OFF-1',source:'dine_in',status:'pending',origin:'offline',terminal_id:'terminal',fields:JSON.stringify({creatorUserId:'cashier'}),created_at:Date.now()};
 state.items=[item()];state.printers=[{id:'printer',is_active:1,paper_width:80},{id:'copy',is_active:1,paper_width:80}];
 state.renderer=null;state.deliver.mockReset().mockResolvedValue(undefined);state.render.mockReset().mockImplementation(input=>({supported:true,bands:[],bytes:Buffer.from(JSON.stringify({number:input.context.kotNumber,status:input.context.kotStatus,items:input.context.kotSnapshot.items}))}));grant();
});
afterEach(()=>{vi.useRealTimers();state.db.close();});
it('automatic placement plus immediate staff Send creates exactly one original round',async()=>{
 expect((await fireOnCreate('order')).outcome).toBe('client_acknowledged');
 expect((await fireStaffKot('order','cashier')).outcome).toBe('nothing_new');
 expect(state.deliver).toHaveBeenCalledTimes(1);expect(getKotEvidence('order')?.rounds).toHaveLength(1);
});
it('manual initial respects first-send cell even when created is OFF',async()=>{
 grant({created:{allowed:false},first_send:{allowed:true}});
 expect((await fireOnCreate('order')).outcome).toBe('blocked');
 expect((await fireOnAddItem('order')).outcome).toBe('waiting');
 expect((await fireStaffKot('order','cashier')).outcome).toBe('client_acknowledged');
 expect(state.deliver).toHaveBeenCalledTimes(1);
});
it('manual OFF blocks ordinary Send, addition auto OFF waits, enabled manual emits only added food',async()=>{
 await fireOnCreate('order');state.items.push(item('dip'));grant({addition:{allowed:false},manual:{allowed:false}});
 expect((await fireOnAddItem('order')).outcome).toBe('blocked');expect((await fireStaffKot('order','cashier')).outcome).toBe('blocked');
 expect(state.deliver).toHaveBeenCalledTimes(1);
 grant({addition:{allowed:false},manual:{allowed:true}});
 expect((await fireStaffKot('order','cashier')).outcome).toBe('client_acknowledged');
 expect(getKotEvidence('order')?.rounds[1].allocations).toEqual([{localItemId:'dip',quantity:1,targetQuantity:1}]);
});
it('running quantity increase prints only the increase without resetting old kitchen stage',async()=>{
 await fireOnCreate('order');state.items=[item('burger',3,{kitchen_status:'preparing'})];await fireOnAddItem('order');
 expect(getKotEvidence('order')?.rounds[1].allocations[0].quantity).toBe(2);expect(state.items[0].kitchen_status).toBe('preparing');
 await fireOnAddItem('order');expect(state.deliver).toHaveBeenCalledTimes(2);
});
it('definite prewrite failure reserves food and explicit recovery retains original number/items and request key',async()=>{
 state.deliver.mockRejectedValueOnce(new RetryableSendError('not connected'));
 expect((await fireOnCreate('order')).outcome).toBe('failed');const original=readKotDocuments('order')[0];
 await fireStaffKot('order','cashier');expect(state.deliver).toHaveBeenCalledTimes(1);
 expect((await repeatOfflineKot('order',original.id,'recovery-key','cashier',true)).outcome).toBe('client_acknowledged');
 await repeatOfflineKot('order',original.id,'recovery-key','cashier',true);expect(state.deliver).toHaveBeenCalledTimes(2);
 expect((await repeatOfflineKot('order',original.id,'another-recovery-key','cashier',true)).outcome).toBe('blocked');expect(state.deliver).toHaveBeenCalledTimes(2);
 expect(getKotEvidence('order')?.rounds).toHaveLength(1);expect(readKotDocuments('order')[1].snapshot).toEqual(original.snapshot);
});
it('uncertain delivery never automatically retries or permits a copy/recovery',async()=>{
 state.deliver.mockRejectedValueOnce(new Error('connection lost after write'));
 expect((await fireOnCreate('order')).outcome).toBe('uncertain');const original=readKotDocuments('order')[0];
 await fireOnCreate('order');await fireStaffKot('order','cashier');
 expect((await repeatOfflineKot('order',original.id,'recovery-key','cashier',true)).outcome).toBe('blocked');
 expect((await repeatOfflineKot('order',original.id,'copy-key','cashier')).outcome).toBe('blocked');expect(state.deliver).toHaveBeenCalledTimes(1);
});
it('historical explicit copy preserves old items after additions and same copy request never prints twice',async()=>{
 await fireOnCreate('order');const original=readKotDocuments('order')[0];state.items.push(item('dip'));await fireOnAddItem('order');
 await repeatOfflineKot('order',original.id,'copy-request-key','cashier');await repeatOfflineKot('order',original.id,'copy-request-key','cashier');
 const copy=readKotDocuments('order').find(doc=>doc.intent==='reprint_copy')!;expect(copy.snapshot).toEqual(original.snapshot);expect(state.deliver).toHaveBeenCalledTimes(3);expect(getKotEvidence('order')?.rounds).toHaveLength(2);
});
it('routing station IDs and copies come from signed routes; unavailable copy aborts the whole round',async()=>{
 grant({created:{grouping:'per_station',printerId:null},body:{stationRoutes:[{id:'grill',defaultPrinterId:'printer',copyPrinterIds:['copy']}]}});
 state.items=[item('burger',1,{station_id:'grill'})];state.printers[1].is_active=0;
 expect((await fireOnCreate('order')).outcome).toBe('blocked');expect(getKotEvidence('order')?.rounds ?? []).toHaveLength(0);expect(state.deliver).not.toHaveBeenCalled();
 state.printers[1].is_active=1;await fireOnCreate('order');expect(state.deliver).toHaveBeenCalledTimes(2);
 expect(getKotEvidence('order')?.rounds[0].destinations.find(doc=>doc.role==='copy')?.intent).toBe('routing_copy');
});
it('timed additions debounce, retain a bounded first pending clock and fire once after restart-safe timer',async()=>{
 vi.useFakeTimers();await fireOnCreate('order');grant({addition:{additionMode:'auto',settleSeconds:10,maxHoldSeconds:15}});state.items.push(item('dip'));
 await fireOnAddItem('order');startOfflineKotTimers();await vi.advanceTimersByTimeAsync(9000);expect(state.deliver).toHaveBeenCalledTimes(1);
 state.items.push(item('drink'));await fireOnAddItem('order');await vi.advanceTimersByTimeAsync(6000);expect(state.deliver).toHaveBeenCalledTimes(2);
 expect(getKotEvidence('order')?.rounds[1].allocations.map(line=>line.localItemId).sort()).toEqual(['dip','drink']);
});
it('cached signed policy plus finalized frame survives ACK loss and prevents post-handoff printing/mutations',async()=>{
 await fireOnCreate('order');state.db.prepare("UPDATE orders SET status='completed' WHERE id='order'").run();
 const first=freezeKotSyncFrame('order',{items:[{localItemId:'burger'}]});expect(freezeKotSyncFrame('order',{items:[]})).toEqual(first);
 const frame=first.kotEvidence;expect(acceptKotSyncFrame({...frame,imported:false})).toBe(false);expect(acceptKotSyncFrame({...frame,imported:true})).toBe(true);
 state.items.push(item('dip'));expect((await fireOnAddItem('order')).outcome).toBe('blocked');expect(()=>state.db.prepare("UPDATE orders SET status='pending' WHERE id='order'").run()).toThrow('READ_ONLY');
});
it('unsupported compact combos and full-order additions refuse before consuming a number',async()=>{
 state.items=[item('combo',1,{combo_id:'combo'})];expect((await fireOnCreate('order')).outcome).toBe('blocked');expect(getKotEvidence('order')?.rounds ?? []).toHaveLength(0);
 state.items=[item()];await fireOnCreate('order');grant({body:{addedScope:'full_order',oncePerItem:false}});state.items.push(item('dip'));expect((await fireOnAddItem('order')).outcome).toBe('blocked');expect(getKotEvidence('order')?.rounds).toHaveLength(1);
});

it('another active authorized cashier uses original policy tuple; forbidden and disabled actors cannot print',async()=>{
 grant({created:{allowed:false}});
 expect((await fireStaffKot('order','blocked')).outcome).toBe('blocked');
 expect((await fireStaffKot('order','disabled')).outcome).toBe('blocked');
 expect((await fireStaffKot('order','other-cashier')).outcome).toBe('client_acknowledged');
 expect(getKotEvidence('order')?.rounds[0].principal.creatorUserId).toBe('cashier');
});

it('actual shared context assembly and custom designer render preserve new food, Urdu raster and historical copy',async()=>{
 const root='/Users/shamrozakram/Desktop/KLIOVO/Kliovo-Dine-kot-implementation';
 const bundle=readFileSync(root+'/dist/till-engine/print-engine.js','utf8');
 const engine=await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(bundle).toString('base64')}`);
 const canvas=createRequire(root+'/package.json')('@napi-rs/canvas');
 for(const [weight,file] of [[400,'Regular'],[700,'Bold']] as const)canvas.GlobalFonts.register(readFileSync(root+`/public/label-fonts/NotoSansArabic-${file}.ttf`),`kliovo-script-${weight}`);
 const fixture=JSON.parse(readFileSync(root+'/docs/desktop-pos/golden/print-corpus/01-kitchen-ticket-station.json','utf8'));
 const template={...fixture.pure.template,id:'template',blocks:{...fixture.pure.template.blocks,blocks:[{id:'custom',type:'text',content:'CUSTOM KITCHEN'},...fixture.pure.template.blocks.blocks]}};
 state.renderer={metadata:{templates:[template],identity:{name:'Fixture Restaurant',slug:'fixture',currency:'PKR',timezone:'Asia/Karachi',settings:{},taxRegLines:[]},assets:[]},engine,scriptRaster:engine.createCanvasScriptRaster({createCanvas:canvas.createCanvas,resolveFont:(opts:any)=>`${opts.fontPx}px "kliovo-script-${opts.bold?700:400}"`},{strict:true})};
 state.items=[item('burger',1,{name:'Burger'})];
 const initial=await fireOnCreate('order');expect(initial.outcome).toBe('client_acknowledged');
 const original=readKotDocuments('order')[0];const firstBytes=Buffer.from(original.bytesBase64,'base64').toString('utf8');expect(firstBytes).toContain('CUSTOM KITCHEN');expect(firstBytes).toContain('KOT #1');expect(firstBytes).toContain('Burger');
 state.items.push(item('dip',1,{name:'اردو ڈپ'}));expect((await fireOnAddItem('order')).outcome).toBe('client_acknowledged');
 const added=readKotDocuments('order').find(doc=>doc.roundId!==original.roundId)!;expect(added.snapshot.items).toEqual([expect.objectContaining({id:'dip',quantity:1})]);expect(Buffer.from(added.bytesBase64,'base64').toString('utf8')).not.toContain('Burger');
 expect((await repeatOfflineKot('order',original.id,'actual-shared-copy','other-cashier')).outcome).toBe('client_acknowledged');
 const copy=readKotDocuments('order').find(doc=>doc.intent==='reprint_copy')!;expect(Buffer.from(copy.bytesBase64,'base64').toString('utf8')).toContain('REPRINT - COPY');expect(copy.snapshot).toEqual(original.snapshot);
});

it('auto-OFF order has signed ownership before any ticket and freezes a zero-round final frame without legacy downgrade',async()=>{
 grant({created:{allowed:false},first_send:{allowed:false},manual:{allowed:false},addition:{allowed:false}});
 expect((await fireOnCreate('order')).outcome).toBe('blocked');expect(getKotEvidence('order')?.rounds).toHaveLength(0);
 state.db.prepare("UPDATE orders SET status='completed' WHERE id='order'").run();
 const frame=freezeKotSyncFrame('order',{items:[{localItemId:'burger'}]});expect(frame.kotEvidence.complete).toBe(true);expect(frame.kotEvidence.rounds).toHaveLength(0);expect(state.deliver).not.toHaveBeenCalled();
});

it('staff receipt keeps uncertain evidence and permits an explicit historical copy without fake device ACK',async()=>{
 state.deliver.mockRejectedValueOnce(new Error('lost after write'));await fireOnCreate('order');const original=readKotDocuments('order')[0];
 expect(()=>confirmOfflineKotReceived('order',original.id,'other-cashier','')).toThrow('REASON_REQUIRED');
 confirmOfflineKotReceived('order',original.id,'other-cashier','Kitchen has this exact slip');
 expect(readKotDocuments('order')[0]).toMatchObject({state:'uncertain',operatorReceived:{source:'staff_observation',actorId:'other-cashier'}});expect(state.deliver).toHaveBeenCalledTimes(1);
 await repeatOfflineKot('order',original.id,'receipt-confirmed-copy','other-cashier');expect(state.deliver).toHaveBeenCalledTimes(2);expect(getKotEvidence('order')?.rounds).toHaveLength(1);
 expect(getKotEvidence('order')?.rounds[0].destinations.find(doc=>doc.id===original.id)?.attempts[0].state).toBe('uncertain');
});
it('reviewed uncertain resend requires every explicit check, current manual ON and fresh active source; one stable copy only',async()=>{
 state.deliver.mockRejectedValueOnce(new Error('lost after write'));await fireOnCreate('order');const original=readKotDocuments('order')[0];
 const review={reason:'Kitchen confirmed missing; stopped old device queue',kitchenConfirmedMissing:true,possibleDuplicateAcknowledged:true,deviceQueueStopped:true};
 expect((await repeatOfflineKot('order',original.id,'reviewed-key','other-cashier',false,{...review,deviceQueueStopped:false})).outcome).toBe('blocked');
 grant({copy:{allowed:false}});expect((await repeatOfflineKot('order',original.id,'reviewed-key','other-cashier',false,review)).outcome).toBe('blocked');
 grant({copy:{allowed:true}});expect((await repeatOfflineKot('order',original.id,'reviewed-key','other-cashier',false,review)).outcome).toBe('client_acknowledged');
 await repeatOfflineKot('order',original.id,'reviewed-key','other-cashier',false,review);expect(state.deliver).toHaveBeenCalledTimes(2);
 const documents=readKotDocuments('order');expect(documents.find(doc=>doc.id===original.id)).toMatchObject({state:'uncertain',supersededBy:expect.any(String)});
 expect(documents.find(doc=>doc.intent==='reviewed_recovery')).toMatchObject({principal:{action:'copy'},reviewedRecoveryAudit:{actorId:'other-cashier',requestKey:'reviewed-key'}});expect(getKotEvidence('order')?.rounds).toHaveLength(1);
});
it('reviewed resend refuses an old or closed source and cannot release original reservation',async()=>{
 state.deliver.mockRejectedValueOnce(new Error('lost after write'));await fireOnCreate('order');const original=readKotDocuments('order')[0];
 state.db.prepare("UPDATE kot_rounds SET created_at=?").run(new Date(Date.now()-301000).toISOString());
 const review={reason:'Reviewed missing ticket',kitchenConfirmedMissing:true,possibleDuplicateAcknowledged:true,deviceQueueStopped:true};
 expect((await repeatOfflineKot('order',original.id,'old-review-key','other-cashier',false,review)).outcome).toBe('blocked');expect(state.deliver).toHaveBeenCalledTimes(1);
});

it('process crash before first I/O resumes the same saved destination, while uncertain rows never auto-resend',async()=>{
 await fireOnCreate('order');const original=readKotDocuments('order')[0];
 // Model crash after the transaction committed and before beginSendAttempt.
 state.db.prepare("DELETE FROM kot_attempts WHERE document_id=?").run(original.id);state.db.prepare("UPDATE kot_documents SET state='reserved' WHERE id=?").run(original.id);state.deliver.mockClear();
 await resumeReservedOfflineKotDeliveries();await resumeReservedOfflineKotDeliveries();expect(state.deliver).toHaveBeenCalledTimes(1);expect(getKotEvidence('order')?.rounds).toHaveLength(1);
 state.db.prepare("UPDATE kot_documents SET state='uncertain' WHERE id=?").run(original.id);await resumeReservedOfflineKotDeliveries();expect(state.deliver).toHaveBeenCalledTimes(1);
});

it('print-once ON overrides full-order presentation choice and still prints only new food',async()=>{
 await fireOnCreate('order');grant({body:{addedScope:'full_order',oncePerItem:true}});state.items.push(item('dip'));expect((await fireOnAddItem('order')).outcome).toBe('client_acknowledged');expect(getKotEvidence('order')?.rounds[1].allocations).toEqual([{localItemId:'dip',quantity:1,targetQuantity:1}]);
});

it('initial first-send OFF is not bypassed by an enabled ordinary manual cell',async()=>{
 grant({created:{allowed:false},first_send:{allowed:false},manual:{allowed:true}});await fireOnCreate('order');expect((await fireStaffKot('order','cashier')).outcome).toBe('blocked');expect(getKotEvidence('order')?.rounds).toHaveLength(0);expect(state.deliver).not.toHaveBeenCalled();
});
it('pending approval and unknown channels fail closed instead of using dine-in policy',async()=>{
 state.order.fields=JSON.stringify({creatorUserId:'cashier',pendingApproval:true});expect((await fireOnCreate('order')).outcome).toBe('blocked');expect(state.deliver).not.toHaveBeenCalled();
 state.order.fields=JSON.stringify({creatorUserId:'cashier'});state.order.source='unknown_marketplace';expect((await fireOnCreate('order')).reason).toContain('CATEGORY_UNSUPPORTED');expect(state.deliver).not.toHaveBeenCalled();
});

it('signed marketplace gate blocks born orders and requires matching server approval for a continued order',async()=>{
 state.order.source='foodpanda';grant({category:'foodpanda',body:{confirmGate:{gateChannels:['aggregator'],approvalEnabled:false}}});expect((await fireOnCreate('order')).reason).toContain('APPROVAL_REQUIRED');expect(state.deliver).not.toHaveBeenCalled();
 state.order.origin='online';const continued={scope:'continued_order',orderId:'order',baseline:{kotSequence:0,allocations:[],documents:[]},confirmGate:{gateChannels:['aggregator'],approvalEnabled:true}};
 grant({category:'foodpanda',body:continued});expect((await fireOnCreate('order')).reason).toContain('APPROVAL_REQUIRED');
 grant({category:'foodpanda',body:{...continued,approval:{orderId:'another-order',approved:true}}});expect((await fireOnCreate('order')).reason).toContain('APPROVAL_REQUIRED');
 grant({category:'foodpanda',body:{...continued,approval:{orderId:'order',approved:true}}});expect((await fireOnCreate('order')).outcome).toBe('client_acknowledged');expect(state.deliver).toHaveBeenCalledTimes(1);
});

it('noncombined unrouted fallback does not inherit combined copy printers',async()=>{
 grant({created:{grouping:'per_station',copyPrinterIds:['copy']}});await fireOnCreate('order');expect(state.deliver).toHaveBeenCalledTimes(1);expect(getKotEvidence('order')?.rounds[0].destinations).toHaveLength(1);
});
