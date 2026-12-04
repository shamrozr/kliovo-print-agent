import { app, BrowserWindow, ipcMain, dialog } from "electron";
import path from "path";
import fs from "fs";
import { receiptLogoPath, loadReceiptLogo } from "./print/logo";
import { createTray, setTrayStatus } from "./tray";
import { startBridgeServer, setAppVersion } from "./bridge-server";
import { startPolling } from "./polling";
import { loadConfig, saveConfig } from "./config";
import { deliverToPrinter } from "./deliver";
import { buildDrawerKick } from "./print/drawer";
import { recordResult, getHealthSnapshot } from "./health";
import { listSystemPrinters } from "./system-printer";
import { buildLabelTest } from "./render/label-test";
import { buildWidthTestPage } from "./print/width-test";
import { setupAutoUpdater } from "./updater";
import { initStore, prune } from "./store/db";
import { getRoutingSnapshot, setLocalRoute, clearLocalRoute } from "./store/print-repo";
import { initPrintLedger, prunePrintLedger } from "./store/print-ledger";
import { getOfflineOverview } from "./store/repo";
import { startCloudSync, verifyDeviceKey, syncNow, getSyncLog } from "./cloud-sync";
import { initAttendanceStore, pruneOldPunches } from "./biometric/attendance-store";
import { startAttendanceSync, flushNow } from "./biometric/attendance-sync";
import { startAllBiometricDevices, stopAllBiometricDevices, getDeviceStatuses, pollDeviceOnce, getLastScanAt } from "./biometric/zk-adapter";
import { getQueueDepth } from "./biometric/attendance-store";
import { getLastSyncAt } from "./biometric/attendance-sync";
import { connectZk, zkErrorMessage, resolveDeviceId, sanitizeSerial } from "./biometric/zk-connect";
import { logger } from "./logger";

let settingsWin: BrowserWindow | null = null;

// Only one instance allowed. A SECOND launch (e.g. autostart + manual open, or a
// lingering instance) must surface the running one — never fall through to bind
// the bridge port again, which crashed with "EADDRINUSE 127.0.0.1:6310".
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0); // hard stop so this duplicate never reaches whenReady/listen
}

app.on("second-instance", () => {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.show();
    settingsWin.focus();
  } else {
    openSettings();
  }
});

// A stray async error must never kill a tray printing agent with a fatal dialog.
// Log it and keep printing.
process.on("uncaughtException", (err) => {
  logger.error("[main] uncaughtException:", err);
});
process.on("unhandledRejection", (reason) => {
  logger.error("[main] unhandledRejection:", reason);
});

// Keep process alive when all windows close (tray app)
app.on("window-all-closed", () => { /* intentional no-op — tray app stays alive */ });

// Quit: abort the held tax-relay poll so the server sees it abandoned.
app.on("before-quit", () => {
  import("./tax-relay")
    .then(({ stopTaxRelay }) => stopTaxRelay())
    .catch(() => {});
});

function openSettings(): void {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.focus();
    return;
  }

  settingsWin = new BrowserWindow({
    width:     540,
    height:    640,
    resizable: false,
    title:     "Kliovo Print Agent — Settings",
    webPreferences: {
      preload:          path.join(__dirname, "windows", "settings", "preload.js"),
      contextIsolation: true,
      nodeIntegration:  false,
    },
  });

  const htmlPath = path.join(app.getAppPath(), "src", "windows", "settings", "index.html");
  settingsWin.loadFile(htmlPath);
  settingsWin.on("closed", () => { settingsWin = null; });
}

