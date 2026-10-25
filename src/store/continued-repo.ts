import { getStore } from "./db";
import { changeLogRowsToOps, type ChangeLogRow, type ContinuedOp } from "./continued-map";

/**
 * Ops for CONTINUED orders: change_log rows whose order originated ONLINE
 * (origin='online' in the mirror) and are not yet synced. Born-offline orders
 * are handled by getOfflineOrdersForPush (full state) — excluded here.
 */
export function getContinuedOrderOpsForPush(): ContinuedOp[] {
  const rows = getStore()
    .prepare(
      `SELECT cl.* FROM change_log cl
         JOIN orders o ON o.id = cl.entity_id
        WHERE cl.synced_at IS NULL
          AND o.origin = 'online'
          AND cl.op IN ('add_item','record_payment','update_status','void_item')
        ORDER BY cl.created_at ASC`
    )
    .all() as ChangeLogRow[];
  return changeLogRowsToOps(rows);
}

/** The change_log ids behind the ops, for markSynced after a successful push. */
export function getContinuedOpIds(): string[] {
  const rows = getStore()
    .prepare(
      `SELECT cl.id FROM change_log cl
         JOIN orders o ON o.id = cl.entity_id
        WHERE cl.synced_at IS NULL
          AND o.origin = 'online'
          AND cl.op IN ('add_item','record_payment','update_status','void_item')
        ORDER BY cl.created_at ASC`
    )
    .all() as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

// Proof-aware final handoff for the existing op-delta lane. Running owned work
// stays local; no full-order financial reconstruction is introduced here.
import {createHash} from 'node:crypto';
import {canonicalKotGrant} from './kot-grant';
import {getKotEvidence,freezeKotSyncFrame,acceptKotSyncFrame} from './kot-ledger';
export interface ContinuedKotPush {ops:ContinuedOp[];kotEvidenceFrames:Array<{orderId:string;kotEvidence:Record<string,any>}>}
export function getContinuedKotPush():ContinuedKotPush {
 const db=getStore();const ops=getContinuedOrderOpsForPush();const groups=new Map<string,ContinuedOp[]>();
 for(const op of ops)groups.set(op.orderId,[...(groups.get(op.orderId) ?? []),op]);
 const result:ContinuedKotPush={ops:[],kotEvidenceFrames:[]};
 for(const [orderId,orderOps] of groups){
  const owned=getKotEvidence(orderId);
  if(!owned){result.ops.push(...orderOps);continue;} // Legacy needs exact server op receipts; never counts/HTTP200.
  const row=db.prepare('SELECT status FROM orders WHERE id=?').get(orderId) as any;
  if(!row || !['completed','cancelled'].includes(row.status))continue;
  const businessOpsHash=createHash('sha256').update(canonicalKotGrant(orderOps)).digest('hex');
  const frozen=freezeKotSyncFrame(orderId,{ops:orderOps},{businessOpsHash});
  result.ops.push(...frozen.ops);result.kotEvidenceFrames.push({orderId,kotEvidence:frozen.kotEvidence});
 }
 return result;
}
export function settleContinuedKotPush(sent:ContinuedKotPush,body:any):string[] {
 if(body?.enabled!==true || !Array.isArray(body.acceptedOpIds))return [];
 const accepted=new Set(body.acceptedOpIds.filter((id:unknown)=>typeof id==='string'));
 const framed=new Map(sent.kotEvidenceFrames.map(frame=>[frame.orderId,frame]));const eligible=new Set<string>();
 for(const [orderId,frame] of framed){
  const ack=body.acceptedEvidenceFrames?.find((entry:any)=>entry.cloudOrderId===orderId && entry.localOrderId===frame.kotEvidence.localOrderId && entry.frameId===frame.kotEvidence.frameId && entry.contentHash===frame.kotEvidence.contentHash && entry.imported===true && entry.complete===true);
  const orderOps=sent.ops.filter(op=>op.orderId===orderId);
  if(ack && orderOps.every(op=>accepted.has(op.idempotencyId)) && acceptKotSyncFrame(ack))eligible.add(orderId);
 }
 return sent.ops.filter(op=>accepted.has(op.idempotencyId) && (!framed.has(op.orderId) || eligible.has(op.orderId))).map(op=>op.idempotencyId);
}
