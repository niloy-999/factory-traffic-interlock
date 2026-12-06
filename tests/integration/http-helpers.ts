import type { AddressInfo } from 'node:net';
import { Auth } from '../../src/app/auth.ts';
import { createHttpServer } from '../../src/http/server.ts';
import type { ServerOptions } from '../../src/http/server.ts';
import { FakeClock } from '../../src/infra/clock.ts';
import { makeApp, tmpDbPath } from './helpers.ts';

export const PW = 'correct-horse-battery';

export async function startServer(opts: ServerOptions = {}) {
  const { app, clock } = makeApp(tmpDbPath(), new FakeClock(Date.now()));
  const auth = new Auth(app.db, clock);
  const users = { admin: 'ADMIN', supervisor: 'SUPERVISOR', operator: 'OPERATOR', viewer: 'VIEWER' } as const;
  for (const [u, r] of Object.entries(users)) auth.createOperator(u, PW, r);
  const server = createHttpServer(app, auth, { rateLimit: { enabled: false, login: 10, command: 1000, telemetry: 10_000 }, sseIntervalMs: 50, ...opts });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tokens: Record<string, string> = {};
  for (const u of Object.keys(users)) {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: PW }) });
    tokens[u] = ((await res.json()) as { token: string }).token;
  }
  const call = async (method: string, path: string, who: string | null, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  const close = async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); };
  return { app, clock, auth, server, base, tokens, call, close };
}

export const telemetry = (junction: string, over: Record<string, unknown> = {}) => ({
  event_id: `e-${Math.random().toString(36).slice(2, 10)}`, junction_id: junction, vehicle_id: `v-${Math.random().toString(36).slice(2, 8)}`, vehicle_type: 'TRUCK',
  event_type: 'VEHICLE_ARRIVED', direction: 'NORTH', sequence_no: 1, timestamp: new Date().toISOString(), ...over,
});
