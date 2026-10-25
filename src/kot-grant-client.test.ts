import {beforeEach,expect,it,vi,afterEach} from 'vitest';
const state=vi.hoisted(()=>({values:new Map<string,string>(),grants:[] as any[],saved:[] as any[],bodies:[] as any[],fields:new Map<string,string>(),cacheFailure:false}));
vi.mock('./config',()=>({loadConfig:()=>({serverUrl:'https://fixture.invalid',offlineDeviceKey:'fixture'})}));
vi.mock('./store/repo',()=>({getState:(key:string)=>state.values.get(key) ?? null,setState:(key:string,value:string)=>state.values.set(key,value),getOwnTerminalId:()=> 'terminal'}));
vi.mock('./store/db',()=>({getStore:()=>({prepare:()=>({get:(id:string)=>({fields:state.fields.get(id)}),all:()=>[]})})}));
vi.mock('./store/kot-ledger',()=>({getKotGrants:()=>state.grants,saveKotGrant:(grant:any,key:string)=>state.saved.push({grant,key})}));
vi.mock('./print/shared-kot-engine',()=>({cacheKotRenderer:async()=>{if(state.cacheFailure)throw new Error('asset unavailable');}}));
vi.mock('./store/kot-context',()=>({readOrderKotContext:(order:any)=>{const fields=JSON.parse(order.fields ?? '{}');if(!fields.creatorUserId)throw new Error('KOT_CONTINUED_PRINCIPAL_REQUIRED');return {creatorUserId:fields.creatorUserId,assignedStaffId:fields.assignedStaffId ?? null,terminalId:'terminal',category:'dine_in'};}}));
vi.mock('./print/fire',()=>({captureOfflineKotOwnership:vi.fn()}));
import {refreshOfflineKotGrant} from './kot-grant-client';
beforeEach(()=>{state.values.clear();state.grants=[];state.saved=[];state.bodies=[];state.fields.clear();state.cacheFailure=false;vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{const body=JSON.parse(init.body);state.bodies.push(body);throw new Error('lost mint response');}));});
afterEach(()=>vi.unstubAllGlobals());
it('lost mint response plus process restart keeps the persisted ownership epoch; other orders get another epoch',async()=>{
 state.fields.set('one',JSON.stringify({creatorUserId:'original-cashier',assignedStaffId:'waiter'}));state.fields.set('two',JSON.stringify({creatorUserId:'original-cashier',assignedStaffId:'waiter'}));
 await expect(refreshOfflineKotGrant('current-cashier','one')).rejects.toThrow('lost');const first=state.bodies[0];expect(first.creatorUserId).toBe('original-cashier');expect(first.assignedStaffId).toBe('waiter');expect(first.ownerEpoch).toMatch(/[a-f0-9-]{36}/);
 // No cached successful grant is available after restart, only encrypted state.
 await expect(refreshOfflineKotGrant('current-cashier','one')).rejects.toThrow('lost');expect(state.bodies[1].ownerEpoch).toBe(first.ownerEpoch);
 await expect(refreshOfflineKotGrant('current-cashier','two')).rejects.toThrow('lost');expect(state.bodies[2].ownerEpoch).not.toBe(first.ownerEpoch);
});
it('renderer download failure also retains the already-claimed server epoch',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{const body=JSON.parse(init.body);state.bodies.push(body);return new Response(JSON.stringify({grant:{body:{ownerEpoch:body.ownerEpoch}},verificationKey:'key',renderCache:{}}));}));state.cacheFailure=true;
 await expect(refreshOfflineKotGrant('cashier')).rejects.toThrow('asset unavailable');await expect(refreshOfflineKotGrant('cashier')).rejects.toThrow('asset unavailable');expect(state.bodies[0].ownerEpoch).toBe(state.bodies[1].ownerEpoch);expect(state.saved).toHaveLength(0);
});
it('continued order never substitutes the actor when original creator metadata is missing',async()=>{
 await expect(refreshOfflineKotGrant('current-cashier','unknown')).rejects.toThrow('CONTINUED_PRINCIPAL_REQUIRED');expect(fetch).not.toHaveBeenCalled();
});
