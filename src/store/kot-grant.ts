import { createPublicKey, verify } from "node:crypto";

export interface KotPrincipal {
  assignedStaffId: string | null; creatorUserId: string | null; terminalId: string | null;
  category: string; action: "created" | "first_send" | "addition" | "manual" | "copy" | "recover";
}
export interface KotDecision extends KotPrincipal {
  allowed: boolean; reason: string; printerId: string | null; templateId: string | null;
  grouping?: "combined" | "per_station" | "per_brand"; copyPrinterIds?: string[];
  additionMode?: "manual" | "immediate" | "auto"; settleSeconds?: number; maxHoldSeconds?: number;
}
export interface KotGrant {
  body: {
    protocol: 1; tenantId: string; deviceId: string; terminalId: string; ownerEpoch: string;
    revision: string; issuedAt: string; expiresAt: string; scope: "born_offline_only" | "continued_order";
    orderId?: string; baseline?: { kotSequence: number; allocations: Array<{ itemId: string; quantity: number }>; documents: Array<{ id: string; snapshot: unknown }> }; decisions: KotDecision[]; printerIds: string[]; templateIds: string[];
    stationRoutes?: Array<{ id: string; name?: string; defaultPrinterId?: string | null; backupPrinterId?: string | null; copyPrinterIds?: string[] }>;
    brandRoutes?: Array<{ id: string; name?: string; defaultPrinterId?: string | null; backupPrinterId?: string | null; copyPrinterIds?: string[] }>;
  };
  sig: string;
}
export function canonicalKotGrant(value: unknown): string {
  const sort = (entry: any): any => Array.isArray(entry) ? entry.map(sort) : entry && typeof entry === "object"
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, sort(entry[key])])) : entry;
  return JSON.stringify(sort(value));
}
export function inspectSignedKotGrant(grant: KotGrant, verificationKey: string, binding: {
  deviceId: string; terminalId: string; orderId: string; origin: string; principal: KotPrincipal;
}, now = Date.now()): KotDecision {
  if (grant?.body?.protocol !== 1 || !grant.sig || !verificationKey) throw new Error("KOT_GRANT_REQUIRED: connect to refresh the signed Print Control policy");
  let valid = false;
  try { valid = verify(null, Buffer.from(canonicalKotGrant(grant.body)), createPublicKey(verificationKey), Buffer.from(grant.sig, "base64")); } catch { /* Fail closed. */ }
  if (!valid) throw new Error("KOT_GRANT_SIGNATURE_INVALID");
  const body = grant.body;
  if (body.deviceId !== binding.deviceId || body.terminalId !== binding.terminalId || !body.ownerEpoch || !Number.isFinite(Date.parse(body.issuedAt)) ||
      now < Date.parse(body.issuedAt) || now >= Date.parse(body.expiresAt) || !Number.isFinite(Date.parse(body.expiresAt))) throw new Error("KOT_GRANT_EXPIRED_OR_WRONG_DEVICE");
  if (body.scope === "continued_order" ? body.orderId !== binding.orderId : binding.origin !== "offline") throw new Error("KOT_OWNER_GRANT_REQUIRED: this cloud order needs an exclusive continuation grant");
  const decision = body.decisions.find(row => ["assignedStaffId", "creatorUserId", "terminalId", "category", "action"].every(key => row[key as keyof KotPrincipal] === binding.principal[key as keyof KotPrincipal]));
  if (!decision) throw new Error("KOT_POLICY_CONTEXT_MISSING: refresh this cashier or waiter policy before printing");
  return decision;
}
export function validateKotGrant(...args: Parameters<typeof inspectSignedKotGrant>): KotDecision {
 const decision = inspectSignedKotGrant(...args);
 if (!decision.allowed) throw new Error(`KOT_POLICY_OFF: ${decision.reason}`);
 if (!decision.templateId || !args[0].body.templateIds.includes(decision.templateId)) throw new Error("KOT_TEMPLATE_NOT_GRANTED");
 return decision;
}
