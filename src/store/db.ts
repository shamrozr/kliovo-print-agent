import Database from "better-sqlite3-multiple-ciphers";
import { app } from "electron";
import fs from "fs";
import path from "path";
import { logger } from "../logger";
import { getOrCreateDbKey } from "./keychain";
import { SCHEMA_SQL, splitSqlStatements } from "./schema";

let db: Database.Database | null = null;

const DB_DIR = path.join(app.getPath("userData"), "offline");
const DB_PATH = path.join(DB_DIR, "dine-offline.db");
const ONLINE_RETENTION_MS = 2 * 24 * 60 * 60 * 1000; // 2 days

function applySchema(conn: Database.Database): void {
  // Run each DDL statement individually. splitSqlStatements strips full-line
  // comments first, so a semicolon inside a comment can't produce a phantom
  // comment-only statement that better-sqlite3 rejects (which used to abort the
  // entire store init — see splitSqlStatements docs).
  for (const stmt of splitSqlStatements(SCHEMA_SQL)) {
    conn.prepare(stmt).run();
  }
}

/**
 * Column additions for already-provisioned tills. CREATE TABLE IF NOT EXISTS
 * never alters an existing table, so new columns need a guarded ALTER. SQLite
 * throws "duplicate column name" if it already exists — swallow that only.
 */
function runMigrations(conn: Database.Database): void {
  try {
    conn.prepare("ALTER TABLE order_items ADD COLUMN fired_at INTEGER").run();
  } catch (e) {
    if (!/duplicate column/i.test((e as Error).message)) throw e;
  }

  for (const col of [
    "combo_id TEXT",
    "combo_name TEXT",
    "combo_price REAL",
    "combo_picks TEXT",
  ]) {
    try {
      conn.prepare(`ALTER TABLE order_items ADD COLUMN ${col}`).run();
    } catch (e) {
      if (!/duplicate column/i.test((e as Error).message)) throw e;
    }
  }

  // Ticket Router: the per-line frozen routing plan. `station_ids` is the union of
  // the item's stations and its own-line add-ons' stations (what the fire path
  // groups by); `kot_routing` is the full plan (item stations, add-ons, suppressed)
  // and is what render filters against. Frozen at write, same rule as the cloud's
  // OrderItem.kotRouting: re-routing the menu tomorrow must not rewrite where a
  // ticket that already printed went.
  for (const col of ["station_ids TEXT", "kot_routing TEXT"]) {
    try {
      conn.prepare(`ALTER TABLE order_items ADD COLUMN ${col}`).run();
    } catch (e) {
      if (!/duplicate column/i.test((e as Error).message)) throw e;
    }
  }

  // Brands: the `brands` table itself is created by applySchema (CREATE TABLE IF
  // NOT EXISTS), but brand_id columns on pre-existing tables need an explicit
  // ALTER on already-warmed DBs. Mirror ingestion would otherwise drop the
  // whole batch for a table whose brand_id column is missing.
  for (const [table, col] of [
    ["menu_categories", "brand_id TEXT"],
    ["menu_items", "brand_id TEXT"],
    ["combos", "brand_id TEXT"],
    ["order_items", "brand_id TEXT"],
  ]) {
    try {
      conn.prepare(`ALTER TABLE ${table} ADD COLUMN ${col}`).run();
    } catch (e) {
      if (!/duplicate column/i.test((e as Error).message)) throw e;
    }
  }
}

/** Open (or create) the encrypted local DB. Safe to call once on app ready. */
export function initStore(): Database.Database {
  if (db) return db;
  fs.mkdirSync(DB_DIR, { recursive: true });

  const key = getOrCreateDbKey();
  const conn = new Database(DB_PATH);
  conn.pragma("cipher='sqlcipher'");
  conn.pragma(`key='${key.replace(/'/g, "''")}'`);
  conn.pragma("journal_mode = WAL");
  conn.pragma("foreign_keys = ON");
  conn.pragma("busy_timeout = 5000");

  // First real statement — throws "file is not a database" if the key is wrong,
  // surfacing a corrupt/replaced key file immediately instead of silently.
  applySchema(conn);
  runMigrations(conn);

  db = conn;
  logger.info("[store] encrypted DB ready:", DB_PATH);
  return db;
}

export function getStore(): Database.Database {
  if (!db) throw new Error("[store] not initialised — call initStore() on app ready");
  return db;
}

export function closeStore(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/**
 * Prune rules (Plan A):
 *   - drop online rows older than 2 days
 *   - drop offline rows already synced
 *   - NEVER drop unsynced offline rows (synced_at IS NULL), at any age
 * Child rows (order_items/payments, drawer/counts) cascade with their parent.
 */
export function prune(now: number = Date.now()): {
  orders: number;
  shifts: number;
  changeLog: number;
  appliedMutations: number;
} {
  const d = getStore();
  const cutoff = now - ONLINE_RETENTION_MS;

  const run = d.transaction(() => {
    const prunable =
      "((origin = 'online' AND created_at < @cutoff) OR (origin = 'offline' AND synced_at IS NOT NULL))";
    // Cooking evidence and frozen handoffs outlive the ordinary mirror TTL.
    // Retain their parent rows until an explicit reviewed archive exists.
    const protectedTables=["kot_local_owners","kot_sync_frames"].filter(table=>d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));
    const retained=protectedTables.map(table=>` AND NOT EXISTS (SELECT 1 FROM ${table} k WHERE k.order_id=orders.id)`).join("");
    const orders = d.prepare(`DELETE FROM orders WHERE ${prunable}${retained}`).run({ cutoff });
    const shifts = d.prepare(`DELETE FROM shifts WHERE ${prunable}`).run({ cutoff });
    // Outbox entries are pruned only once synced.
    const changeLog = d.prepare(`DELETE FROM change_log WHERE synced_at IS NOT NULL`).run();
    // Idempotency records: retries happen within seconds, so the same
    // retention window as online orders is far more than enough headroom.
    const appliedMutations = d.prepare(`DELETE FROM applied_mutations WHERE applied_at < @cutoff`).run({ cutoff });
    return {
      orders: orders.changes,
      shifts: shifts.changes,
      changeLog: changeLog.changes,
      appliedMutations: appliedMutations.changes,
    };
  });

  const result = run();
  logger.info("[store] prune:", result);
  return result;
}

export { DB_PATH };
