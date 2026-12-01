import { assertLocalKotActor } from "./store/kot-auth";
import { reserveBridgeDelivery, structuredKitchenBridgeBlock } from "./cloud-delivery-guard";
import { RetryableSendError } from "./tcp-sender";
import http from "http";
import { loadConfig } from "./config";
import { deliverToPrinter } from "./deliver";
import { recordResult, getHealthSnapshot } from "./health";
import { deliveryClaimHeaders, deliveryClaimBody, clearSendAttempt, hasPrinted, markPrinted } from "./store/print-ledger";
import { renderJob, renderContextFromPrinter, type PrintJobData } from "./render";
import { logger } from "./logger";
import {
  getPairingSecret,
  setPairingSecret,
  getStatus,
  getCredentialsSyncedAt,
  getUnsynced,
  applyMirror,
  markSynced,
  setState,
  setOwnTerminalId,
} from "./store/repo";
import { handleAdmsRequest } from "./biometric/adms-receiver";
import { getQueueDepth } from "./biometric/attendance-store";
import { getLastSyncAt } from "./biometric/attendance-sync";
import { getDeviceStatuses } from "./biometric/zk-adapter";
import {
  authenticate,
  verifyToken,
  getMenu,
  getTables,
  getCombos,
  getPaymentConfig,
  listOrders,
  createOrder,
  addPayment,
  updateStatus,
  addItem,
  voidItem,
  refundPayment,
  getOrder,
} from "./store/pos-repo";
import { getAppliedOrderId, recordApplied, applyIdempotentOrderMutation } from "./store/idempotency";
import { getPrintDiagnostics } from "./store/print-repo";
import { fireOnCreate, fireOnAddItem, fireReceipt, fireReceiptOnCreate } from "./print/fire";

export const BRIDGE_PORT = 6310;

import { isLanRouteAllowed, isLoopbackAddr, isPrivateLanAddr } from "./lan-guard";

// ── Idempotency guard ────────────────────────────────────────
// A POS may re-send a job on retry (flaky network, reconnect). We dedup on
// an idempotency key so the same ticket never prints twice within the window.
const DEDUP_TTL_MS = 60_000;
const recentJobs = new Map<string, number>();

function seenRecently(key: string): boolean {
  const now = Date.now();
  for (const [k, ts] of recentJobs) {
    if (now - ts > DEDUP_TTL_MS) recentJobs.delete(k);
  }
  if (recentJobs.has(key)) return true;
  recentJobs.set(key, now);
  return false;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

export let appVersion = "1.0.0";
export function setAppVersion(v: string) { appVersion = v; }

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin":          "*",
  "Access-Control-Allow-Methods":         "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":         "Content-Type, X-Agent-Secret, X-Aster-Token",
  "Access-Control-Allow-Private-Network": "true",
};

async function ackJob(serverUrl: string, printJobId: string, agentKey: string): Promise<void> {
  try {
    await fetch(`${serverUrl}/api/print/${printJobId}`, {
      method:  "PATCH",
      // Without a Bearer token the Dine ack route falls through to session auth
      // and 401s — the server then never learns the job was printed.
      headers: {
        "Content-Type":    "application/json",
        "Authorization":   `Bearer ${agentKey}`,
        "X-Agent-Version": appVersion,
        ...deliveryClaimHeaders(),
      },
      body:    JSON.stringify({ action: "ack", ...deliveryClaimBody(printJobId) }),
      signal:  AbortSignal.timeout(8000),
    });
  } catch (e) {
    logger.warn(`[bridge] ack failed for ${printJobId}: ${(e as Error).message}`);
  }
}

