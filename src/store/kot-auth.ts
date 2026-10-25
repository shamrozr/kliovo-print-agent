import { getStore } from './db';
/** Current local mirror authorization; order policy still uses its original principal. */
export function assertLocalKotActor(userId: string) {
 const user=getStore().prepare('SELECT role,permissions,is_active FROM users WHERE id=?').get(userId) as {role:string;permissions:string|null;is_active:number}|undefined;
 if (!user || user.is_active !== 1) throw new Error('KOT_ACTOR_INACTIVE: sign in with an active restaurant user');
 if (['admin','owner','branch_owner'].includes(user.role)) return;
 let routes: unknown;try {routes=JSON.parse(user.permissions ?? '{}').allowedRoutes;}catch{/* Fail closed. */}
 if (!Array.isArray(routes) || !routes.some(route=>typeof route==='string' && ['/pos','/orders','/dispatch'].some(allowed=>route===allowed || route.startsWith(allowed+'/')))) throw new Error('KOT_ACTOR_FORBIDDEN: this user cannot print restaurant orders');
}
