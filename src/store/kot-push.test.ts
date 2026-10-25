import {DatabaseSync} from 'node:sqlite';
import {beforeEach,afterEach,expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({db:null as any}));vi.mock('./db',()=>({getStore:()=>state.db,prune:vi.fn(),DB_PATH:'/fixture-only'}));
import {SCHEMA_SQL} from './schema';
import {getOfflineOrdersForPush,markOrdersPushed} from './repo';
import {captureKotLocalOwner,reserveKotRound,acceptKotSyncFrame} from './kot-ledger';
import {planPushSettlement} from '../cloud-push-plan';
const grant={body:{tenantId:'tenant',deviceId:'device',ownerEpoch:'epoch',revision:'rev'},sig:'fixture'};
const principal={creatorUserId:'cashier',assignedStaffId:null,terminalId:'terminal',category:'dine_in',action:'created' as const};
beforeEach(()=>{const db=new DatabaseSync(':memory:');state.db={exec:(sql:string)=>db.exec(sql),prepare:(sql:string)=>db.prepare(sql),close:()=>db.close(),transaction:(fn:Function)=>()=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}};db.exec(SCHEMA_SQL);db.prepare('INSERT INTO orders(id,reference,status,source,fields,created_at) VALUES (?,?,?,?,?,?)').run('order','OFF-1','pending','dine_in',JSON.stringify({creatorUserId:'cashier',kotProtocol:1}),Date.now());db.prepare('INSERT INTO order_items(id,order_id,name,quantity,unit_price,total_price) VALUES (?,?,?,?,?,?)').run('local-item','order','Food',1,100,100);});afterEach(()=>state.db.close());
it('new protocol cannot downgrade into legacy replay before its signed owner is cached',()=>{expect(getOfflineOrdersForPush()).toEqual([]);state.db.prepare("UPDATE orders SET status='completed'").run();expect(getOfflineOrdersForPush()).toEqual([]);});
it('active signed owner with no rounds stays local until finalization',()=>{captureKotLocalOwner('order',grant);expect(getOfflineOrdersForPush()).toEqual([]);});
it('final zero-round frame uses stable IDs, freezes money, and only exact imported ACK hands off',()=>{
 captureKotLocalOwner('order',grant);state.db.prepare("UPDATE orders SET status='completed'").run();const first=getOfflineOrdersForPush();expect(first).toHaveLength(1);expect(first[0].payload.items[0].localItemId).toBe('local-item');expect(first[0].payload.kotEvidence?.rounds).toEqual([]);expect(getOfflineOrdersForPush()).toEqual(first);
 expect(()=>state.db.prepare("UPDATE order_items SET quantity=2 WHERE order_id='order'").run()).toThrow('READ_ONLY');
 expect(planPushSettlement(first,{accepted:1}).settled).toHaveLength(0);const frame=first[0].payload.kotEvidence!;const ack={localOrderId:'order',frameId:frame.frameId,contentHash:frame.contentHash,complete:true,imported:true,needsReview:true};expect(acceptKotSyncFrame(ack)).toBe(true);expect(state.db.prepare('SELECT state FROM kot_sync_frames').get().state).toBe('review');const settled=planPushSettlement(first,{acceptedEvidenceFrames:[ack]}).settled;markOrdersPushed(settled.map(row=>row.orderId));expect(getOfflineOrdersForPush()).toEqual([]);
});
it('round quantities in final payload preserve local food identities without positional matching',()=>{
 captureKotLocalOwner('order',grant);reserveKotRound({tenantId:'tenant',deviceId:'device',ownerEpoch:'epoch',orderId:'order',policyGrant:grant,principal,items:[{id:'local-item',name:'Food',quantity:1}],buildDestinations:(items)=>[{printerId:'p',templateId:'t',scope:null,role:'primary',snapshot:{schema:1,items},renderInput:{},bytesBase64:'AA=='}]});state.db.prepare("UPDATE orders SET status='completed'").run();const frame=getOfflineOrdersForPush()[0].payload;expect(frame.kotEvidence?.rounds[0].allocations[0].localItemId).toBe(frame.items[0].localItemId);
});