export function startBridgeServer(): http.Server {
  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    const send = (status: number, body: object) => {
      res.writeHead(status, { ...CORS_HEADERS, "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    // Off-box callers are held to the branch LAN and to the POS routes, BEFORE
    // any handler runs. Refusing here rather than per-route means a route added
    // later is loopback-only until someone deliberately puts it on the list —
    // the safe direction for a process that owns the encrypted store.
    if (!isLoopbackAddr(req.socket.remoteAddress)) {
      if (!loadConfig().lanAccess) {
        send(403, { ok: false, error: "lan_access_disabled" });
        return;
      }
      if (!isPrivateLanAddr(req.socket.remoteAddress)) {
        send(403, { ok: false, error: "not_local_network" });
        return;
      }
      if (!isLanRouteAllowed(req.url)) {
        send(403, { ok: false, error: "route_not_available_over_lan" });
        return;
      }
    }

    if (req.method === "GET" && req.url === "/ping") {
      const config = loadConfig();
      send(200, {
        ok:       true,
        version:  appVersion,
        printers: config.printers.map((p) => p.printerId),
      });
      return;
    }

    // Health snapshot — lets the POS show "printed ✓ / failed ✗" and surface
    // recent activity without tailing the agent log.
    if (req.method === "GET" && req.url === "/status") {
      send(200, { ok: true, version: appVersion, credentialsSyncedAt: getCredentialsSyncedAt(), ...getHealthSnapshot() });
      return;
    }

    // Read-only routing diagnostics — printers, mirrored + local routes, stations,
    // and station coverage on recent offline items. Open in a browser on the till
    // to see exactly why KOTs route where they do. No secrets (no keys/hashes).
    if (req.method === "GET" && req.url === "/local/print-diag") {
      try {
        send(200, { ok: true, ...getPrintDiagnostics() });
      } catch (e) {
        send(200, { ok: false, error: (e as Error).message });
      }
      return;
    }

    if (req.method === "POST" && req.url === "/print") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const { printJobId, printerId, bytesBase64 } = JSON.parse(body) as {
            printJobId?: string;
            printerId:   string;
            bytesBase64: string;
          };

          const config = loadConfig();
          const pc = config.printers.find((p) => p.printerId === printerId);
          if (!pc) {
            logger.warn(`[bridge] unknown printer: ${printerId}`);
            recordResult({ printerId: printerId ?? "?", printerName: printerId ?? "?", kind: "raw", ok: false, error: `Printer ${printerId} not in config` });
            send(404, { ok: false, error: `Printer ${printerId} not in config` });
            return;
          }

          // Ledger dedup — a redelivered push (server retried before it saw our
          // ack) must not print twice. Re-ack so the server closes the job out.
          if (printJobId && hasPrinted(printJobId)) {
            logger.info(`[bridge] ledger dedup — skipped duplicate job ${printJobId}`);
            void ackJob(config.serverUrl, printJobId, pc.agentKey);
            send(200, { ok: true, deduped: true });
            return;
          }

          logger.info(`[bridge] received raw job ${printJobId ?? "?"} for ${printerId}`);
          try {
            const bytes = Buffer.from(bytesBase64, "base64");
            if (printJobId) {
              await reserveBridgeDelivery(config.serverUrl, printJobId, printerId, pc.agentKey);
            }
            try { await deliverToPrinter(pc, bytes); }
            catch (error) { if (printJobId && error instanceof RetryableSendError) clearSendAttempt(printJobId); throw error; }
            recordResult({ printerId, printerName: pc.name, kind: "raw", ok: true });
            // Record to the ledger BEFORE the ack — that ordering bounds the
            // crash window during which a redelivery could double-print.
            if (printJobId) markPrinted(printJobId, printerId, pc.agentKey);
            if (printJobId) void ackJob(config.serverUrl, printJobId, pc.agentKey);
            send(200, { ok: true });
          } catch (e) {
            recordResult({ printerId, printerName: pc.name, kind: "raw", ok: false, error: (e as Error).message });
            throw e;
          }
        } catch (e) {
          logger.error(`[bridge] print error: ${(e as Error).message}`);
          send(500, { ok: false, error: (e as Error).message });
        }
      });
      return;
    }

    // ── Offline path: render a STRUCTURED job locally, then print ──────────
    // No server round-trip needed. The POS posts a serializable PrintJobData
    // (built from its own cache); the agent renders ESC/POS here and streams
    // it to the printer. This is what keeps printing alive with no internet.
    if (req.method === "POST" && req.url === "/render-print") {
      readBody(req).then(async (raw) => {
        try {
          const { printJobId, printerId, idempotencyKey, job } = JSON.parse(raw) as {
            printJobId?:     string;
            printerId:       string;
            idempotencyKey?: string;
            job:             PrintJobData;
          };

          if (!printerId || !job || !job.kind) {
            send(400, { ok: false, error: "printerId and job{kind,input} are required" });
            return;
          }

          // Even a real cloud ID cannot authenticate arbitrary live-order bytes.
          // Cloud KOTs use queued server bytes; offline KOTs use the signed local ledger.
          const kitchenBlock = structuredKitchenBridgeBlock(job.kind);
          if (kitchenBlock) {
            send(409, { ok: false, ...kitchenBlock });
            return;
          }

          const dedupKey = idempotencyKey ?? printJobId;
          if (dedupKey && seenRecently(dedupKey)) {
            logger.info(`[bridge] dedup — skipped duplicate job ${dedupKey}`);
            send(200, { ok: true, deduped: true });
            return;
          }

          const config = loadConfig();
          const pc = config.printers.find((p) => p.printerId === printerId);
          if (!pc) {
            logger.warn(`[bridge] render-print: unknown printer ${printerId}`);
            recordResult({ printerId, printerName: printerId, kind: job.kind, ok: false, error: `Printer ${printerId} not in config` });
            send(404, { ok: false, error: `Printer ${printerId} not in config` });
            return;
          }

          // Ledger dedup — mirrors /print. The in-memory seenRecently() above
          // only guards a short window; the ledger survives restarts.
          if (printJobId && hasPrinted(printJobId)) {
            logger.info(`[bridge] ledger dedup — skipped duplicate job ${printJobId}`);
            void ackJob(config.serverUrl, printJobId, pc.agentKey);
            send(200, { ok: true, deduped: true });
            return;
          }

          logger.info(`[bridge] received ${job.kind} job ${printJobId ?? dedupKey ?? "?"} for ${printerId}`);
          try {
            // The agent's local config is the source of truth for hardware
            // dimensions AND for the printer's command language (a label
            // printer that speaks TSPL/ZPL/EPL swallows ESC/POS silently).
            const bytes = renderJob(job, renderContextFromPrinter(pc));
            if (printJobId) {
              await reserveBridgeDelivery(config.serverUrl, printJobId, printerId, pc.agentKey);
            }
            try { await deliverToPrinter(pc, bytes); }
            catch (error) { if (printJobId && error instanceof RetryableSendError) clearSendAttempt(printJobId); throw error; }
            recordResult({ printerId, printerName: pc.name, kind: job.kind, ok: true });
            // Record to the ledger BEFORE the ack — bounds the crash window
            // during which a redelivery could double-print.
            if (printJobId) markPrinted(printJobId, printerId, pc.agentKey);
            if (printJobId) void ackJob(config.serverUrl, printJobId, pc.agentKey);
            send(200, { ok: true, rendered: true });
          } catch (e) {
            recordResult({ printerId, printerName: pc.name, kind: job.kind, ok: false, error: (e as Error).message });
            throw e;
          }
        } catch (e) {
          logger.error(`[bridge] render-print error: ${(e as Error).message}`);
          send(500, { ok: false, error: (e as Error).message });
        }
      });
      return;
    }

    // ── Offline store endpoints (localhost, secret-gated) ─────────────────
    // The web mirrors warm data here and drives reconciliation. The agent NEVER
    // calls the cloud — all of this is local. A pairing secret (provisioned to
    // the web) gates writes/reads so a random page can't touch the store.
    if (req.url && req.url.startsWith("/local/")) {
      // Pairing is the bootstrap — no secret required (the web provisions one;
      // succeeds only when unpaired or re-sending the same secret).
      if (req.method === "POST" && req.url === "/local/pair") {
        readBody(req)
          .then((raw) => {
            try {
              const { secret, terminalId } = JSON.parse(raw || "{}") as {
                secret?: string;
                terminalId?: string;
              };
              const result = setPairingSecret(String(secret ?? ""));
              // The web tells this machine which mirrored `terminals` row is its
              // own identity, so offline numbering can use that terminal's unique
              // code + per-terminal counter. Persist only on a successful pair.
              if (result.paired && typeof terminalId === "string" && terminalId.trim()) {
                setOwnTerminalId(terminalId);
              }
              send(result.paired ? 200 : 409, { ok: result.paired, ...result });
            } catch (e) {
              send(500, { ok: false, error: (e as Error).message });
            }
          })
          .catch((e) => send(500, { ok: false, error: (e as Error).message }));
        return;
      }

      // ── Offline POS login (no secret — verified against mirrored users) ──
      if (req.method === "POST" && req.url === "/local/auth") {
        readBody(req)
          .then((raw) => {
            try {
              const { email, password } = JSON.parse(raw || "{}") as {
                email?: string;
                password?: string;
              };
              const authenticated = authenticate(String(email ?? ""), String(password ?? ""));
              const signedInUserId = authenticated.user?.userId;
              if (signedInUserId) void import("./kot-grant-client").then(module => module.refreshOfflineKotGrant(signedInUserId)).catch(error => logger.warn(`[kot-policy] refresh unavailable: ${(error as Error).message}`));
              send(200, authenticated);
            } catch (e) {
              send(500, { ok: false, error: (e as Error).message });
            }
          })
          .catch((e) => send(500, { ok: false, error: (e as Error).message }));
        return;
      }

      // ── Offline POS endpoints (token-gated — used by the Aster app) ──
      if (req.url.startsWith("/local/pos/") || req.url.startsWith("/local/print/")) {
        const session = verifyToken(req.headers["x-aster-token"] as string | undefined);
        if (!session) {
          send(401, { ok: false, error: "unauthorized" });
          return;
        }
        const okp = (data: object) => send(200, { ok: true, ...data });
        const failp = (e: unknown) => {
          logger.error(`[bridge] pos error: ${(e as Error).message}`);
          send(500, { ok: false, error: (e as Error).message });
        };
        try {
          if (req.method === "POST" && req.url === "/local/print/reprint") {
            readBody(req)
              .then(async (raw) => {
                try {
                  const b = JSON.parse(raw || "{}") as { orderId: string; kind: "receipt" | "kot"; stationId?: string | null };
                  const { reprintReceipt, offlineKotStatus } = await import("./print/fire");
                  if (b.kind === "kot") {
                    assertLocalKotActor(session.userId);
                    return send(409, { ok: false, code: "KOT_DOCUMENT_SELECTION_REQUIRED", error: "Open KOT status and select an original ticket for a copy or failed-ticket recovery.", status: offlineKotStatus(b.orderId), actions: ["status", "send_new", "retry_failed", "reprint_copy", "confirm_received", "reviewed_recovery", "acquire_continuation"], endpoint: "/local/print/kot" });
                  }
                  const r = await reprintReceipt(b.orderId);
                  send(r.ok ? 200 : 400, r);
                } catch (e) {
                  failp(e);
                }
              })
              .catch(failp);
            return;
          }
          if (req.method === "POST" && req.url === "/local/print/kot") {
            readBody(req).then(async raw => {
              try {
                const body = JSON.parse(raw || "{}");
                assertLocalKotActor(session.userId);
                const printing = await import("./print/fire");
                if (!["status", "send_new", "retry_failed", "reprint_copy", "confirm_received", "reviewed_recovery", "acquire_continuation"].includes(body.action)) throw new Error("Choose a valid KOT action");
                if(body.action === "acquire_continuation") {
                  if(loadConfig().pushContinuedOps!==true)throw new Error("KOT_CONTINUATION_DISABLED: continued-order synchronization is not enabled on this installed agent");
                  const grantClient=await import("./kot-grant-client");
                  await grantClient.refreshOfflineKotGrant(session.userId,String(body.orderId));
                  return okp({kotDispatch:{dispatched:false,outcome:"ownership_acquired",reason:"Exclusive offline ownership is cached for this exact cloud order. Active changes stay on this till until final handoff."},...printing.offlineKotStatus(String(body.orderId))});
                }
                if (body.action === "status") return okp(printing.offlineKotStatus(String(body.orderId)));
                if(body.action === "confirm_received") {if(body.kitchenReceivedConfirmed!==true)throw new Error("Confirm the kitchen received this exact KOT before recording receipt");return okp({operatorReceived:printing.confirmOfflineKotReceived(String(body.orderId),String(body.documentId),session.userId,String(body.reason ?? ""))});}
                const outcome = body.action === "send_new"
                  ? await printing.fireStaffKot(String(body.orderId), session.userId)
                  : await printing.repeatOfflineKot(String(body.orderId), String(body.documentId), String(body.requestKey ?? ""), session.userId, body.action === "retry_failed",body.action === "reviewed_recovery" ? body : undefined);
                return okp({ kotDispatch: outcome });
              } catch (error) { failp(error); }
            }).catch(failp);
            return;
          }
          if (req.method === "GET" && req.url === "/local/pos/menu") return okp({ menu: getMenu() });
          if (req.method === "GET" && req.url === "/local/pos/tables") return okp({ tables: getTables() });
          if (req.method === "GET" && req.url === "/local/pos/combos") return okp({ combos: getCombos() });
          if (req.method === "GET" && req.url === "/local/pos/config") return okp({ config: getPaymentConfig() });
          if (req.method === "GET" && req.url === "/local/pos/orders") return okp({ orders: listOrders() });
          if (req.method === "POST" && req.url.startsWith("/local/pos/order/")) {
            const route = req.url;
            readBody(req)
              .then(async (raw) => {
                try {
                  const b = JSON.parse(raw || "{}");
                  if (route === "/local/pos/order/create") {
                    const key = typeof b.idempotencyKey === "string" ? b.idempotencyKey : null;
                    const result = applyIdempotentOrderMutation(key, () => createOrder({ ...b, creatorUserId: session.userId }) as { id: string }, getOrder);
                    const order = result.order;
                    const kotDispatch = await fireOnCreate(order.id);
                    void fireReceiptOnCreate(order.id);
                    return okp({ order, kotDispatch, idempotent: result.idempotent });
                  }
                  if (route === "/local/pos/order/pay") {
                    const key = typeof b.idempotencyKey === "string" ? b.idempotencyKey : null;
                    if (key) {
                      const priorId = getAppliedOrderId(key);
                      if (priorId) return okp({ order: getOrder(priorId), idempotent: true });
                    }
                    const order = addPayment(b.orderId, b) as { id: string; lastPaymentId?: string };
                    if (key) recordApplied(key, order.id);
                    void fireReceipt(order.id, order.lastPaymentId ?? String(b.paymentId ?? "pay"));
                    return okp({ order });
                  }
                  if (route === "/local/pos/order/status") return okp({ order: updateStatus(b.orderId, b.status) });
                  if (route === "/local/pos/order/add-item") {
                    const existing=getOrder(b.orderId) as any;
                    if(existing?.origin === "online") {
                      if(loadConfig().pushContinuedOps!==true)throw new Error("KOT_CONTINUATION_DISABLED: this agent does not have continued-order synchronization enabled");
                      assertLocalKotActor(session.userId);
                      const printing=await import("./print/fire");printing.captureOfflineKotOwnership(String(b.orderId));
                    }
                    const key = typeof b.idempotencyKey === "string" ? b.idempotencyKey : null;
                    const result = applyIdempotentOrderMutation(key, () => addItem(b.orderId, b.item) as { id: string; addedItemId?: string }, getOrder);
                    const order = result.order;
                    const kotDispatch = await fireOnAddItem(order.id, order.addedItemId);
                    return okp({ order, kotDispatch, idempotent: result.idempotent });
                  }
                  // TODO(P1): fire void KOT
                  if (route === "/local/pos/order/void-item") return okp({ order: voidItem(b.orderId, b.itemId) });
                  if (route === "/local/pos/order/refund") {
                    const r = refundPayment(b.orderId, b.paymentId, b.reason, b.managerPin);
                    return send(r.ok ? 200 : 403, { ...r });
                  }
                  send(404, { ok: false, error: "unknown pos route" });
                } catch (e) {
                  failp(e);
                }
              })
              .catch(failp);
            return;
          }
          send(404, { ok: false, error: "unknown pos route" });
        } catch (e) {
          failp(e);
        }
        return;
      }

      let secret: string | null;
      try {
        secret = getPairingSecret();
      } catch {
        send(503, { ok: false, error: "store not ready" });
        return;
      }
      if (!secret) {
        send(409, { ok: false, error: "not_paired" });
        return;
      }
      if (req.headers["x-agent-secret"] !== secret) {
        send(401, { ok: false, error: "unauthorized" });
        return;
      }

      const fail = (e: unknown) => {
        logger.error(`[bridge] local error: ${(e as Error).message}`);
        send(500, { ok: false, error: (e as Error).message });
      };

      if (req.method === "GET" && req.url === "/local/status") {
        try {
          send(200, { ok: true, status: getStatus() });
        } catch (e) {
          fail(e);
        }
        return;
      }

      if (req.method === "GET" && req.url === "/local/unsynced") {
        try {
          send(200, { ok: true, ...getUnsynced() });
        } catch (e) {
          fail(e);
        }
        return;
      }

      if (req.method === "POST" && req.url === "/local/mirror") {
        readBody(req)
          .then((raw) => {
            try {
              const { batches, entitled } = JSON.parse(raw || "{}") as {
                batches?: { table: string; rows: Record<string, unknown>[] }[];
                entitled?: boolean;
              };
              if (typeof entitled === "boolean") setState("entitled", String(entitled));
              const upserted = applyMirror(Array.isArray(batches) ? batches : []);
              send(200, { ok: true, upserted });
            } catch (e) {
              fail(e);
            }
          })
          .catch(fail);
        return;
      }

      if (req.method === "POST" && req.url === "/local/mark-synced") {
        readBody(req)
          .then((raw) => {
            try {
              const { ids } = JSON.parse(raw || "{}") as { ids?: string[] };
              send(200, { ok: true, ...markSynced(Array.isArray(ids) ? ids : []) });
            } catch (e) {
              fail(e);
            }
          })
          .catch(fail);
        return;
      }
    }

    // ── Biometric device routes (localhost only, no auth) ────────────────
    if (req.method === "GET" && req.url === "/biometric/devices") {
      const config = loadConfig();
      send(200, { ok: true, devices: config.biometricDevices ?? [] });
      return;
    }

    if (req.method === "GET" && req.url === "/biometric/status") {
      try {
        send(200, {
          ok: true,
          queueDepth: getQueueDepth(),
          lastSync: getLastSyncAt(),
          devices: getDeviceStatuses(),
        });
      } catch (e) {
        send(500, { ok: false, error: (e as Error).message });
      }
      return;
    }

    // ── ADMS HTTP push routes (ZKTeco devices POST attendance here) ──────
    if (req.url && (req.url.startsWith("/iclock/"))) {
      handleAdmsRequest(req, res, send);
      return;
    }

    send(404, { ok: false, error: "Not found" });
  });

  // listen() reports EADDRINUSE via an async 'error' event, not a throw — without
  // this handler it becomes an uncaught exception and a fatal dialog.
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      logger.error(`[bridge] port ${BRIDGE_PORT} already in use — another agent instance is running; bridge not started`);
    } else {
      logger.error(`[bridge] server error: ${err.message}`);
    }
  });

  // Bind the LAN interface only when the branch has opted in. A bind address is
  // not a security boundary on its own — the guards above are — but keeping the
  // default at loopback means an install that never enables this is unreachable
  // from the network no matter what changes upstream.
  const lan = loadConfig().lanAccess === true;
  const host = lan ? "0.0.0.0" : "127.0.0.1";
  server.listen(BRIDGE_PORT, host, () => {
    logger.info(
      `[bridge] listening on http://${host}:${BRIDGE_PORT}` +
        (lan ? " (LAN access ON — private ranges + POS routes + session token only)" : "")
    );
  });

  return server;
}
