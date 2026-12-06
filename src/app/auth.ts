import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DB } from '../infra/db.ts';
import { isUniqueViolation } from '../infra/db.ts';
import type { Clock } from '../infra/clock.ts';
import { AppError } from './errors.ts';

export type Role = 'ADMIN' | 'SUPERVISOR' | 'OPERATOR' | 'VIEWER';
export const ROLES: readonly Role[] = ['ADMIN', 'SUPERVISOR', 'OPERATOR', 'VIEWER'];

export type Permission =
  | 'junction:read' | 'history:read' | 'junction:create' | 'junction:configure'
  | 'telemetry:write' | 'emergency:trigger'
  | 'command:manual' | 'command:auto' | 'command:reconcile' | 'controller:simulate';

/** Explicit permission matrix (no wildcards). Safety rules are NOT part of this: even ADMIN cannot bypass the domain. */
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  VIEWER: ['junction:read', 'history:read'],
  OPERATOR: ['junction:read', 'history:read', 'telemetry:write', 'command:manual', 'command:auto', 'controller:simulate'],
  SUPERVISOR: ['junction:read', 'history:read', 'telemetry:write', 'emergency:trigger', 'command:manual', 'command:auto', 'command:reconcile', 'controller:simulate'],
  ADMIN: ['junction:read', 'history:read', 'junction:create', 'junction:configure', 'telemetry:write', 'emergency:trigger', 'command:manual', 'command:auto', 'command:reconcile', 'controller:simulate'],
};

export interface Principal { id: string; username: string; role: Role }

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const h = scryptSync(pw, salt, 32, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${h.toString('base64')}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, N, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const got = scryptSync(pw, Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const DUMMY_HASH = hashPassword('dummy-password-for-constant-time');

export class Auth {
  db: DB;
  clock: Clock;
  ttlMs: number;
  constructor(db: DB, clock: Clock, ttlMs = 8 * 3600_000) { this.db = db; this.clock = clock; this.ttlMs = ttlMs; }

  createOperator(username: string, password: string, role: Role): Principal {
    if (password.length < 10) throw new AppError(400, 'WEAK_PASSWORD', 'password must be at least 10 characters');
    const id = randomUUID();
    try {
      this.db.prepare('INSERT INTO operators (id, username, password_hash, role, active, created_at) VALUES (?,?,?,?,1,?)').run(id, username, hashPassword(password), role, this.clock.now());
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError(409, 'USER_EXISTS', 'username already exists');
      throw e;
    }
    return { id, username, role };
  }

  login(username: string, password: string): { token: string; principal: Principal; expires_at: string } {
    const row = this.db.prepare('SELECT * FROM operators WHERE username = ?').get(username) as { id: string; username: string; password_hash: string; role: Role; active: number } | undefined;
    const ok = verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
    if (!row || !ok || !row.active) throw new AppError(401, 'INVALID_CREDENTIALS', 'invalid username or password');
    const token = randomBytes(32).toString('base64url');
    const now = this.clock.now();
    this.db.prepare('INSERT INTO sessions (token_hash, operator_id, created_at, expires_at) VALUES (?,?,?,?)').run(sha(token), row.id, now, now + this.ttlMs);
    return { token, principal: { id: row.id, username: row.username, role: row.role }, expires_at: new Date(now + this.ttlMs).toISOString() };
  }

  authenticate(token: string | undefined): Principal | null {
    if (!token) return null;
    const r = this.db.prepare(
      'SELECT o.id, o.username, o.role FROM sessions s JOIN operators o ON o.id = s.operator_id WHERE s.token_hash = ? AND s.revoked = 0 AND s.expires_at > ? AND o.active = 1',
    ).get(sha(token), this.clock.now()) as Principal | undefined;
    return r ?? null;
  }

  logout(token: string): void {
    this.db.prepare('UPDATE sessions SET revoked = 1 WHERE token_hash = ?').run(sha(token));
  }
}

export function can(role: Role, perm: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(perm);
}

/** Fixed-window in-memory rate limiter (per process). */
export class RateLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  clock: Clock;
  enabled: boolean;
  constructor(clock: Clock, enabled = true) { this.clock = clock; this.enabled = enabled; }
  allow(key: string, limit: number, windowMs: number): boolean {
    if (!this.enabled) return true;
    const now = this.clock.now();
    const h = this.hits.get(key);
    if (!h || now >= h.reset) {
      this.hits.set(key, { n: 1, reset: now + windowMs });
      if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (now >= v.reset) this.hits.delete(k);
      return true;
    }
    h.n++;
    return h.n <= limit;
  }
}
