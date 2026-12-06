import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type DB = DatabaseSync;

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 8000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
  return db;
}

const here = dirname(fileURLToPath(import.meta.url));

/** Versioned, idempotent migrations (files in ./migrations, applied in name order, recorded in schema_migrations). */
export function migrate(db: DB): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const applied = new Set((db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name));
  const files = readdirSync(join(here, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  const ran: string[] = [];
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = readFileSync(join(here, 'migrations', f), 'utf8');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, Date.now());
      db.exec('COMMIT');
      ran.push(f);
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return ran;
}

const depth = new WeakMap<DB, number>();

function isBusy(e: unknown): boolean {
  const m = String((e as Error)?.message ?? '');
  return /database is locked|SQLITE_BUSY|database table is locked/i.test(m);
}

/**
 * Run `fn` in a write transaction (BEGIN IMMEDIATE = acquires the database write lock up-front).
 * This is the serialization point for all state-changing junction operations: two transactions can never
 * interleave, even across processes/connections. Bounded retry with jitter on lock contention.
 * Never await, sleep or call a controller inside `fn`.
 */
export function tx<T>(db: DB, fn: () => T): T {
  const d = depth.get(db) ?? 0;
  if (d > 0) return fn();
  let attempt = 0;
  for (;;) {
    try {
      db.exec('BEGIN IMMEDIATE');
      break;
    } catch (e) {
      if (!isBusy(e) || ++attempt > 8) throw e;
      const until = Date.now() + 5 + Math.floor(Math.random() * 25 * attempt);
      while (Date.now() < until) { /* short bounded spin; busy_timeout already waited */ }
    }
  }
  depth.set(db, 1);
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* connection may already have rolled back */ }
    throw e;
  } finally {
    depth.set(db, 0);
  }
}

export function isUniqueViolation(e: unknown): boolean {
  return /UNIQUE constraint failed|PRIMARY KEY/i.test(String((e as Error)?.message ?? ''));
}
