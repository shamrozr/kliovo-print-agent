import { app } from "electron";
import { loadConfig } from "./config";
import { logger } from "./logger";
import { createTaxRelayLoop, type TaxRelayLoop } from "./tax-relay-loop";

/**
 * Electron wiring for the tax-relay loop. The loop itself, its pacing and the
 * dedup ledger live in tax-relay-loop.ts. It runs on its own timer chain and
 * shares nothing with the print poll, so a print job never delays a fiscal call.
 */
let loop: TaxRelayLoop | null = null;

function getLoop(): TaxRelayLoop {
  if (!loop) {
    loop = createTaxRelayLoop({
      loadConfig,
      agentVersion: () => app.getVersion(),
      fetch: (input, init) => fetch(input, init),
      log: { info: (m) => logger.info(m), warn: (m) => logger.warn(m) },
    });
  }
  return loop;
}

/** Start the relay loop. No-op (and self-idles) until a tax relay key is set. */
export function startTaxRelay(): void {
  getLoop().start();
}

/** Quit: abort the held poll so the server sees it abandoned and leases nothing to it. */
export function stopTaxRelay(): void {
  loop?.stop();
}

/** Settings saved: restart the poll only when the relay key or server changed. */
export function taxRelayConfigSaved(): void {
  loop?.configSaved();
}