// IPC handlers
ipcMain.handle("config:load",  ()        => loadConfig());
ipcMain.handle("config:save",  (_, cfg)  => {
  saveConfig(cfg);
  setTrayStatus("green", openSettings);
  // Re-arm biometric polling so a device added/enabled/removed in Settings
  // starts (or stops) being polled immediately, without an agent restart.
  // Without this, a terminal added mid-session has NO poller — its punches
  // pile up on the device and never reach Dine until the next relaunch.
  try {
    stopAllBiometricDevices();
    startAllBiometricDevices();
  } catch (e) {
    logger.error("[biometric] failed to re-arm polling after config save:", e);
  }
  // A changed relay key (or server address) aborts the held relay poll and
  // starts a fresh one with the new key. Any other save leaves it alone.
  import("./tax-relay")
    .then(({ taxRelayConfigSaved }) => taxRelayConfigSaved())
    .catch((e) => logger.error("[tax-relay] config change failed:", e));
});
ipcMain.handle("app:version",  ()        => app.getVersion());
ipcMain.handle("printers:list", ()        => listSystemPrinters());
ipcMain.handle("health:snapshot", ()      => getHealthSnapshot());
ipcMain.handle("offline:overview", () => {
  // Store may be uninitialised (init failed) — never throw into the UI.
  try {
    return { ok: true, data: getOfflineOverview() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle("offline:verify-key", async (_, key: string) => {
  try {
    return await verifyDeviceKey(key);
  } catch (e) {
    return { valid: false, error: (e as Error).message };
  }
});

ipcMain.handle("offline:sync-now", async () => {
  try {
    return await syncNow();
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
});

ipcMain.handle("offline:sync-log", () => {
  return getSyncLog();
});

// ── Receipt logo (managed from the UI, no file-pasting) ──────────────────────
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function logoInfo(): { hasLogo: boolean; path: string; dataUrl?: string; widthDots?: number; heightDots?: number; valid?: boolean } {
  const p = receiptLogoPath();
  try {
    const buf = fs.readFileSync(p);
    const raster = loadReceiptLogo(80); // validates + gives print dimensions
    return {
      hasLogo: true,
      path: p,
      dataUrl: `data:image/png;base64,${buf.toString("base64")}`,
      widthDots: raster ? raster.widthBytes * 8 : undefined,
      heightDots: raster?.heightDots,
      valid: !!raster,
    };
  } catch {
    return { hasLogo: false, path: p };
  }
}

ipcMain.handle("logo:get", () => logoInfo());

ipcMain.handle("logo:pick", async () => {
  const r = await dialog.showOpenDialog({
    title: "Choose receipt logo",
    filters: [{ name: "PNG image", extensions: ["png"] }],
    properties: ["openFile"],
  });
  if (r.canceled || !r.filePaths[0]) return { canceled: true };
  try {
    const buf = fs.readFileSync(r.filePaths[0]);
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
      return { error: "That file isn't a PNG image. Please choose a .png logo." };
    }
    const dest = receiptLogoPath();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    const info = logoInfo();
    if (!info.valid) return { error: "Couldn't read that PNG. Try a standard black-and-white PNG." };
    return { ok: true, info };
  } catch (e) {
    return { error: (e as Error).message };
  }
});

ipcMain.handle("logo:clear", () => {
  try {
    fs.unlinkSync(receiptLogoPath());
  } catch {
    /* already gone */
  }
  return { ok: true, info: logoInfo() };
});

// ── Printer routing (Settings → Printer Routing modal) ───────────────────────
// Full offline control: view the mirrored (web-derived) routes and override any
// per station, plus set a KOT fallback printer so nothing lands on the cashier.
ipcMain.handle("routing:get", () => {
  try {
    return { ok: true, ...getRoutingSnapshot() };
  } catch (e) {
    // Store not warmed yet (unpaired / not offline-entitled) — surface it so the
    // modal shows a clear "sync from the web first" state instead of crashing.
    return { ok: false, error: (e as Error).message, printers: [], stations: [], mirroredRoutes: [], localRoutes: [] };
  }
});

ipcMain.handle("routing:set", (_, input: { stationId: string | null; printerId: string; role?: string; copies?: number }) => {
  try {
    setLocalRoute(input);
    return { ok: true, ...getRoutingSnapshot() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle("routing:clear", (_, input: { stationId: string | null; role?: string }) => {
  try {
    clearLocalRoute(input.stationId, input.role);
    return { ok: true, ...getRoutingSnapshot() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle("biometric:status", () => {
  try {
    return {
      ok: true,
      queueDepth: getQueueDepth(),
      lastSync: getLastSyncAt(),
      lastScan: getLastScanAt(),
      devices: getDeviceStatuses(),
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle("biometric:test-device", async (_, entry: { id: string; host: string; port: number; label?: string }) => {
  let zk: Awaited<ReturnType<typeof connectZk>> | undefined;
  try {
    zk = await connectZk(entry.host, entry.port);
    const [info, name] = await Promise.all([
      zk.getInfo(),
      zk.getDeviceName().catch(() => "K70"),
    ]);
    // Clean, stable device identity: real serial when parseable, else this
    // device's own config id (never host-derived — see resolveDeviceId).
    const serial = await resolveDeviceId(zk, entry.id);
    await zk.disconnect().catch(() => {});

    // Register/refresh this device in Dine so it shows up under Settings →
    // HR → Attendance, and so device-staff/device-ingest can scope PINs to
    // exactly this physical machine. Registration failure (e.g. no key saved
    // yet) never fails the connection test itself.
    let registered = false;
    let registerError: string | undefined;
    if (serial) {
      const config = loadConfig();
      if (config.attendanceDeviceKey) {
        try {
          const resp = await fetch(`${config.serverUrl}/api/attendance/devices/register`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${config.attendanceDeviceKey}`,
            },
            body: JSON.stringify({ serialNumber: serial, label: entry.label || name, deviceType: "zkteco_k70" }),
            signal: AbortSignal.timeout(10_000),
          });
          registered = resp.ok;
          if (!resp.ok) registerError = `Server returned ${resp.status}`;
        } catch (e) {
          registerError = (e as Error).message;
        }
      } else {
        registerError = "No attendance device key saved yet — save one in Settings first, then test again.";
      }
    }

    return {
      ok: true,
      serial,
      name,
      userCounts: info.userCounts,
      logCounts: info.logCounts,
      registered,
      registerError,
    };
  } catch (e) {
    await zk?.disconnect().catch(() => {});
    const msg = zkErrorMessage(e);
    logger.warn(`[biometric] test-device ${entry.host}:${entry.port} failed:`, msg);
    return { ok: false, error: msg };
  }
});

ipcMain.handle("biometric:poll-now", async (_, entry: { id: string; name?: string; host: string; port: number; serial?: string }) => {
  // On-demand pull: read the device's punch log right now, queue anything new,
  // then push to Dine immediately — so the operator gets an instant answer
  // instead of waiting on the 15s background loop. Surfaces the exact error if
  // the device is unreachable.
  try {
    const device = {
      id: entry.id,
      name: entry.name || entry.host,
      type: "zk-tcp" as const,
      host: entry.host,
      port: entry.port,
      enabled: true,
      serial: entry.serial,
    };
    const pull = await pollDeviceOnce(device);
    if (!pull.ok) return { ok: false, error: pull.error };

    const key = loadConfig().attendanceDeviceKey;
    let pushed = false;
    let pushError: string | undefined;
    if (!key) {
      pushError = "No attendance device key saved — pull worked, but punches can't reach Dine until a key is saved.";
    } else {
      try {
        await flushNow();
        pushed = true;
      } catch (e) {
        pushError = zkErrorMessage(e);
      }
    }
    return {
      ok: true,
      deviceSerial: pull.deviceSerial,
      totalLogs: pull.totalLogs,
      newPunches: pull.newPunches,
      queueDepth: getQueueDepth(),
      pushed,
      pushError,
      lastSync: getLastSyncAt(),
    };
  } catch (e) {
    return { ok: false, error: zkErrorMessage(e) };
  }
});

ipcMain.handle("biometric:device-users", async (_, entry: { host: string; port: number }) => {
  let zk: Awaited<ReturnType<typeof connectZk>> | undefined;
  try {
    zk = await connectZk(entry.host, entry.port);
    const users = await zk.getUsers();
    await zk.disconnect().catch(() => {});
    return { ok: true, users: users.data ?? [] };
  } catch (e) {
    await zk?.disconnect().catch(() => {});
    const msg = zkErrorMessage(e);
    logger.warn(`[biometric] device-users ${entry.host}:${entry.port} failed:`, msg);
    return { ok: false, error: msg };
  }
});

ipcMain.handle("biometric:sync-staff", async (_, entry: { id: string; host: string; port: number; serial?: string }) => {
  const config = loadConfig();
  const { serverUrl, attendanceDeviceKey } = config;
  if (!attendanceDeviceKey) {
    return { ok: false, error: "Save the attendance device key first (Dine → Settings → HR → Attendance)." };
  }

  // A device must be registered (serial known) before we can scope its PIN
  // list — that happens automatically the first time "Test Connection"
  // succeeds. Sanitize any cached value first: an agent configured before the
  // serial-sanitizing fix may hold a garbage serial, which would never match
  // the freshly-registered clean id — force a re-resolve in that case.
  let serial = sanitizeSerial(entry.serial);

  if (serial.length < 4) {
    let probe: Awaited<ReturnType<typeof connectZk>> | undefined;
    try {
      probe = await connectZk(entry.host, entry.port);
      serial = await resolveDeviceId(probe, entry.id);
    } catch (e) {
      return { ok: false, error: `Couldn't read the device's serial number: ${zkErrorMessage(e)}` };
    } finally {
      await probe?.disconnect().catch(() => {});
    }
  }
  if (!serial) {
    return { ok: false, error: "Device serial number unavailable — test the connection first." };
  }

  // 1. Fetch the staff+PIN list scoped to THIS device (auto-assigns fresh
  //    PINs server-side for anyone who doesn't have one on this device yet).
  let staff: Array<{ staffId: string; name: string; pin: string; uid: number }> = [];
  try {
    const resp = await fetch(
      `${serverUrl}/api/attendance/device-staff?deviceSerial=${encodeURIComponent(serial)}`,
      { headers: { Authorization: `Bearer ${attendanceDeviceKey}` }, signal: AbortSignal.timeout(10_000) }
    );
    if (!resp.ok) return { ok: false, error: `Server returned ${resp.status}: ${await resp.text().catch(() => "")}` };
    // The server wraps payloads as { success, data: {...} }; tolerate both the
    // top-level and enveloped shapes so a future envelope-only response still works.
    const json = (await resp.json()) as { staff?: typeof staff; data?: { staff?: typeof staff } };
    staff = json.staff ?? json.data?.staff ?? [];
  } catch (e) {
    return { ok: false, error: `Dine fetch failed: ${(e as Error).message}` };
  }
  if (staff.length === 0) {
    return { ok: false, error: "No active staff found for this branch." };
  }

  // 2. Push each staff member to the ZK device, then reconcile: remove any
  //    device-enrolled PIN that's no longer an active staff member (e.g. an
  //    ex-employee) so their fingerprint can never punch again and a future
  //    hire can never inherit their still-enrolled template.
  let zk: Awaited<ReturnType<typeof connectZk>> | undefined;
  const results: Array<{ name: string; pin: string; ok: boolean; error?: string }> = [];
  const removed: Array<{ pin: string; ok: boolean; error?: string }> = [];
  try {
    zk = await connectZk(entry.host, entry.port);

    const expectedUids = new Set(staff.map((s) => s.uid));
    for (const s of staff) {
      try {
        await zk.setUser(s.uid, s.pin, s.name, "", 0, 0);
        results.push({ name: s.name, pin: s.pin, ok: true });
      } catch (e) {
        results.push({ name: s.name, pin: s.pin, ok: false, error: zkErrorMessage(e) });
      }
    }

    try {
      const enrolled = await zk.getUsers();
      for (const u of enrolled.data ?? []) {
        if (!expectedUids.has(u.uid)) {
          try {
            await zk.deleteUser(u.uid);
            removed.push({ pin: String(u.uid), ok: true });
          } catch (e) {
            removed.push({ pin: String(u.uid), ok: false, error: zkErrorMessage(e) });
          }
        }
      }
    } catch (e) {
      logger.warn("[biometric] reconciliation read-back failed:", zkErrorMessage(e));
    }

    await zk.disconnect().catch(() => {});
  } catch (e) {
    await zk?.disconnect().catch(() => {});
    const msg = zkErrorMessage(e);
    logger.warn(`[biometric] sync-staff device connection failed:`, msg);
    return { ok: false, error: `Device connection failed: ${msg}`, results };
  }
  return {
    ok: true,
    pushed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    removed: removed.filter((r) => r.ok).length,
    removedFailed: removed.filter((r) => !r.ok).length,
    results,
  };
});

ipcMain.handle("printer:test", async (_, idx: number) => {
  const config  = loadConfig();
  const printer = config.printers[idx];
  if (!printer) return { ok: false, error: "Printer not found at index " + idx };

  const target =
    printer.connection === "system"
      ? (printer.systemPrinterName || "(no printer selected)")
      : `${printer.host}:${printer.port || 9100}`;

  // Label printers don't understand ESC/POS — they speak TSPL / ZPL / EPL —
  // so branch on the configured printerMode. Sending ESC/POS to a label
  // printer produces nothing (or a garbled feed), which is the whole reason
  // the user's own label software prints fine but this test used to fail.
  let bytes: Buffer;
  if (printer.printerMode === "label") {
    bytes = buildLabelTest(printer, target);
  } else {
    const ESC = 0x1b, GS = 0x1d;
    bytes = Buffer.from([
      ESC, 0x40,                               // Initialize printer
      ESC, 0x61, 0x01,                         // Center align
      ESC, 0x21, 0x30,                         // Double height + width
      ...Buffer.from("Kliovo\n"),
      ESC, 0x21, 0x00,                         // Normal size
      ...Buffer.from("Test Print\n"),
      ...Buffer.from(`${target}\n`),
      ...Buffer.from(`${new Date().toLocaleString()}\n`),
      GS,  0x56, 0x42, 0x00,                  // Partial cut
    ]);
  }

  try {
    await deliverToPrinter(printer, bytes);
    recordResult({ printerId: printer.printerId, printerName: printer.name, kind: "test", ok: true });
    return { ok: true };
  } catch (e) {
    recordResult({ printerId: printer.printerId, printerName: printer.name, kind: "test", ok: false, error: (e as Error).message });
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle("printer:width-test", async (_, idx: number) => {
  const config  = loadConfig();
  const printer = config.printers[idx];
  if (!printer) return { ok: false, error: "Printer not found at index " + idx };

  const target =
    printer.connection === "system"
      ? (printer.systemPrinterName || "(no printer selected)")
      : `${printer.host}:${printer.port || 9100}`;

  const bytes = buildWidthTestPage({ title: printer.name || target, subtitle: target });

  try {
    await deliverToPrinter(printer, bytes);
    recordResult({ printerId: printer.printerId, printerName: printer.name, kind: "test", ok: true });
    return { ok: true };
  } catch (e) {
    recordResult({ printerId: printer.printerId, printerName: printer.name, kind: "test", ok: false, error: (e as Error).message });
    return { ok: false, error: (e as Error).message };
  }
});

/**
 * Test the cash drawer — send ONLY the kick, nothing printed.
 *
 * Takes an explicit `pin` so the settings window can offer "Open with Pin 2"
 * and "Open with Pin 5" side by side. That is the whole point: roughly one
 * drawer in five is wired to pin 5 and never opens on pin 2, and an operator
 * has no way to know which they have. Pressing both and seeing which one opens
 * discovers the answer in five seconds, without anyone needing to know what a
 * pin is.
 *
 * This never touches the server. It goes straight down the same transport the
 * printer already uses, so it works offline, and it works before this printer
 * has ever been paired to Dine.
 */
ipcMain.handle(
  "printer:test-drawer",
  async (_, args: { idx: number; pin?: 2 | 5; pulseOnMs?: number }) => {
    const config = loadConfig();
    const printer = config.printers[args?.idx ?? -1];
    if (!printer) return { ok: false, error: "Printer not found" };

    // Deliberately NOT gated on `hasCashDrawer`. The operator is testing in
    // order to decide what that setting should be, so refusing until it is
    // already on would be a door locked from the inside.
    const bytes = buildDrawerKick(
      args?.pin === 5 ? 5 : 2,
      args?.pulseOnMs ?? printer.drawerPulseOnMs ?? 100,
      printer.drawerPulseOffMs ?? 240
    );

    try {
      await deliverToPrinter(printer, bytes);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
);

app.whenReady().then(() => {
  setAppVersion(app.getVersion());
  logger.info(`[main] Kliovo Print Agent v${app.getVersion()} starting`);

  createTray(openSettings);
  setTrayStatus("green", openSettings);

  startBridgeServer();

  // Offline encrypted store (used only by offline-entitled tenants). Must never
  // block printing — if it fails to initialise, the agent keeps printing fine.
  //
  // Opened BEFORE polling because the print dedup ledger lives here: an agent
  // that starts polling without it would report no dedup capability on its first
  // ticks and needlessly forfeit redelivery.
  try {
    initStore();
    void import("./print/fire").then(module => module.startOfflineKotTimers()).catch(error => logger.warn(`[kot-timer] startup failed: ${(error as Error).message}`));
    initPrintLedger();
    prune(); // sweep on boot
    prunePrintLedger();
    setInterval(() => {
      try {
        prune();
        prunePrintLedger();
      } catch (e) {
        logger.error("[store] prune failed:", e);
      }
    }, 60 * 60 * 1000); // hourly

    // Agent-pull offline sync — warms the store directly from the server using
    // the branch's Offline device key. No key configured → no-op.
    startCloudSync();
  } catch (e) {
    logger.error("[store] init failed — offline features disabled this session:", e);
  }

  // Always start, even if the store failed above: printing must survive a broken
  // store. Without the ledger the agent simply stops advertising dedup, and the
  // server responds by not redelivering (safe: may miss, never duplicates).
  startPolling();

  // Biometric attendance — optional, no-op when no devices configured
  try {
    initAttendanceStore();
    startAttendanceSync();
    startAllBiometricDevices();
    setInterval(() => {
      try {
        pruneOldPunches();
      } catch (e) {
        logger.error("[biometric] prune failed:", e);
      }
    }, 60 * 60 * 1000); // hourly
  } catch (e) {
    logger.error("[biometric] init failed:", e);
  }

  // Tax relay — optional, self-idles until a tax relay key is configured.
  import("./tax-relay")
    .then(({ startTaxRelay }) => startTaxRelay())
    .catch((e) => logger.error("[tax-relay] init failed:", e));

  // Register auto-start on login (Windows + macOS)
  app.setLoginItemSettings({ openAtLogin: true, openAsHidden: true });

  if (app.isPackaged) setupAutoUpdater();

  // Open settings on first run when no printers are configured
  const config = loadConfig();
  if (config.printers.length === 0) openSettings();

  logger.info(`[main] ready — printers: ${config.printers.length}`);
});
