import { acceptKotSyncFrame } from "./store/kot-ledger";
import { loadConfig } from "./config";
import { planPushSettlement } from "./cloud-push-plan";
import {
  applyMirror,
  setState,
  getOfflineOrdersForPush,
  markOrdersPushed,
  markSynced,
} from "./store/repo";
import { getContinuedKotPush, settleContinuedKotPush } from "./store/continued-repo";
import { logger } from "./logger";

const SYNC_INTERVAL_MS = 60_000;

let wasOnline = false;

// ── Sync log (ring buffer of last N results shown in the UI) ────────────────
export interface SyncLogEntry {
  ts: number;
  ok: boolean;
  message: string;
}

const MAX_LOG = 10;
const syncLog: SyncLogEntry[] = [];

function logSync(ok: boolean, message: string): void {
  syncLog.unshift({ ts: Date.now(), ok, message });
  if (syncLog.length > MAX_LOG) syncLog.length = MAX_LOG;
}

export function getSyncLog(): SyncLogEntry[] {
  return syncLog;
}

// ── Verify key (lightweight — no full snapshot) ─────────────────────────────
export async function verifyDeviceKey(key: string): Promise<{
  valid: boolean;
  entitled?: boolean;
  branchName?: string;
  branchAddress?: string;
  branchPhone?: string;
  error?: string;
}> {
  const cfg = loadConfig();
  if (!cfg.serverUrl) return { valid: false, error: "No server URL configured" };
  const trimmed = key.trim();
  if (!trimmed || !trimmed.startsWith("dok_")) return { valid: false, error: "Key must start with dok_" };

  // Try the verify endpoint first; fall back to snapshot if it isn't a usable
  // device-key API. Two cases send us to the fallback:
  //   • 404 — the endpoint doesn't exist on this deployment.
  //   • a followed redirect — on some deployments /api/offline/verify-key sits
  //     BEHIND the site's session middleware, which 307-redirects the Bearer
  //     request to /api/auth/signin. fetch follows that automatically, so the
  //     dok_ key is never evaluated and we'd otherwise misreport a valid key as
  //     "rejected". res.redirected tells us the request was bounced.
  // The snapshot endpoint authenticates with the SAME Bearer key and is the
  // real source of truth for validity, so falling back there is correct.
  try {
    const res = await fetch(`${cfg.serverUrl}/api/offline/verify-key`, {
      headers: { Authorization: `Bearer ${trimmed}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404 || res.redirected) {
      return verifyViaSnapshot(trimmed, cfg.serverUrl);
    }
    if (res.status === 401) return { valid: false, error: "Key rejected (revoked or wrong branch)" };
    if (!res.ok) return { valid: false, error: `Server error (HTTP ${res.status})` };
    const body = (await res.json().catch(() => null)) as {
      entitled?: boolean;
      branchName?: string;
      branchAddress?: string;
      branchPhone?: string;
    } | null;
    if (!body) return { valid: false, error: "Invalid server response" };
    if (body.entitled === false) return { valid: true, entitled: false, error: "Offline POS not enabled for this branch" };
    return {
      valid: true,
      entitled: true,
      branchName: body.branchName,
      branchAddress: body.branchAddress,
      branchPhone: body.branchPhone,
    };
  } catch (e) {
    return { valid: false, error: (e as Error).message };
  }
}

async function verifyViaSnapshot(key: string, serverUrl: string): Promise<{
  valid: boolean;
  entitled?: boolean;
  branchName?: string;
  branchAddress?: string;
  branchPhone?: string;
  error?: string;
}> {
  try {
    const res = await fetch(`${serverUrl}/api/offline/snapshot`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) return { valid: false, error: "Key rejected (revoked or wrong branch)" };
    if (!res.ok) return { valid: false, error: `Server error (HTTP ${res.status})` };
    const body = (await res.json().catch(() => null)) as {
      enabled?: boolean;
      batches?: { table: string; rows: Record<string, unknown>[] }[];
    } | null;
    if (!body) return { valid: false, error: "Invalid server response" };
    if (body.enabled === false) return { valid: true, entitled: false, error: "Offline POS not enabled for this branch" };
    // Extract branch info from branding batch
    let branchName: string | undefined;
    let branchAddress: string | undefined;
    let branchPhone: string | undefined;
    for (const b of body.batches ?? []) {
      if (b.table === "branding" && b.rows.length > 0) {
        branchName = b.rows[0].name as string;
        branchAddress = b.rows[0].address as string;
        branchPhone = b.rows[0].phone as string;
      }
    }
    // Since we already have the snapshot, apply it
    setState("entitled", "true");
    const upserted = applyMirror(Array.isArray(body.batches) ? body.batches : []);
    logSync(true, `Snapshot applied — ${upserted} rows`);
    wasOnline = true;
    return { valid: true, entitled: true, branchName, branchAddress, branchPhone };
  } catch (e) {
    return { valid: false, error: (e as Error).message };
  }
}

// ── Agent-pull sync ─────────────────────────────────────────────────────────
async function syncOnce(): Promise<void> {
  const cfg = loadConfig();
  const key = (cfg.offlineDeviceKey ?? "").trim();
  if (!key || !cfg.serverUrl) return;

  let res: Response;
  try {
    res = await fetch(`${cfg.serverUrl}/api/offline/snapshot`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    const msg = (e as Error).message;
    logger.warn(`[cloud-sync] snapshot fetch failed: ${msg}`);
    logSync(false, msg);
    wasOnline = false;
    return;
  }

  if (res.status === 401) {
    logger.warn("[cloud-sync] device key rejected (revoked or wrong branch)");
    setState("entitled", "false");
    logSync(false, "Key rejected (401)");
    wasOnline = false;
    return;
  }
  if (!res.ok) {
    logger.warn(`[cloud-sync] snapshot HTTP ${res.status}`);
    logSync(false, `Server error (HTTP ${res.status})`);
    wasOnline = false;
    return;
  }

  const body = (await res.json().catch(() => null)) as
    | { enabled?: boolean; batches?: { table: string; rows: Record<string, unknown>[] }[] }
    | null;
  if (!body || body.enabled === false) {
    setState("entitled", "false");
    logSync(false, "Offline POS disabled on server");
    wasOnline = false;
    return;
  }

  try {
    setState("entitled", "true");
    const upserted = applyMirror(Array.isArray(body.batches) ? body.batches : []);
    logger.info(`[cloud-sync] snapshot applied — ${upserted} rows`);
    void import("./kot-grant-client").then(module => module.refreshKnownOfflineKotGrants()).catch(error => logger.warn(`[kot-policy] refresh unavailable: ${(error as Error).message}`));
    logSync(true, `Snapshot applied — ${upserted} rows`);
    if (!wasOnline) {
      wasOnline = true;
      logger.info("[cloud-sync] internet restored — draining outbox immediately");
      void pushOnce().catch((e) => logger.warn(`[cloud-sync] instant drain failed: ${(e as Error).message}`));
    }
  } catch (e) {
    logger.error(`[cloud-sync] applyMirror failed: ${(e as Error).message}`);
    logSync(false, `Apply failed: ${(e as Error).message}`);
  }
}

async function pushOnce(): Promise<void> {
  const cfg = loadConfig();
  const key = (cfg.offlineDeviceKey ?? "").trim();
  if (!key || !cfg.serverUrl) return;

  let toPush: ReturnType<typeof getOfflineOrdersForPush>;
  try {
    toPush = getOfflineOrdersForPush();
  } catch (e) {
    logger.warn(`[cloud-sync] read offline orders failed: ${(e as Error).message}`);
    return;
  }
  if (toPush.length === 0) return;

  let res: Response;
  try {
    res = await fetch(`${cfg.serverUrl}/api/offline/orders/push`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ orders: toPush.map((t) => t.payload) }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    logger.warn(`[cloud-sync] order push failed: ${(e as Error).message}`);
    return;
  }
  if (res.status === 401) {
    logger.warn("[cloud-sync] order push: device key rejected");
    return;
  }
  if (!res.ok) {
    logger.warn(`[cloud-sync] order push HTTP ${res.status}`);
    return;
  }

  const body = (await res.json().catch(() => null)) as
    | { accepted?: number; enabled?: boolean; retry?: string[]; acceptedEvidenceFrames?: Array<{ localOrderId: string; frameId: string; contentHash: string; imported: boolean; complete: true }> }
    | null;
  if (!body || body.enabled === false) return;

  // A 200 is not "synced" — see planPushSettlement.
  const { settled, retry } = planPushSettlement(toPush, body);
  if (retry.length > 0) {
    logger.warn(`[cloud-sync] server asked to retry ${retry.length} offline orders — keeping them queued`);
  }
  if (settled.length === 0) return;
  try {
    for (const frame of body.acceptedEvidenceFrames ?? []) acceptKotSyncFrame(frame);
    const marked = markOrdersPushed(settled.map((t) => t.orderId));
    logger.info(`[cloud-sync] pushed ${toPush.length} offline orders (accepted ${body.accepted ?? 0}, retry ${retry.length}, marked ${marked.marked})`);
  } catch (e) {
    logger.warn(`[cloud-sync] markOrdersPushed failed: ${(e as Error).message}`);
  }
}

async function pushContinuedOnce(): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.pushContinuedOps) return;
  const key = (cfg.offlineDeviceKey ?? "").trim();
  if (!key || !cfg.serverUrl) return;
  let captured: ReturnType<typeof getContinuedKotPush>;
  try {
    captured = getContinuedKotPush();
  } catch (e) {
    logger.warn(`[cloud-sync] read continued ops failed: ${(e as Error).message}`);
    return;
  }
  if (captured.ops.length === 0) return;
  let res: Response;
  try {
    res = await fetch(`${cfg.serverUrl}/api/offline/orders/ops`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(captured),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    logger.warn(`[cloud-sync] continued ops push failed: ${(e as Error).message}`);
    return;
  }
  if (!res.ok) {
    logger.warn(`[cloud-sync] continued ops push HTTP ${res.status}`);
    return;
  }
  try {
    const body=await res.json() as any;
    const acceptedIds=settleContinuedKotPush(captured,body?.data ?? body);
    if(acceptedIds.length)markSynced(acceptedIds);
    logger.info(`[cloud-sync] pushed ${captured.ops.length} continued-order ops; exact accepted ${acceptedIds.length}`);
  } catch (e) {
    logger.warn(`[cloud-sync] markSynced (continued) failed: ${(e as Error).message}`);
  }
}

async function cycle(): Promise<void> {
  await syncOnce();
  await pushOnce();
  await pushContinuedOnce();
}

/** Trigger a sync cycle manually (called from the UI "Sync Now" button). */
export async function syncNow(): Promise<{ ok: boolean; message: string }> {
  try {
    await cycle();
    const last = syncLog[0];
    return last ? { ok: last.ok, message: last.message } : { ok: true, message: "Sync complete" };
  } catch (e) {
    const msg = (e as Error).message;
    logSync(false, msg);
    return { ok: false, message: msg };
  }
}

export function startCloudSync(): NodeJS.Timeout {
  setTimeout(() => void cycle(), 4_000);
  return setInterval(() => void cycle(), SYNC_INTERVAL_MS);
}
