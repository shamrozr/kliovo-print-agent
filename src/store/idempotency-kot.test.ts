import {DatabaseSync} from 'node:sqlite';
import {beforeEach,afterEach,expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({db:null as any}));vi.mock('./db',()=>({getStore:()=>state.db}));
import {applyIdempotentOrderMutation} from './idempotency';
beforeEach(()=>{const db=new DatabaseSync(':memory:');state.db={exec:(sql:string)=>db.exec(sql),prepare:(sql:string)=>db.prepare(sql),close:()=>db.close(),transaction:(fn:Function)=>()=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}};db.exec('CREATE TABLE applied_mutations(idempotency_key TEXT PRIMARY KEY,order_id TEXT,applied_at INTEGER); CREATE TABLE food(id TEXT PRIMARY KEY)');});
afterEach(()=>state.db.close());
it('lost response reuses the committed food mutation while allowing caller to resume printing',()=>{
 const write=vi.fn(()=>{state.db.prepare('INSERT INTO food VALUES (?)').run('food');return {id:'order'};});const read=vi.fn(()=>({id:'order'}));
 expect(applyIdempotentOrderMutation('request',write,read).idempotent).toBe(false);
 expect(applyIdempotentOrderMutation('request',write,read).idempotent).toBe(true);expect(write).toHaveBeenCalledTimes(1);
});
it('receipt failure rolls back food so the same key can safely retry',()=>{
 state.db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON applied_mutations BEGIN SELECT RAISE(ABORT,'fixture'); END");
 expect(()=>applyIdempotentOrderMutation('request',()=>{state.db.prepare('INSERT INTO food VALUES (?)').run('food');return {id:'order'};},()=>null)).toThrow('fixture');
 expect(state.db.prepare('SELECT count(*) AS n FROM food').get().n).toBe(0);
});
