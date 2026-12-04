import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";

export const DEFAULT_DB_PATH_ENV_VAR = "TCG_DB_PATH";
export const DEFAULT_DB_RELATIVE_PATH = "packages/data/tcg.db";

/**
 * Resolves the SQLite database file path for a TCG backend.
 * Uses the configured environment variable (default `TCG_DB_PATH`) if set,
 * otherwise falls back to `defaultRelativePath` resolved from `process.cwd()`.
 */
export function resolveDefaultDbPath(
  envVar: string = DEFAULT_DB_PATH_ENV_VAR,
  defaultRelativePath: string = DEFAULT_DB_RELATIVE_PATH,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env[envVar]?.trim();
  if (configured) {
    return configured === ":memory:"
      ? ":memory:"
      : path.resolve(process.cwd(), configured);
  }
  return path.resolve(process.cwd(), defaultRelativePath);
}

/**
 * Opens the TCG SQLite database and initializes account, session, inventory,
 * daily pack opening, and custom deck tables idempotently.
 */
export function openTcgDatabase(
  dbPath: string = resolveDefaultDbPath(),
): Database {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new Database(dbPath);
  db.run("PRAGMA foreign_keys = ON;");
  db.run("PRAGMA busy_timeout = 5000;");

  if (dbPath !== ":memory:") {
    db.run("PRAGMA journal_mode = WAL;");
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_login_at TEXT NOT NULL
    );
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS account_sessions (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS account_sessions_account_id_idx
      ON account_sessions(account_id);
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS account_sessions_expires_at_idx
      ON account_sessions(expires_at);
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS account_inventory (
      account_id INTEGER NOT NULL,
      card_id TEXT NOT NULL,
      holo_shader TEXT NOT NULL DEFAULT 'none',
      holo_mask TEXT NOT NULL DEFAULT 'full-face',
      variant TEXT NOT NULL DEFAULT 'standard',
      quantity INTEGER NOT NULL DEFAULT 0,
      first_acquired_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (account_id, card_id, holo_shader, holo_mask, variant),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS account_inventory_account_id_idx
      ON account_inventory(account_id);
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS pack_openings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL,
      pack_id TEXT NOT NULL,
      utc_day TEXT NOT NULL,
      cards_json TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      UNIQUE (account_id, utc_day),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS pack_openings_account_id_idx
      ON pack_openings(account_id);
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS account_decks (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      cards_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS account_decks_account_id_idx
      ON account_decks(account_id);
  `);

  return db;
}
