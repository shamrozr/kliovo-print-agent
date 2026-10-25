import { createHash, randomUUID } from "node:crypto";
import { getStore } from "./db";
import { isKotSuppressed } from "./kot-plan";
import { canonicalKotGrant, type KotPrincipal } from "./kot-grant";
import type { ItemRow } from "../print/render-map";

export type OfflineDeliveryState = "reserved" | "prewrite_failed" | "uncertain" | "client_acknowledged";
export interface ReviewedLocalKotRecoveryAudit { actorId:string;reviewedAt:string;reason:string;requestKey:string;kitchenConfirmedMissing:true;possibleDuplicateAcknowledged:true;deviceQueueStopped:true }
export interface OfflineKotAttempt { id: string; state: OfflineDeliveryState; at: string; error?: string }
export interface OfflineKotDestination {
  id: string; printerId: string; templateId: string; scope: string | null;
  role: "primary" | "copy"; intent?: "original" | "routing_copy" | "reprint_copy" | "recovery" | "reviewed_recovery"; originalDocumentId?: string; principal?: KotPrincipal; policyGrant?:Record<string,any>; operatorReceived?: {source:"staff_observation";actorId:string;confirmedAt:string;reason:string}; reviewedRecoveryAudit?: ReviewedLocalKotRecoveryAudit; supersededBy?:string; snapshot: Record<string, unknown>; attempts: OfflineKotAttempt[];
}
export interface OfflineKotRound {
  id: string; number: number; requestKey: string; createdAt: string; principal: KotPrincipal; policyGrant?: Record<string, any>;
  allocations: Array<{ localItemId: string; quantity: number; targetQuantity: number }>;
  destinations: OfflineKotDestination[];
}
export interface OfflineKotEvidence {
  protocol: 1; tenantId: string; deviceId: string; ownerEpoch: string;localOrderId?:string;
  policyGrant: Record<string, any>; policyRevision: string; rounds: OfflineKotRound[];
}
export interface FrozenKotDestination {
  printerId: string; templateId: string; scope: string | null; role: "primary" | "copy";
  snapshot: Record<string, unknown>; renderInput: Record<string, unknown>; bytesBase64: string;
}
export interface LocalKotDocument extends FrozenKotDestination { id: string; roundId: string; state: OfflineDeliveryState; intent?: OfflineKotDestination["intent"]; originalDocumentId?: string; principal?: KotPrincipal; operatorReceived?: OfflineKotDestination["operatorReceived"]; reviewedRecoveryAudit?:ReviewedLocalKotRecoveryAudit;supersededBy?:string;policyGrant?:Record<string,any> }
export const KOT_LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS kot_grants (id TEXT PRIMARY KEY, grant_json TEXT NOT NULL, verification_key TEXT NOT NULL, fetched_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kot_local_owners (order_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,device_id TEXT NOT NULL,owner_epoch TEXT NOT NULL,policy_grant TEXT NOT NULL,local_order_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kot_order_baselines (order_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, device_id TEXT NOT NULL, owner_epoch TEXT NOT NULL, number INTEGER NOT NULL, allocations TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kot_rounds (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, device_id TEXT NOT NULL, owner_epoch TEXT NOT NULL,
 order_id TEXT NOT NULL, number INTEGER NOT NULL CHECK(number > 0), request_key TEXT NOT NULL,
 created_at TEXT NOT NULL, policy_grant TEXT NOT NULL, principal TEXT NOT NULL, allocations TEXT NOT NULL,
 UNIQUE(tenant_id,order_id,number), UNIQUE(tenant_id,order_id,request_key)
);
CREATE TABLE IF NOT EXISTS kot_documents (
 id TEXT PRIMARY KEY, round_id TEXT NOT NULL REFERENCES kot_rounds(id), printer_id TEXT NOT NULL,
 template_id TEXT NOT NULL, scope TEXT, role TEXT NOT NULL, snapshot TEXT NOT NULL,
 render_input TEXT NOT NULL, bytes_base64 TEXT NOT NULL, intent TEXT NOT NULL DEFAULT 'original', original_document_id TEXT, principal TEXT, state TEXT NOT NULL DEFAULT 'reserved'
);
CREATE TABLE IF NOT EXISTS kot_attempts (
 id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES kot_documents(id), state TEXT NOT NULL,
 at TEXT NOT NULL, error TEXT
);
CREATE TABLE IF NOT EXISTS kot_settle_timers (order_id TEXT PRIMARY KEY, first_at INTEGER NOT NULL, due_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kot_document_policies(document_id TEXT PRIMARY KEY,policy_grant TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kot_operator_resolutions (document_id TEXT PRIMARY KEY,received_json TEXT,superseded_by TEXT,reviewed_recovery_json TEXT);
CREATE TABLE IF NOT EXISTS kot_document_requests (request_key TEXT PRIMARY KEY, source_id TEXT NOT NULL, intent TEXT NOT NULL, document_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_kot_round_order ON kot_rounds(order_id);
CREATE INDEX IF NOT EXISTS idx_kot_document_round ON kot_documents(round_id);
`;
export function initKotLedger() { getStore().exec(KOT_LEDGER_SQL); }
export function saveKotGrant(grant: Record<string, any>, verificationKey: string) {
  initKotLedger();
  if (!grant.body?.ownerEpoch || !grant.sig || !verificationKey) throw new Error("Offline KOT requires a signed server grant");
  const id = `${grant.body.ownerEpoch}:${grant.body.revision}`;
  getStore().prepare("INSERT OR REPLACE INTO kot_grants(id,grant_json,verification_key,fetched_at) VALUES (?,?,?,?)").run(id, JSON.stringify(grant), verificationKey, Date.now());
}
export function getKotGrants(): Array<{ grant: Record<string, any>; verificationKey: string }> {
  initKotLedger();
  return (getStore().prepare("SELECT grant_json,verification_key FROM kot_grants ORDER BY fetched_at DESC,rowid DESC").all() as any[]).map(row => ({ grant: JSON.parse(row.grant_json), verificationKey: row.verification_key }));
}
/** Attach a verified signed owner even when all issuance policy cells are OFF. */
export function captureKotLocalOwner(orderId:string, grant:Record<string,any>) {
 initKotLedger();const db=getStore();
 const existing=db.prepare("SELECT * FROM kot_local_owners WHERE order_id=?").get(orderId) as any;
 const body=grant.body;
 if(existing && (existing.tenant_id!==body.tenantId || existing.device_id!==body.deviceId || existing.owner_epoch!==body.ownerEpoch))throw new Error("KOT_OWNER_CONFLICT");
 db.prepare("INSERT OR REPLACE INTO kot_local_owners(order_id,tenant_id,device_id,owner_epoch,policy_grant,local_order_id) VALUES (?,?,?,?,?,?)").run(orderId,body.tenantId,body.deviceId,body.ownerEpoch,JSON.stringify(grant),existing?.local_order_id ?? (body.scope === "continued_order" ? randomUUID() : orderId));
}
export function seedKotBaseline(grant: Record<string, any>) {
  if (grant.body?.scope !== "continued_order") return;
  const body = grant.body, baseline = body.baseline;
  if (!body.orderId || !baseline || !Number.isSafeInteger(baseline.kotSequence) || !Array.isArray(baseline.allocations) || !Array.isArray(baseline.documents) || baseline.documents.some((document: any) => !document.snapshot)) throw new Error("KOT_BASELINE_UNRESOLVED");
  if (baseline.allocations.length && !baseline.documents.length) throw new Error("KOT_BASELINE_UNRESOLVED");
  initKotLedger();
  const existing = getStore().prepare("SELECT * FROM kot_order_baselines WHERE order_id=?").get(body.orderId) as any;
  if (existing && (existing.owner_epoch !== body.ownerEpoch || existing.allocations !== JSON.stringify(baseline.allocations))) throw new Error("KOT_BASELINE_CONFLICT");
  getStore().prepare("INSERT OR IGNORE INTO kot_order_baselines(order_id,tenant_id,device_id,owner_epoch,number,allocations) VALUES (?,?,?,?,?,?)").run(body.orderId,body.tenantId,body.deviceId,body.ownerEpoch,baseline.kotSequence,JSON.stringify(baseline.allocations));
}
function readKotResolution(documentId:string) {
 const row=getStore().prepare("SELECT * FROM kot_operator_resolutions WHERE document_id=?").get(documentId) as any;
 const policy=getStore().prepare("SELECT policy_grant FROM kot_document_policies WHERE document_id=?").get(documentId) as any;
 return {policyGrant:policy ? JSON.parse(policy.policy_grant) : undefined,operatorReceived:row?.received_json ? JSON.parse(row.received_json) : undefined,supersededBy:row?.superseded_by ?? undefined,reviewedRecoveryAudit:row?.reviewed_recovery_json ? JSON.parse(row.reviewed_recovery_json) : undefined};
}
export function confirmLocalKotReceived(sourceId:string,actorId:string,reason:string) {
 reason=reason.trim();if(!actorId || !reason || reason.length>1000)throw new Error("KOT_CONFIRM_REASON_REQUIRED");
 initHandoffLedger();const db=getStore();return db.transaction(()=>{
 const source=db.prepare("SELECT d.*,r.order_id FROM kot_documents d JOIN kot_rounds r ON r.id=d.round_id WHERE d.id=?").get(sourceId) as any;
 if(!source || isKotHandoffReadOnly(source.order_id))throw new Error("KOT_ORIGINAL_UNAVAILABLE_OR_HANDED_OFF");
 const prior=readKotResolution(sourceId);if(prior.operatorReceived)return prior.operatorReceived;
 if(source.state!=="uncertain" || prior.supersededBy)throw new Error("KOT_DELIVERY_REQUIRES_REVIEW");
 const received={source:"staff_observation" as const,actorId,confirmedAt:new Date().toISOString(),reason};
 db.prepare("INSERT INTO kot_operator_resolutions(document_id,received_json) VALUES (?,?) ON CONFLICT(document_id) DO UPDATE SET received_json=excluded.received_json").run(sourceId,JSON.stringify(received));return received;
 })();
}
export function readKotDocuments(orderId: string): LocalKotDocument[] {
  initKotLedger();
  return (getStore().prepare("SELECT d.* FROM kot_documents d JOIN kot_rounds r ON r.id=d.round_id WHERE r.order_id=? ORDER BY r.number,d.id").all(orderId) as any[]).map(row => ({
    id: row.id, roundId: row.round_id, printerId: row.printer_id, templateId: row.template_id,
    scope: row.scope, role: row.role, snapshot: JSON.parse(row.snapshot), renderInput: JSON.parse(row.render_input),
    ...readKotResolution(row.id), bytesBase64: row.bytes_base64, state: row.state, intent: row.intent, originalDocumentId: row.original_document_id ?? undefined, principal: row.principal ? JSON.parse(row.principal) : undefined,
  }));
}
/** A single local SQLite transaction commits number, food reservation and every destination. */
export function reserveKotRound(input: {
  tenantId: string; orderId: string; deviceId: string; ownerEpoch: string; policyGrant: Record<string, any>; principal: KotPrincipal;
  items: Array<ItemRow & { fired_at?: number | null; kitchen_status?: string }>;
  buildDestinations: (delta: Array<ItemRow & { quantity: number }>, number: number, status: "new_order" | "added_items") => FrozenKotDestination[];
}): { documents: LocalKotDocument[]; created: boolean } {
  initHandoffLedger(); const db = getStore();
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM kot_sync_frames WHERE order_id=?").get(input.orderId)) throw new Error("KOT_SYNC_HANDOFF_READ_ONLY");
    const previous = db.prepare("SELECT * FROM kot_rounds WHERE order_id=? ORDER BY number").all(input.orderId) as any[];
    if (previous.some(round => round.tenant_id !== input.tenantId || round.device_id !== input.deviceId || round.owner_epoch !== input.ownerEpoch)) throw new Error("KOT_OWNER_CONFLICT: review this order on its issuing device");
    const baseline = db.prepare("SELECT * FROM kot_order_baselines WHERE order_id=?").get(input.orderId) as any;
    if (baseline && (baseline.tenant_id !== input.tenantId || baseline.device_id !== input.deviceId || baseline.owner_epoch !== input.ownerEpoch)) throw new Error("KOT_OWNER_CONFLICT");
    const issued = new Map<string, number>();
    if (baseline) for (const line of JSON.parse(baseline.allocations)) issued.set(line.itemId, line.quantity);

    for (const round of previous) for (const line of JSON.parse(round.allocations)) issued.set(line.localItemId, (issued.get(line.localItemId) ?? 0) + line.quantity);
    for (const item of input.items) {
      if (!Number.isFinite(Number(item.quantity)) || Number(item.quantity) < 0) throw new Error("KOT_QUANTITY_INVALID");
      if (Number(item.quantity) < (issued.get(item.id) ?? 0)) throw new Error("KOT_AMENDMENT_REVIEW_REQUIRED: reducing already-issued food needs an explicit kitchen amendment");
    }
    for (const itemId of issued.keys()) if (!input.items.some(item => item.id === itemId)) throw new Error("KOT_AMENDMENT_REVIEW_REQUIRED: removed issued food requires kitchen review");
    const delta = input.items.filter(item => !isKotSuppressed(item) && !["done", "voided"].includes(item.kitchen_status ?? "")).flatMap(item => {
      if (!item.id) throw new Error("KOT_ITEM_ID_REQUIRED");
      if (item.fired_at && !issued.has(item.id)) throw new Error("KOT_LEGACY_UNRESOLVED: original issued quantities are unavailable");
      const quantity = Math.max(0, Number(item.quantity ?? 0) - (issued.get(item.id) ?? 0));
      return quantity ? [{ ...item, quantity }] : [];
    });
    if (!delta.length) return { documents: [], created: false };
    const requestKey = createHash("sha256").update(JSON.stringify(delta.map(item => [item.id, Number(input.items.find(row => row.id === item.id)!.quantity)]).sort())).digest("hex");
    const number = Math.max(baseline?.number ?? 0, ...previous.map(round => round.number), 0) + 1;
    const destinations = input.buildDestinations(delta, number, previous.length || baseline?.number ? "added_items" : "new_order");
    if (!destinations.length || destinations.some(destination => !destination.printerId || !destination.templateId || !destination.bytesBase64)) throw new Error("KOT_DESTINATION_INCOMPLETE");
    const id = randomUUID(), createdAt = new Date().toISOString();
    const allocations = delta.map(item => ({ localItemId: item.id, quantity: item.quantity, targetQuantity: Number(input.items.find(row => row.id === item.id)!.quantity) }));
    db.prepare("INSERT INTO kot_rounds(id,tenant_id,device_id,owner_epoch,order_id,number,request_key,created_at,policy_grant,principal,allocations) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(id,input.tenantId,input.deviceId,input.ownerEpoch,input.orderId,number,requestKey,createdAt,JSON.stringify(input.policyGrant),JSON.stringify(input.principal),JSON.stringify(allocations));
    const documents = destinations.map(destination => ({ ...destination, id: randomUUID(), roundId: id, state: "reserved" as const }));
    for (const destination of documents) db.prepare("INSERT INTO kot_documents(id,round_id,printer_id,template_id,scope,role,snapshot,render_input,bytes_base64,state,intent) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(destination.id,id,destination.printerId,destination.templateId,destination.scope,destination.role,JSON.stringify(destination.snapshot),JSON.stringify(destination.renderInput),destination.bytesBase64,"reserved",destination.role === "copy" ? "routing_copy" : "original");
    return { documents, created: true };
  })();
}
export function beginKotDocumentAttempt(documentId: string): string | null {
  initKotLedger(); const db = getStore();
  return db.transaction(() => {
    const row = db.prepare("SELECT state FROM kot_documents WHERE id=?").get(documentId) as { state: string } | undefined;
    // Once bytes may have left, ordinary Send never retries that destination.
    if (!row || row.state !== "reserved") return null;
    const id = randomUUID();
    db.prepare("INSERT INTO kot_attempts(id,document_id,state,at) VALUES (?,?,?,?)").run(id,documentId,"uncertain",new Date().toISOString());
    db.prepare("UPDATE kot_documents SET state='uncertain' WHERE id=?").run(documentId);
    return id;
  })();
}
export function finishKotDocumentAttempt(documentId: string, attemptId: string, state: Exclude<OfflineDeliveryState, "reserved">, error?: string) {
  const db = getStore(); db.transaction(() => {
    db.prepare("UPDATE kot_attempts SET state=?,error=? WHERE id=? AND document_id=?").run(state,error ?? null,attemptId,documentId);
    db.prepare("UPDATE kot_documents SET state=? WHERE id=?").run(state,documentId);
  })();
}
export function getKotEvidence(orderId: string): OfflineKotEvidence | null {
  initKotLedger(); const db = getStore();
  const rounds = db.prepare("SELECT * FROM kot_rounds WHERE order_id=? ORDER BY number").all(orderId) as any[];
  const owner = db.prepare("SELECT * FROM kot_local_owners WHERE order_id=?").get(orderId) as any;
  if (!rounds.length && !owner) return null;
  const first = rounds[0] ?? owner;
  return { protocol: 1, localOrderId:owner?.local_order_id ?? orderId, tenantId: first.tenant_id, deviceId: first.device_id, ownerEpoch: first.owner_epoch,
    policyGrant: JSON.parse(first.policy_grant), policyRevision: JSON.parse(first.policy_grant).body.revision, rounds: rounds.map(round => ({ id: round.id, number: round.number,
      requestKey: round.request_key, createdAt: round.created_at, principal: JSON.parse(round.principal), policyGrant: JSON.parse(round.policy_grant), allocations: JSON.parse(round.allocations),
      destinations: readKotDocuments(orderId).filter(document => document.roundId === round.id).map(document => ({
        id: document.id, printerId: document.printerId, templateId: document.templateId, scope: document.scope,
        role: document.role, intent: document.intent ?? (document.role === "copy" ? "routing_copy" : "original"), originalDocumentId: document.originalDocumentId, principal: document.principal,policyGrant:document.policyGrant, operatorReceived:document.operatorReceived,reviewedRecoveryAudit:document.reviewedRecoveryAudit,snapshot: document.snapshot,
        attempts: (db.prepare("SELECT id,state,at,error FROM kot_attempts WHERE document_id=? ORDER BY at").all(document.id) as any[]).map(attempt => ({ id: attempt.id, state: attempt.state, at: attempt.at, ...(attempt.error ? { error: attempt.error } : {}) })),
      })),
    })) };
}

export function createKotRepeat(sourceId: string, requestKey: string, intent: "reprint_copy" | "recovery" | "reviewed_recovery", principal: KotPrincipal,
  makeCopy: (input: Record<string, unknown>) => { input: Record<string, unknown>; bytesBase64: string }, reviewed?: { actorId:string;reason:string;kitchenConfirmedMissing?:boolean;possibleDuplicateAcknowledged?:boolean;deviceQueueStopped?:boolean }, authorizationGrant?:Record<string,any>): LocalKotDocument {
  if (!requestKey || requestKey.length < 8) throw new Error("KOT_REQUEST_KEY_REQUIRED");
  initKotLedger(); const db = getStore();
  return db.transaction(() => {
    const source = db.prepare("SELECT d.*,r.order_id,r.created_at FROM kot_documents d JOIN kot_rounds r ON r.id=d.round_id WHERE d.id=?").get(sourceId) as any;
    if (!source || isKotHandoffReadOnly(source.order_id)) throw new Error("KOT_ORIGINAL_UNAVAILABLE_OR_HANDED_OFF");
    const previous = db.prepare("SELECT * FROM kot_document_requests WHERE request_key=?").get(requestKey) as any;
    if (previous) {
      if (previous.source_id !== sourceId || previous.intent !== intent) throw new Error("KOT_REQUEST_KEY_REUSED");
      return readKotDocuments(source.order_id).find(document => document.id === previous.document_id)!;
    }
    const resolution=readKotResolution(sourceId);
    let audit:ReviewedLocalKotRecoveryAudit|undefined;
    if(intent==="reviewed_recovery") {
      const reason=reviewed?.reason?.trim();
      if(!reviewed?.actorId || !reason || reason.length>1000 || reviewed.kitchenConfirmedMissing!==true || reviewed.possibleDuplicateAcknowledged!==true || reviewed.deviceQueueStopped!==true)throw new Error("KOT_REVIEW_CONFIRMATIONS_REQUIRED");
      const order=db.prepare("SELECT status FROM orders WHERE id=?").get(source.order_id) as any;
      if(source.state!=="uncertain" || resolution.operatorReceived || resolution.supersededBy || !order || ["served","completed","cancelled","auto_cancelled"].includes(order.status) || Date.now()-Date.parse(source.created_at)>=5*60*1000)throw new Error("KOT_REVIEW_NOT_ELIGIBLE: only a fresh active unresolved ticket can be deliberately resent");
      audit={actorId:reviewed.actorId,reviewedAt:new Date().toISOString(),reason,requestKey,kitchenConfirmedMissing:true,possibleDuplicateAcknowledged:true,deviceQueueStopped:true};
    } else if(resolution.supersededBy || (intent === "recovery" ? source.state !== "prewrite_failed" : source.state !== "client_acknowledged" && !resolution.operatorReceived)) throw new Error("KOT_DELIVERY_REQUIRES_REVIEW");
    if(intent === "recovery") {const order=db.prepare("SELECT status FROM orders WHERE id=?").get(source.order_id) as any;
      if(!order || ["served","completed","cancelled","auto_cancelled"].includes(order.status) || Date.now()-Date.parse(source.created_at)>=5*60*1000)throw new Error("KOT_RECOVERY_NOT_ELIGIBLE: only a fresh active saved ticket can recover");}

    const id = randomUUID(); const rendered = intent !== "recovery" ? makeCopy(JSON.parse(source.render_input)) : { input: JSON.parse(source.render_input), bytesBase64: source.bytes_base64 };
    db.prepare("INSERT INTO kot_documents(id,round_id,printer_id,template_id,scope,role,snapshot,render_input,bytes_base64,state,intent,original_document_id,principal) VALUES (?,?,?,?,?,?,?,?,?,'reserved',?,?,?)").run(id,source.round_id,source.printer_id,source.template_id,source.scope,"copy",source.snapshot,JSON.stringify(rendered.input),rendered.bytesBase64,intent,sourceId,JSON.stringify(principal));
    db.prepare("INSERT INTO kot_document_requests(request_key,source_id,intent,document_id) VALUES (?,?,?,?)").run(requestKey,sourceId,intent,id);
    if(authorizationGrant)db.prepare("INSERT INTO kot_document_policies(document_id,policy_grant) VALUES (?,?)").run(id,JSON.stringify(authorizationGrant));
    if(audit)db.prepare("INSERT INTO kot_operator_resolutions(document_id,reviewed_recovery_json) VALUES (?,?)").run(id,JSON.stringify(audit));
    if(intent === "recovery" || intent === "reviewed_recovery")db.prepare("INSERT INTO kot_operator_resolutions(document_id,superseded_by) VALUES (?,?) ON CONFLICT(document_id) DO UPDATE SET superseded_by=excluded.superseded_by").run(sourceId,id);
    return readKotDocuments(source.order_id).find(document => document.id === id)!;
  })();
}

export interface KotSyncFrame { localOrderId: string; frameId: string; contentHash: string; complete: true; imported?: boolean; needsReview?:boolean }
function initHandoffLedger() {
  initKotLedger(); const db = getStore();
  db.exec(`CREATE TABLE IF NOT EXISTS kot_sync_frames (order_id TEXT PRIMARY KEY, frame_id TEXT NOT NULL UNIQUE, content_hash TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'frozen');`);
  // Native order writers share SQLite, so even a second local screen cannot
  // edit a quiesced frame or resume ownership after a lost/imported ACK.
  for (const table of ["orders", "order_items", "order_payments"]) {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    const parent = table === "orders";
    const oldOrder = parent ? "OLD.id" : "OLD.order_id", newOrder = parent ? "NEW.id" : "NEW.order_id";
    const updateColumns = parent ? " OF status,source,table_id,guest_name,guest_phone,covers,subtotal,tax_amount,service_charge_amount,discount_amount,total_amount,paid_amount,balance_due,payment_status,kitchen_status,fields,origin" : "";
    db.exec(`CREATE TRIGGER IF NOT EXISTS kot_handoff_${table}_update BEFORE UPDATE${updateColumns} ON ${table} WHEN EXISTS(SELECT 1 FROM kot_sync_frames WHERE order_id=${oldOrder}) BEGIN SELECT RAISE(ABORT,'KOT_SYNC_HANDOFF_READ_ONLY: order belongs to its frozen cloud handoff'); END;`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS kot_handoff_${table}_delete BEFORE DELETE ON ${table} WHEN EXISTS(SELECT 1 FROM kot_sync_frames WHERE order_id=${oldOrder}) BEGIN SELECT RAISE(ABORT,'KOT_SYNC_HANDOFF_READ_ONLY'); END;`);
    if (!parent) db.exec(`CREATE TRIGGER IF NOT EXISTS kot_handoff_${table}_insert BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM kot_sync_frames WHERE order_id=${newOrder}) BEGIN SELECT RAISE(ABORT,'KOT_SYNC_HANDOFF_READ_ONLY'); END;`);
  }
}
export function freezeKotSyncFrame(orderId: string, payload: Record<string, any>, options?:{businessOpsHash?:string}): Record<string, any> {
  initHandoffLedger(); const db = getStore();
  return db.transaction(() => {
    const prior = db.prepare("SELECT payload FROM kot_sync_frames WHERE order_id=?").get(orderId) as any;
    if (prior) return JSON.parse(prior.payload);
    const order = db.prepare("SELECT status FROM orders WHERE id=?").get(orderId) as any;
    if (!order || !["completed", "cancelled"].includes(order.status)) throw new Error("KOT_SYNC_FINALIZATION_REQUIRED");
    const evidence = getKotEvidence(orderId);
    if (!evidence) throw new Error("KOT_SYNC_EVIDENCE_REQUIRED");
    const frameId = randomUUID();
    const frame = { ...evidence, localOrderId: evidence.localOrderId ?? orderId, frameId, complete: true,...(options?.businessOpsHash ? {businessOpsHash:options.businessOpsHash} : {}) };
    const contentHash = createHash("sha256").update(canonicalKotGrant(frame)).digest("hex");
    const result = { ...payload, localOrderId: frame.localOrderId, kotEvidence: { ...frame, contentHash } };
    db.prepare("INSERT INTO kot_sync_frames(order_id,frame_id,content_hash,payload,state) VALUES (?,?,?,?,'frozen')").run(orderId,frameId,contentHash,JSON.stringify(result));
    return result;
  })();
}
export function acceptKotSyncFrame(ack: KotSyncFrame): boolean {
  initHandoffLedger();
  if (ack.imported !== true || ack.complete !== true) return false;
  const row=getStore().prepare("SELECT order_id,payload FROM kot_sync_frames WHERE frame_id=? AND content_hash=?").get(ack.frameId,ack.contentHash) as any;
  if(!row || JSON.parse(row.payload).kotEvidence.localOrderId !== ack.localOrderId)return false;
  const result=getStore().prepare("UPDATE kot_sync_frames SET state=? WHERE order_id=? AND frame_id=? AND content_hash=?").run(ack.needsReview ? "review" : "handed_off",row.order_id,ack.frameId,ack.contentHash);
  return result.changes===1;
}
export function isKotHandoffReadOnly(orderId: string): boolean {
  initHandoffLedger();
  return !!getStore().prepare("SELECT 1 FROM kot_sync_frames WHERE order_id=?").get(orderId);
}

export function scheduleLocalKotTimer(orderId: string, settleSeconds: number, maxHoldSeconds: number) {
  initKotLedger(); const db = getStore(), now = Date.now();
  const previous = db.prepare("SELECT first_at FROM kot_settle_timers WHERE order_id=?").get(orderId) as any;
  const first = previous?.first_at ?? now;
  const due = Math.min(now + Math.max(1, settleSeconds) * 1000, first + Math.max(1, maxHoldSeconds) * 1000);
  db.prepare("INSERT OR REPLACE INTO kot_settle_timers(order_id,first_at,due_at) VALUES (?,?,?)").run(orderId,first,due);
}
export function cancelLocalKotTimer(orderId: string) { initKotLedger(); getStore().prepare("DELETE FROM kot_settle_timers WHERE order_id=?").run(orderId); }
export function dueLocalKotTimers(): string[] { initKotLedger(); return (getStore().prepare("SELECT order_id FROM kot_settle_timers WHERE due_at<=?").all(Date.now()) as any[]).map(row => row.order_id); }
export function hasIssuedLocalKot(orderId: string): boolean {
  initKotLedger(); const db = getStore();
  return !!db.prepare("SELECT 1 FROM kot_rounds WHERE order_id=? UNION ALL SELECT 1 FROM kot_order_baselines WHERE order_id=? AND (number>0 OR allocations!='[]') LIMIT 1").get(orderId,orderId);
}

/** Only unsent durable outbox rows may resume automatically after a process crash. */
export function reservedKotOrders():string[] {initKotLedger();return (getStore().prepare("SELECT DISTINCT r.order_id FROM kot_documents d JOIN kot_rounds r ON r.id=d.round_id WHERE d.state='reserved'").all() as Array<{order_id:string}>).map(row=>row.order_id);}
