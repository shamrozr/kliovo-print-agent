import { authorizeHeldDelivery } from "./held-validation";
import { beginSendAttempt, uncertainSend } from "./store/print-ledger";
/** The raw bridge cannot turn a queued/failed/uncertain cloud job into another physical send. */
export async function reserveBridgeDelivery(serverUrl: string, jobId: string, printerId: string, agentKey: string) {
  if (uncertainSend(jobId)) throw new Error("Delivery uncertain; review the original ticket instead of sending it again");
  if (!jobId.startsWith("OFF:")) await authorizeHeldDelivery(serverUrl, jobId, agentKey);
  if (!beginSendAttempt(jobId, printerId, agentKey)) throw new Error("Delivery already reserved or ledger unavailable");
}

/** Client-supplied structured kitchen food cannot bypass canonical cloud/local ledgers. */
export function structuredKitchenBridgeBlock(kind: unknown) {
  return ["kot", "master_kot", "void_kot"].includes(String(kind)) ? {
    code: "KOT_CANONICAL_DELIVERY_REQUIRED",
    error: "Kitchen tickets must use the immutable cloud queue or the signed local KOT ledger. Open KOT status to send, recover or copy a saved ticket.",
    endpoint: "/local/print/kot",
  } : null;
}
