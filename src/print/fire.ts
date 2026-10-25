/**
 * Auto-print-on-fire. Triggered implicitly by the bridge POS handlers after a
 * successful order write. Shares renderJob + the printed_jobs ledger with the
 * cloud poll path (one print path, two triggers). Never throws to the caller.
 */
import { renderJob, renderContextFromPrinter } from "../render";
import { deliverToPrinter } from "../deliver";
import { hasPrinted, markPrinted } from "../store/print-ledger";
import { recordResult, recordFallbackRoute } from "../health";
import { logger } from "../logger";
import { resolveReceiptTarget, toPrinterEntry, type ResolvedTarget } from "./router";
import { buildKotInput, buildReceiptInput, receiptJobId } from "./render-map";
import type { ItemRow as pr_ItemRow } from "./render-map";
import { loadReceiptLogo } from "./logo";
import * as pr from "../store/print-repo";
import { getKotGrants, getKotEvidence, reservedKotOrders, confirmLocalKotReceived, captureKotLocalOwner, reserveKotRound, beginKotDocumentAttempt, finishKotDocumentAttempt, readKotDocuments, seedKotBaseline, scheduleLocalKotTimer, cancelLocalKotTimer, dueLocalKotTimers, hasIssuedLocalKot, createKotRepeat, isKotHandoffReadOnly, type LocalKotDocument, type FrozenKotDestination } from "../store/kot-ledger";
import { validateKotGrant, inspectSignedKotGrant, type KotGrant, type KotPrincipal, type KotDecision } from "../store/kot-grant";
import { offlineKotDeviceId } from "../kot-grant-client";
import { loadKotRenderer, hydrateKotAssets, hydrateStoredKotRequest, freezeKotRenderRequest } from "./shared-kot-engine";
import { getOwnTerminalId } from "../store/repo";
import { readOrderKotContext } from "../store/kot-context";
import { assertLocalKotActor } from "../store/kot-auth";
import { RetryableSendError } from "../tcp-sender";
import { isKotSuppressed, stationsOnLine } from "../store/kot-plan";
import { kickFor, tenderOpensDrawer, withDrawerKick } from "./drawer";

/** Shared receipt options: mirrored designer template + locally-loaded logo. */
function receiptExtras(paperWidth: 80 | 58) {
  return { layoutConfig: pr.getPrintTemplate("receipt") ?? undefined, rasterLogo: loadReceiptLogo(paperWidth) ?? undefined };
}

function fmtTime(ms: number): { time: string; date: string } {
  const d = new Date(ms);
  return {
    time: d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
    date: d.toLocaleDateString("en-GB"),
  };
}

/** Returns true if the ticket reached paper (or was already printed), false if
 *  delivery failed. Callers use this to decide whether to mark items fired — a
 *  failed fire must stay retryable so a transiently-dead printer never silently
 *  drops a real ticket. */
async function deliverOnce(jobId: string, target: ResolvedTarget, bytes: Buffer, label: string): Promise<boolean> {
  if (hasPrinted(jobId)) {
    logger.info(`[fire] ${jobId} already printed — skipping (dedup)`);
    return true;
  }
  try {
    for (let i = 0; i < target.copies; i++) {
      await deliverToPrinter(target.printer, bytes);
    }
    markPrinted(jobId, target.printer.printerId, target.printer.agentKey);
    recordResult({
      printerId: target.printer.printerId,
      printerName: target.printer.name,
      kind: label.startsWith("KOT") ? "kot" : "receipt",
      ok: true,
    });
    if (target.fallback) {
      recordFallbackRoute({ label, printerId: target.printer.printerId });
    }
    return true;
  } catch (e) {
    logger.error(`[fire] ${label} delivery failed on ${target.printer.printerId}: ${(e as Error).message}`);
    recordResult({
      printerId: target.printer.printerId,
      printerName: target.printer.name,
      kind: label.startsWith("KOT") ? "kot" : "receipt",
      ok: false,
      error: (e as Error).message,
    });
    return false;
  }
}

