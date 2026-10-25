import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ db: null as any }));
vi.mock("./db", () => ({ getStore: () => state.db }));
import { reserveKotRound, beginKotDocumentAttempt, finishKotDocumentAttempt, getKotEvidence, seedKotBaseline } from "./kot-ledger";
const principal = { assignedStaffId: null, creatorUserId: "cashier", terminalId: "terminal", category: "dine_in", action: "created" as const };
const grant = { body: { revision: "rev", ownerEpoch: "epoch" }, sig: "fixture" };
const base = () => ({ tenantId: "tenant", orderId: "order", deviceId: "device", ownerEpoch: "epoch", policyGrant: grant, principal,
 items: [{ id: "burger", quantity: 1 }], buildDestinations: (items: any[], number: number) => [{ printerId: "printer", templateId: "template", scope: null, role: "primary" as const, snapshot: { schema: 1, status: number === 1 ? "new_order" : "added_items", items }, renderInput: { kotNumber: number, items }, bytesBase64: "Zm9vZA==" }] });
beforeEach(() => {
 const db = new DatabaseSync(":memory:");
 state.db = { exec: (sql: string) => db.exec(sql), prepare: (sql: string) => db.prepare(sql), close: () => db.close(), transaction: (fn: Function) => () => { db.exec("BEGIN"); try { const result = fn(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; } } };
});
afterEach(() => state.db.close());
it("reserves food once across restart and preserves a stable frozen destination", () => {
 const first = reserveKotRound(base());
 expect(first.documents).toHaveLength(1);
 expect(reserveKotRound(base())).toEqual({ documents: [], created: false });
 const next = reserveKotRound({ ...base(), items: [{ id: "burger", quantity: 3 }] });
 expect(next.documents[0].renderInput).toMatchObject({ kotNumber: 2, items: [{ id: "burger", quantity: 2 }] });
 expect(getKotEvidence("order")?.rounds.map(round => round.allocations[0].quantity)).toEqual([1, 2]);
});
it("a destination failure keeps the original food reservation", () => {
 const first = reserveKotRound(base()).documents[0];
 const attempt = beginKotDocumentAttempt(first.id)!;
 finishKotDocumentAttempt(first.id, attempt, "prewrite_failed", "connect timeout");
 expect(reserveKotRound(base()).created).toBe(false);
 expect(getKotEvidence("order")?.rounds[0].destinations[0].attempts[0]).toMatchObject({ state: "prewrite_failed" });
});
it("a crash after durable send intent never causes an ordinary retry", () => {
 const document = reserveKotRound(base()).documents[0];
 expect(beginKotDocumentAttempt(document.id)).toBeTruthy();
 expect(beginKotDocumentAttempt(document.id)).toBeNull();
 expect(getKotEvidence("order")?.rounds[0].destinations[0].attempts[0].state).toBe("uncertain");
});
it("incomplete destinations roll back numbering and allocations", () => {
 expect(() => reserveKotRound({ ...base(), buildDestinations: () => [] })).toThrow("KOT_DESTINATION_INCOMPLETE");
 expect(getKotEvidence("order")).toBeNull();
 expect(reserveKotRound(base()).documents[0].renderInput.kotNumber).toBe(1);
});
it("another device or ownership epoch cannot issue the same local order", () => {
 reserveKotRound(base());
 expect(() => reserveKotRound({ ...base(), deviceId: "second-device", items: [{ id: "burger", quantity: 3 }] })).toThrow("KOT_OWNER_CONFLICT");
});
it("continued-order signed allocations reserve old food and retain the original sequence", () => {
 seedKotBaseline({ body: { scope: "continued_order", orderId: "order", tenantId: "tenant", deviceId: "device", ownerEpoch: "epoch", baseline: { kotSequence: 7, allocations: [{ itemId: "burger", quantity: 1 }], documents: [{ id: "cloud-document", snapshot: { schema: 1 } }] } } });
 const next = reserveKotRound({ ...base(), items: [{ id: "burger", quantity: 3, fired_at: 123 }] });
 expect(next.documents[0].renderInput).toMatchObject({ kotNumber: 8, items: [{ id: "burger", quantity: 2 }] });
});
it("legacy fired markers without exact reservation evidence never become new food", () => {
 expect(() => reserveKotRound({ ...base(), items: [{ id: "burger", quantity: 3, fired_at: 123 }] })).toThrow("KOT_LEGACY_UNRESOLVED");
});
it("freezes a finalized frame across lost ACKs and blocks mutation after handoff", async () => {
 const { freezeKotSyncFrame, acceptKotSyncFrame } = await import("./kot-ledger");
 state.db.exec("CREATE TABLE orders(id TEXT PRIMARY KEY,status TEXT,synced_at INTEGER); INSERT INTO orders(id,status) VALUES ('order','completed')");
 reserveKotRound(base());
 const first = freezeKotSyncFrame("order", { offlineRef: "OFF-1", items: [{ localItemId: "burger" }] });
 const again = freezeKotSyncFrame("order", { offlineRef: "ALTERED", items: [] });
 expect(again).toEqual(first);
 expect(() => state.db.prepare("UPDATE orders SET status='pending' WHERE id='order'").run()).toThrow("KOT_SYNC_HANDOFF_READ_ONLY");
 const frame = first.kotEvidence;
 expect(acceptKotSyncFrame({ localOrderId: "order", frameId: frame.frameId, contentHash: "wrong", complete: true, imported: true })).toBe(false);
 expect(acceptKotSyncFrame({ localOrderId: "order", frameId: frame.frameId, contentHash: frame.contentHash, complete: true, imported: false })).toBe(false);
 expect(acceptKotSyncFrame({ localOrderId: "order", frameId: frame.frameId, contentHash: frame.contentHash, complete: true, imported: true })).toBe(true);
 expect(() => state.db.prepare("UPDATE orders SET status='pending' WHERE id='order'").run()).toThrow("KOT_SYNC_HANDOFF_READ_ONLY");
 expect(() => state.db.prepare("UPDATE orders SET synced_at=1 WHERE id='order'").run()).not.toThrow();
});
it("active orders retain local ownership instead of pushing a partial money snapshot", async () => {
 const { freezeKotSyncFrame } = await import("./kot-ledger");
 state.db.exec("CREATE TABLE orders(id TEXT PRIMARY KEY,status TEXT); INSERT INTO orders VALUES ('order','preparing')");
 reserveKotRound(base());
 expect(() => freezeKotSyncFrame("order", { offlineRef: "OFF-1" })).toThrow("KOT_SYNC_FINALIZATION_REQUIRED");
});

it('issued quantity reductions or removed food require explicit amendment review',()=>{
 reserveKotRound(base());
 expect(()=>reserveKotRound({...base(),items:[{id:'burger',quantity:0}]})).toThrow('KOT_AMENDMENT_REVIEW_REQUIRED');
 expect(()=>reserveKotRound({...base(),items:[]})).toThrow('KOT_AMENDMENT_REVIEW_REQUIRED');
 expect(getKotEvidence('order')?.rounds).toHaveLength(1);
});
