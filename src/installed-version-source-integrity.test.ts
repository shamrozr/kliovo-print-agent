import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import manifest from "./installed-version-source-manifest.json";
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
describe("exact installed tag fixture provenance", () => {
 for (const row of manifest) it(`${row.tag} preserves its original polling and ledger bytes`, () => {
  const source = readFileSync(new URL(`./polling-v${row.version}.fixture.ts`, import.meta.url), "utf8");
  // A single export exposes otherwise private functions for fake-I/O tests.
  // No code in the tagged implementation is rewritten.
  const original = source.replace(/\nexport \{ pollPrinter as legacy(?:Held)?PollPrinter(?:, flushPendingAcks)? \};\n$/, "");
  expect(original).not.toBe(source);
  expect(sha(original)).toBe(row.pollingSha256);
  expect(row.commit).toMatch(/^[0-9a-f]{40}$/);
  if (row.hasLedger) expect(sha(readFileSync(new URL(`./store/print-ledger-v${row.version}.fixture.ts`, import.meta.url)))).toBe(row.ledgerSha256);
 });
});