function localDeliveryOutcome(orderId: string, documentIds: string[], created: boolean): OfflineKotOutcome {
 const docs = readKotDocuments(orderId).filter(doc => documentIds.includes(doc.id));
 if (docs.some(doc => doc.state === "uncertain")) return { dispatched: created, outcome: "uncertain", reason: "Delivery is uncertain. Check the kitchen before taking any recovery action; ordinary Send will not resend this food.", documentIds };
 if (docs.some(doc => doc.state === "prewrite_failed")) return { dispatched: created, outcome: "failed", reason: "Printer connection failed before sending. Select the saved failed ticket to retry; ordinary Send will not create another cooking round.", documentIds };
 return { dispatched: created, outcome: created ? "client_acknowledged" : "nothing_new", documentIds };
}

export interface OfflineKotOutcome { dispatched: boolean; outcome: string; reason?: string; documentIds?: string[] }
function categoryFor(order: pr_ItemRow | any): string {
  const source = String(order.source ?? "dine_in").toLowerCase();
  if (!["dine_in","takeaway","delivery","foodpanda","aggregator"].includes(source)) throw new Error("KOT_CATEGORY_UNSUPPORTED: this offline channel requires an exact signed category adapter");
  return source;
}
function policyForOrder(order: any, action: KotPrincipal["action"], actorId?: string) {
  let fields: Record<string, any> = {};
  try { fields = JSON.parse(order.fields ?? "{}"); } catch { /* No fabricated identity. */ }
  if (actorId) assertLocalKotActor(actorId);
  const context=readOrderKotContext(order);
  const {creatorUserId,assignedStaffId,terminalId}=context;
  const principal: KotPrincipal = { assignedStaffId, creatorUserId, terminalId, category: context.category, action };
  const existing = getKotEvidence(order.id);
  const grants = existing ? getKotGrants().filter(entry => entry.grant.body.ownerEpoch === existing.ownerEpoch) : getKotGrants();
  // A newer exact policy replaces its predecessor. Never search backward for
  // an older ON row when the newest signed policy explicitly says OFF.
  const cached = grants.find(entry => {
    const body = entry.grant.body;
    const scopeMatches = body.scope === "continued_order" ? body.orderId === order.id : order.origin === "offline";
    return scopeMatches && body.deviceId === offlineKotDeviceId() && body.terminalId === terminalId && body.decisions?.some((row: KotPrincipal) =>
      ["assignedStaffId","creatorUserId","terminalId"].every(key => row[key as keyof KotPrincipal] === principal[key as keyof KotPrincipal]));
  });
  if (!cached) throw new Error("KOT_GRANT_REQUIRED: connect to refresh signed Print Control for this cashier");
  const grant = cached.grant as KotGrant;
  const binding = { deviceId: offlineKotDeviceId(), terminalId, orderId: order.id, origin: order.origin ?? "online", principal };
  inspectSignedKotGrant(grant,cached.verificationKey,binding);
  captureKotLocalOwner(order.id,grant as unknown as Record<string,any>);
  seedKotBaseline(grant);
  const gate=(grant.body as any).confirmGate;
  const marketplace=["foodpanda","aggregator"].includes(principal.category);
  const gated=marketplace && (gate?.approvalEnabled === true || (gate?.gateChannels ?? []).includes("aggregator"));
  const approval=(grant.body as any).approval;
  if(fields.pendingApproval === true || (order.origin === "online" && (approval?.approved!==true || approval.orderId!==order.id)) || (gated && order.origin === "offline")) throw new Error("KOT_APPROVAL_REQUIRED: accept this external order online and cache its signed approval before issuing kitchen work");
  const decision = validateKotGrant(grant, cached.verificationKey, binding);
  seedKotBaseline(grant);
  return { grant, decision, principal };
}
function frozenSnapshot(items: pr_ItemRow[], status: string) {
  const parse = (value: string | null | undefined, fallback: unknown) => { try { return value ? JSON.parse(value) : fallback; } catch { return fallback; } };
  return { schema: 1, status, comboNames: {}, items: items.map(item => ({
    id: item.id, name: item.name, quantity: item.quantity, notes: item.notes,
    modifiers: parse(item.modifiers, []), stationId: item.station_id ?? null,
    stationIds: parse(item.station_ids, []), kotRouting: parse(item.kot_routing, null), brandId: item.brand_id ?? null,
    kitchenStatus: item.kitchen_status ?? "pending", sentAt: null,
  })) };
}
function buildFrozenDestinations(order: any, items: pr_ItemRow[], number: number, status: "new_order" | "added_items", grant: KotGrant, decision: KotDecision, renderer: Awaited<ReturnType<typeof loadKotRenderer>>): FrozenKotDestination[] {
  if (items.some(item => item.combo_id)) throw new Error("KOT_COMBO_MAPPING_REQUIRED: this offline combo requires reviewed item lineage");
  const printers = pr.getResolvablePrinters();
  const groups = new Map<string | null, pr_ItemRow[]>();
  const grouping = decision.grouping ?? "per_station";
  for (const item of items.filter(item => !isKotSuppressed(item))) {
    const keys = grouping === "combined" ? [null] : grouping === "per_brand" ? [item.brand_id ? `brand:${item.brand_id}` : "brand:none"] : stationsOnLine(item).length ? stationsOnLine(item) : [null];
    for (const key of keys) groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const { time, date } = fmtTime(order.created_at || Date.now());
  const output: FrozenKotDestination[] = [];
  for (const [scope, lines] of groups) {
    const route = grouping === "per_brand" ? grant.body.brandRoutes?.find(row => `brand:${row.id}` === scope) : grant.body.stationRoutes?.find(row => row.id === scope);
    const printerId = route?.defaultPrinterId ?? route?.backupPrinterId ?? decision.printerId;
    const ids = [...new Set([printerId, ...(route?.copyPrinterIds ?? (grouping === "combined" ? decision.copyPrinterIds ?? [] : []))].filter((id): id is string => !!id))];
    if (!ids.length) throw new Error("KOT_DESTINATION_MISSING");
    for (const destinationId of ids) {
      const printer = printers.find(row => row.id === destinationId && !!row.is_active);
      if (!printer || !grant.body.printerIds.includes(destinationId)) throw new Error("KOT_DESTINATION_NOT_GRANTED");
      const station = scope && !scope.startsWith("brand:") ? pr.getStation(scope) : null;
      const input = buildKotInput(order, lines, station, pr.getTableName(order.table_id ?? undefined), time, date, grouping === "combined" || grouping === "per_brand" ? undefined : scope);
      // Combined/brand selection is already frozen; renderer must not reapply
      // station-null as an unrouted-only filter.
      if (grouping !== "per_station") {
        input.items = lines.map(item => ({ name: item.name ?? "Item", quantity: Number(item.quantity), notes: item.notes ?? undefined, modifiers: JSON.parse(item.modifiers ?? "[]") }));
        input.stationName = grouping === "combined" ? "Kitchen" : scope ?? "Other";
      }
      if (!input.items.length) continue;
      input.kotNumber = number; input.kotStatus = status;
      const snapshot = frozenSnapshot(lines, status);
      const kotScope = grouping === "combined" ? null : scope ? `kitchen_ticket:${scope}` : "kitchen_ticket:none";
      const template = renderer.metadata.templates.find(row => row.id === decision.templateId);
      if (!template) throw new Error("KOT_TEMPLATE_SNAPSHOT_NOT_CACHED");
      const createdAt = new Date(order.created_at || Date.now());
      const context = renderer.engine.assemblePrintContext({ paperWidth: printer.paper_width === 58 ? 58 : 80,
        version: 1, isKitchenTicket: true, kotNumber: number, kotStatus: status, kotSnapshot: snapshot,
        kotScope: renderer.engine.kotScopeForJob(kotScope ?? "kitchen_ticket"), scopeStationFallbackName: station?.name ?? "Kitchen",
        order: { id: order.id, referenceNumber: order.reference, source: order.source, fulfillmentType: categoryFor(order),
          createdAt, fields: JSON.parse(order.fields ?? "{}"), table: { name: pr.getTableName(order.table_id ?? undefined) },
          covers: order.covers, orderItems: snapshot.items, orderPayments: [], paymentLines: [] },
        identity: renderer.metadata.identity, appUrl: "", now: createdAt });
      Object.assign(context, hydrateKotAssets(renderer.metadata, template.id, printer.paper_width === 58 ? 58 : 80));
      const request = { kind: kotScope ?? "kitchen_ticket", template, context,
        printer: { paperWidth: printer.paper_width ?? 80, printerMode: printer.printer_mode ?? "receipt" },
        scope: { kotScope, kotNumber: number }, renderedAt: createdAt, timezone: renderer.metadata.identity.timezone };
      const result = renderer.engine.renderDocument({ ...request, scriptRaster: renderer.scriptRaster });
      if (!result.supported || result.bands?.length) throw new Error(`KOT_EXACT_RENDER_REFUSED: ${result.reason ?? "native raster incomplete"}`);
      output.push({ printerId: destinationId, templateId: decision.templateId!, scope: kotScope, role: destinationId === printerId ? "primary" : "copy",
        snapshot, renderInput: { sharedRender: freezeKotRenderRequest(request) }, bytesBase64: Buffer.from(result.bytes).toString("base64") });
    }
  }
  return output;
}
async function deliverFrozenKot(document: LocalKotDocument): Promise<void> {
  const attemptId = beginKotDocumentAttempt(document.id);
  if (!attemptId) return;
  const printer = pr.getResolvablePrinters().find(row => row.id === document.printerId && !!row.is_active);
  if (!printer) { finishKotDocumentAttempt(document.id, attemptId, "prewrite_failed", "Printer is not active"); return; }
  try {
    await deliverToPrinter(toPrinterEntry(printer), Buffer.from(document.bytesBase64, "base64"));
    finishKotDocumentAttempt(document.id, attemptId, "client_acknowledged");
  } catch (error) {
    finishKotDocumentAttempt(document.id, attemptId, error instanceof RetryableSendError ? "prewrite_failed" : "uncertain", (error as Error).message);
  }
}
async function issueOfflineKot(orderId: string, action: KotPrincipal["action"], actorId?: string, timer = false): Promise<OfflineKotOutcome> {
  try {
    const order = pr.getOrderRow(orderId);
    if (!order) return { dispatched: false, outcome: "blocked", reason: "Order not found" };
    if (["served", "completed", "cancelled", "auto_cancelled"].includes(order.status ?? "")) return { dispatched: false, outcome: "blocked", reason: "Order has left the kitchen" };
    if (action === "addition" && !hasIssuedLocalKot(orderId)) return { dispatched: false, outcome: "waiting", reason: "The initial KOT waits for its configured first-send action" };
    const { grant, decision, principal } = policyForOrder(order, action, actorId);
    if (action === "addition" && decision.additionMode === "auto" && !timer) {
      scheduleLocalKotTimer(orderId, decision.settleSeconds ?? 60, decision.maxHoldSeconds ?? 300);
      return { dispatched: false, outcome: "waiting", reason: "Added food is waiting for its configured batch timer" };
    }
    if (action === "addition" && decision.additionMode === "manual") return { dispatched: false, outcome: "waiting", reason: "Added food waits for staff Send" };
    if (isKotHandoffReadOnly(orderId)) return { dispatched: false, outcome: "blocked", reason: "Order is frozen for cloud handoff; use its cloud order after synchronization" };
    if ((grant.body as any).addedScope === "full_order" && (grant.body as any).oncePerItem === false && hasIssuedLocalKot(orderId)) throw new Error("KOT_OFFLINE_FULL_ORDER_REVIEW_REQUIRED: explicit full-order presentation is not supported by this offline protocol");
    const renderer = await loadKotRenderer(grant);
    const reserved = reserveKotRound({ tenantId: grant.body.tenantId, deviceId: grant.body.deviceId, ownerEpoch: grant.body.ownerEpoch, policyGrant: grant as unknown as Record<string, any>, principal, orderId,
      items: pr.getOrderItems(orderId), buildDestinations: (items, number, status) => buildFrozenDestinations(order, items, number, status, grant, decision, renderer) });
    cancelLocalKotTimer(orderId);
    await Promise.all(reserved.documents.map(deliverFrozenKot));
    return localDeliveryOutcome(orderId, reserved.documents.map(document => document.id), reserved.created);
  } catch (error) { return { dispatched: false, outcome: "blocked", reason: (error as Error).message }; }
}
export function captureOfflineKotOwnership(orderId:string) {const order=pr.getOrderRow(orderId);if(!order)return;try{policyForOrder(order,"created");}catch(error){if(!(error as Error).message.startsWith("KOT_POLICY_OFF"))throw error;}}
export function fireOnCreate(orderId: string) { return issueOfflineKot(orderId, "created"); }
export function fireOnAddItem(orderId: string, _addedItemId?: string) { return issueOfflineKot(orderId, "addition"); }
export function fireStaffKot(orderId: string, actorId: string) {
  return issueOfflineKot(orderId, hasIssuedLocalKot(orderId) ? "manual" : "first_send", actorId);
}
let kotTimer: ReturnType<typeof setInterval> | undefined;
export function startOfflineKotTimers() {
  if (kotTimer) return;
  let running = false;
  kotTimer = setInterval(async () => {
    if (running) return; running = true;
    try { await resumeReservedOfflineKotDeliveries(); for (const orderId of dueLocalKotTimers()) {
      const outcome = await issueOfflineKot(orderId, "addition", undefined, true);
      if (outcome.outcome !== "waiting") cancelLocalKotTimer(orderId);
      if (outcome.outcome === "blocked") logger.warn(`[kot-timer] ${orderId}: ${outcome.reason}`);
    } } finally { running = false; }
  }, 1000);
}
export async function resumeReservedOfflineKotDeliveries() {
 for(const orderId of reservedKotOrders()) {
  const order=pr.getOrderRow(orderId);if(!order || ["served","completed","cancelled","auto_cancelled"].includes(order.status ?? "") || isKotHandoffReadOnly(orderId))continue;
  const evidence=getKotEvidence(orderId);if(!evidence)continue;
  for(const round of evidence.rounds) {
   if(Date.now()-Date.parse(round.createdAt)>=5*60*1000)continue;
   for(const doc of readKotDocuments(orderId).filter(doc=>doc.roundId===round.id && doc.state==="reserved")) {
     try{policyForOrder(order,doc.principal?.action ?? round.principal.action);}catch{continue;}
     await deliverFrozenKot(doc);
   }
  }
 }
}
export function offlineKotStatus(orderId: string) { return { evidence: getKotEvidence(orderId), documents: readKotDocuments(orderId).map(({ bytesBase64, ...document }) => document) }; }

/**
 * Open the drawer with nothing printed.
 *
 * Used when the cash sale produced no receipt, or when the receipt went to a
 * printer that has no drawer. Deliberately NOT routed through `deliverOnce`:
 * that consults the printed-jobs dedup ledger, and a drawer open is not a
 * ticket — a cashier may legitimately need it twice in a minute, and it has
 * no paper to duplicate.
 *
 * Opens exactly one drawer. If a branch has two tills with two drawers and
 * the receipt could not tell us which, none is opened: a drawer popping next
 * to the wrong cashier is worse than one that did not pop, and it is the kind
 * of thing nobody reports until money is missing.
 */
async function openDrawerOnly(
  printers: ReturnType<typeof pr.getResolvablePrinters>,
  orderId: string
): Promise<void> {
  const withDrawer = printers.map(toPrinterEntry).filter((p) => p.hasCashDrawer);
  if (withDrawer.length !== 1) {
    logger.warn(
      `[fire] order ${orderId}: cash sale but ${withDrawer.length} printers have a drawer — not opening`
    );
    return;
  }
  try {
    await deliverToPrinter(withDrawer[0], kickFor(withDrawer[0]));
    logger.info(`[fire] order ${orderId}: opened drawer on ${withDrawer[0].name}`);
  } catch (e) {
    logger.error(`[fire] order ${orderId}: drawer open failed: ${(e as Error).message}`);
  }
}

export async function fireReceipt(orderId: string, paymentId: string): Promise<void> {
  try {
    const order = pr.getOrderRow(orderId);
    if (!order) return;
    const printers = pr.getResolvablePrinters();
    const routes = pr.getEffectiveRoutes();
    const target = resolveReceiptTarget(printers, routes, order.source || "dine_in");
    const pay = pr.getPayment(orderId, paymentId);
    // Cash moved, so the drawer opens — offline exactly as online. The tender
    // rule is a deliberate, bounded copy of Dine's (see print/drawer.ts): the
    // agent settles payments with no server involved during an outage, so it
    // cannot ask. Keep it at "does the tender include cash" so the two cannot
    // drift.
    const opensDrawer = tenderOpensDrawer([pay?.method]);

    if (!target) {
      logger.error(`[fire] order ${orderId}: NO active printers — cannot print receipt`);
      // No receipt is not a reason to leave the drawer shut on a cash sale.
      // The drawer opening is the response to cash changing hands, not a side
      // effect of printing — the same reason the cloud falls back to a
      // drawer-only job when Print Control has the settle receipt switched off.
      if (opensDrawer) await openDrawerOnly(printers, orderId);
      return;
    }
    const items = pr.getOrderItems(orderId);
    const payments = pay ? [{ method: pay.method, amount: pay.amount, tip: pay.tip }] : [];
    const branding = pr.getBranding();
    const { time, date } = fmtTime(Date.now());
    const tableName = pr.getTableName(order.table_id ?? undefined);
    const input = buildReceiptInput(order, items, payments, branding, time, date, tableName, receiptExtras(target.printer.paperWidth));
    // Prepended, never appended — the drawer opens while the paper is still
    // feeding, and a jam halfway through has already opened it. Returns the
    // bytes untouched when this printer has no drawer configured.
    const bytes = withDrawerKick(
      renderJob({ kind: "receipt", input }, renderContextFromPrinter(target.printer)),
      opensDrawer ? target.printer : {}
    );
    await deliverOnce(receiptJobId(orderId, paymentId), target, bytes, `receipt ${orderId}`);
    // The receipt printer may not be the one with the drawer (a branch whose
    // receipts go to a second printer). Fall back rather than silently not
    // opening.
    if (opensDrawer && !target.printer.hasCashDrawer) await openDrawerOnly(printers, orderId);
  } catch (e) {
    logger.error(`[fire] fireReceipt ${orderId}: ${(e as Error).message}`);
  }
}

/** Print the customer receipt (unpaid bill) when the order is punched — the
 *  customer copy staff hand over at order time, before payment. Separate ledger
 *  id from the paid receipt so both can print. */
export async function fireReceiptOnCreate(orderId: string): Promise<void> {
  try {
    const order = pr.getOrderRow(orderId);
    if (!order) return;
    const target = resolveReceiptTarget(pr.getResolvablePrinters(), pr.getEffectiveRoutes(), order.source || "dine_in");
    if (!target) {
      logger.error(`[fire] order ${orderId}: NO active printers — cannot print order receipt`);
      return;
    }
    const items = pr.getOrderItems(orderId);
    const branding = pr.getBranding();
    const { time, date } = fmtTime(Date.now());
    const tableName = pr.getTableName(order.table_id ?? undefined);
    const input = buildReceiptInput(order, items, [], branding, time, date, tableName, receiptExtras(target.printer.paperWidth));
    const bytes = renderJob({ kind: "receipt", input }, renderContextFromPrinter(target.printer));
    await deliverOnce(`OFF:${orderId}:receipt:create`, target, bytes, `receipt ${orderId}`);
  } catch (e) {
    logger.error(`[fire] fireReceiptOnCreate ${orderId}: ${(e as Error).message}`);
  }
}

/** Explicit reprint — BYPASSES printed_jobs (for jams). Renders + delivers once. */
export async function reprintReceipt(orderId: string): Promise<{ ok: boolean; error?: string }> {
  const order = pr.getOrderRow(orderId);
  if (!order) return { ok: false, error: "order not found" };
  const target = resolveReceiptTarget(pr.getResolvablePrinters(), pr.getEffectiveRoutes(), order.source || "dine_in");
  if (!target) return { ok: false, error: "no active printer" };
  const branding = pr.getBranding();
  const { time, date } = fmtTime(Date.now());
  const input = buildReceiptInput(order, pr.getOrderItems(orderId), [], branding, time, date, pr.getTableName(order.table_id ?? undefined), receiptExtras(target.printer.paperWidth));
  const bytes = renderJob({ kind: "receipt", input }, renderContextFromPrinter(target.printer));
  try {
    await deliverToPrinter(target.printer, bytes);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Historical copies and known pre-write recovery retain original food and number. */
export async function repeatOfflineKot(orderId: string, documentId: string, requestKey: string, actorId: string, recovery = false, review?: {reason:string;kitchenConfirmedMissing?:boolean;possibleDuplicateAcknowledged?:boolean;deviceQueueStopped?:boolean}): Promise<OfflineKotOutcome> {
  try {
    const order = pr.getOrderRow(orderId); if (!order) throw new Error("Order not found");
    const source = readKotDocuments(orderId).find(document => document.id === documentId);
    if (!source) throw new Error("Select an original saved KOT destination");
    const { principal, grant } = policyForOrder(order, recovery && !review ? "recover" : "copy", actorId);
    if (!grant.body.printerIds.includes(source.printerId) || !grant.body.templateIds.includes(source.templateId)) throw new Error("Original destination is no longer authorized");
    const sourceRound = getKotEvidence(orderId)?.rounds.find(round => round.id === source.roundId);
    if (!sourceRound?.policyGrant) throw new Error("KOT_ORIGINAL_RENDERER_UNAVAILABLE");
    const renderer = await loadKotRenderer(sourceRound.policyGrant as unknown as KotGrant);
    const document = createKotRepeat(source.id, requestKey, review ? "reviewed_recovery" : recovery ? "recovery" : "reprint_copy", principal, original => {
      const shared = (original as any).sharedRender;
      if (!shared) throw new Error("KOT_EXACT_COPY_CONTEXT_UNAVAILABLE");
      const input = { ...original, sharedRender: { ...shared, context: { ...shared.context, version: 2, kotStatus: "reprint_copy" } } };
      const result = renderer.engine.renderDocument({ ...hydrateStoredKotRequest(input.sharedRender), scriptRaster: renderer.scriptRaster });
      if (!result.supported || result.bands?.length) throw new Error("KOT_EXACT_COPY_RENDER_REFUSED");
      return { input, bytesBase64: Buffer.from(result.bytes).toString("base64") };
    }, review ? {...review,actorId} : undefined,grant as unknown as Record<string,any>);
    await deliverFrozenKot(document);
    return localDeliveryOutcome(orderId, [document.id], true);
  } catch (error) { return { dispatched: false, outcome: "blocked", reason: (error as Error).message }; }
}
export async function reprintKot(_orderId: string, _stationId: string | null): Promise<{ ok: boolean; error?: string }> {
  return { ok: false, error: "Select an original saved KOT document for an explicit copy; live-order reprints are disabled." };
}

export function confirmOfflineKotReceived(orderId:string,documentId:string,actorId:string,reason:string) {
 assertLocalKotActor(actorId);const source=readKotDocuments(orderId).find(doc=>doc.id===documentId);if(!source)throw new Error("KOT_ORIGINAL_NOT_FOUND");
 return confirmLocalKotReceived(documentId,actorId,reason);
}
