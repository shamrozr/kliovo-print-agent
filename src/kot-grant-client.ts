import { createHash, randomUUID } from "node:crypto";
import { loadConfig } from "./config";
import { getOwnTerminalId, getState, setState } from "./store/repo";
import { readOrderKotContext } from "./store/kot-context";
import { getStore } from "./store/db";
import { cacheKotRenderer } from "./print/shared-kot-engine";
import { getKotGrants, saveKotGrant } from "./store/kot-ledger";

export function offlineKotDeviceId(): string {
  let value = getState("kot_device_id");
  if (!value) { value = randomUUID(); setState("kot_device_id", value); }
  return value;
}
/** Refresh only while online; a missing/expired cached policy never implies permission. */
export async function refreshOfflineKotGrant(creatorUserId: string, orderId?: string): Promise<void> {
  const cfg = loadConfig(); let terminalId = getOwnTerminalId();
  if (!cfg.serverUrl || !cfg.offlineDeviceKey || !terminalId || !creatorUserId) throw new Error("Offline KOT needs a paired terminal and an authenticated cashier");
  let assignedStaffId: string | null = null;
  if(orderId){
    const order=getStore().prepare("SELECT * FROM orders WHERE id=?").get(orderId) as any;
    if(!order)throw new Error("KOT_ORDER_NOT_FOUND");
    const context=readOrderKotContext(order);creatorUserId=context.creatorUserId;assignedStaffId=context.assignedStaffId;terminalId=context.terminalId;
  }
  const deviceId=offlineKotDeviceId();
  const prior = getKotGrants().find(entry => entry.grant.body?.deviceId === deviceId && entry.grant.body?.terminalId === terminalId && entry.grant.body?.decisions?.some((row: any) => row.creatorUserId === creatorUserId && row.assignedStaffId === assignedStaffId) && (orderId ? entry.grant.body?.orderId === orderId : entry.grant.body?.scope === "born_offline_only"));
  // Persist BEFORE the request. Server ownership can commit even if its reply
  // or a subsequent renderer download is lost; the next attempt keeps fencing.
  const epochKey="kot_owner_epoch:"+createHash("sha256").update(JSON.stringify([deviceId,terminalId,creatorUserId,assignedStaffId,orderId ?? null])).digest("hex");
  const ownerEpoch=prior?.grant.body.ownerEpoch ?? getState(epochKey) ?? randomUUID();
  setState(epochKey,ownerEpoch);
  const response = await fetch(`${cfg.serverUrl}/api/offline/kot-grant`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.offlineDeviceKey}` },
    body: JSON.stringify({ deviceId, terminalId, creatorUserId, assignedStaffId, ownerEpoch, ...(orderId ? { orderId } : {}) }),
    signal: AbortSignal.timeout(10000),
  });
  const parsed = await response.json().catch(() => null) as any;
  const data = parsed?.data ?? parsed;
  if (!response.ok || !data?.grant || !data?.verificationKey) throw new Error(data?.error ?? "Signed offline Print Control is unavailable");
  if (!data.renderCache) throw new Error("Offline KOT requires the exact signed renderer cache");
  await cacheKotRenderer(data.grant, data.verificationKey, data.renderCache, cfg.serverUrl, cfg.offlineDeviceKey);
  saveKotGrant(data.grant, data.verificationKey);
  const pending=getStore().prepare("SELECT id,fields FROM orders WHERE origin='offline' AND synced_at IS NULL").all() as Array<{id:string;fields:string}>;
  const printing=await import("./print/fire");
  if(orderId)printing.captureOfflineKotOwnership(orderId);
  for(const order of pending){try{if(JSON.parse(order.fields ?? "{}").creatorUserId===creatorUserId)printing.captureOfflineKotOwnership(order.id);}catch{/* A different ownership/principal stays explicitly blocked. */}}
}

export async function refreshKnownOfflineKotGrants(): Promise<void> {
  const rows = getStore().prepare("SELECT fields FROM orders WHERE origin='offline' AND synced_at IS NULL").all() as Array<{ fields: string }>;
  const creators = new Set<string>();
  for (const row of rows) { try { const id = JSON.parse(row.fields).creatorUserId; if (typeof id === "string") creators.add(id); } catch { /* Legacy unknown principal stays blocked. */ } }
  await Promise.allSettled([...creators].map(creator => refreshOfflineKotGrant(creator)));
}
