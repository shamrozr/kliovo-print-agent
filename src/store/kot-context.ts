import {getStore} from './db';
export interface LocalKotContext {creatorUserId:string;assignedStaffId:string|null;terminalId:string;category:string}
/** Cloud rows need the exact mirrored principal. Never replace a null cloud terminal or creator with this cashier/till. */
export function readOrderKotContext(order:any):LocalKotContext {
 if(order.origin==='online') {
  const db=getStore();const exists=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='order_kot_context'").get();
  const row=exists ? db.prepare('SELECT * FROM order_kot_context WHERE order_id=?').get(order.id) as any : null;
  if(!row?.creator_user_id || !row?.terminal_id || !row?.category)throw new Error('KOT_CONTINUED_PRINCIPAL_REQUIRED: refresh exact cloud creator, waiter, terminal and category metadata');
  return {creatorUserId:row.creator_user_id,assignedStaffId:row.assigned_staff_id ?? null,terminalId:row.terminal_id,category:row.category};
 }
 let fields:any={};try{fields=JSON.parse(order.fields ?? '{}');}catch{/* Fail closed below */}
 if(!fields.creatorUserId || !order.terminal_id)throw new Error('KOT_POLICY_CONTEXT_MISSING: this local order needs its original authenticated creator and terminal');
 const category=String(order.source ?? 'dine_in').toLowerCase();
 if(!['dine_in','takeaway','delivery','foodpanda','aggregator'].includes(category))throw new Error('KOT_CATEGORY_UNSUPPORTED: this offline channel requires an exact signed category adapter');
 return {creatorUserId:fields.creatorUserId,assignedStaffId:fields.assignedStaffId ?? null,terminalId:order.terminal_id,category};
}
