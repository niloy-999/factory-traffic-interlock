import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App } from '../app/service.ts';
import { AppError, badRequest } from '../app/errors.ts';
import { Auth, RateLimiter, can } from '../app/auth.ts';
import type { Permission, Principal } from '../app/auth.ts';
import { DIRECTIONS, PHASE_GROUPS, SafetyViolation, VEHICLE_TYPES } from '../domain/index.ts';
import { arr, bool, num, obj, parse, str } from './validate.ts';
import type { Rule } from './validate.ts';
import { openapi } from './openapi.ts';

const here = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(here, '..', '..', 'web');
const MAX_BODY = 64 * 1024;

export interface ServerOptions {
  corsOrigins?: string[];
  rateLimit?: { enabled: boolean; login: number; command: number; telemetry: number };
  log?: (line: Record<string, unknown>) => void;
  sseIntervalMs?: number;
}

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SIGNAL = ['RED', 'YELLOW', 'GREEN'] as const;
const signalsRule = obj(Object.fromEntries(DIRECTIONS.map((d) => [d, str({ en: SIGNAL })])), true);

const telemetrySchema = obj({
  event_id: str({ re: ID }),
  junction_id: str({ re: /^[A-Za-z0-9_-]{1,64}$/ }),
  vehicle_id: str({ re: ID }),
  vehicle_type: str({ en: VEHICLE_TYPES }),
  event_type: str({ en: ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] }),
  direction: str({ en: DIRECTIONS }),
  sequence_no: num({ int: true, min: 1 }),
  timestamp: str({ min: 10, max: 40 }),
});
const commandSchema = obj({
  type: str({ en: ['MANUAL_GREEN_REQUEST', 'RETURN_TO_AUTOMATIC', 'RECONCILE_CONTROLLER'] }),
  group: str({ en: PHASE_GROUPS, opt: true }),
  command_id: str({ re: ID, opt: true }),
});
const ackSchema = obj({
  junction_id: str({ re: /^[A-Za-z0-9_-]{1,64}$/ }),
  result: str({ en: ['ACK', 'NACK', 'OFFLINE', 'ONLINE'] }),
  command_id: str({ re: ID, opt: true }),
  reported_signals: signalsRule,
  delay_ms: num({ int: true, min: 0, max: 600_000, opt: true }),
});
const createSchema = obj({
  code: str({ re: /^[A-Za-z0-9_-]{1,64}$/ }),
  name: str({ min: 1, max: 200 }),
  config: obj({ ...configFields(), }, true),
});
const configSchema = obj(configFields());
function configFields(): Record<string, Rule> {
  const n = (o: object = {}) => num({ opt: true, ...o });
  return {
    yellow_ms: n({ int: true }), all_red_ms: n({ int: true }), min_green_ms: n({ int: true }), max_green_ms: n({ int: true }),
    manual_expiry_ms: n({ int: true }), ack_timeout_ms: n({ int: true }),
    require_controller_confirmation: bool(true),
    weights: obj({ queue: n(), priority: n(), wait: n(), starvation: n(), max_wait_sec: n(), starvation_ref_sec: n(), starvation_cap: n() }, true),
    priority_scores: obj(Object.fromEntries(VEHICLE_TYPES.map((t) => [t, n()])), true),
    phase_order: arr(str({ en: PHASE_GROUPS }), { min: 2, max: 2, opt: true }),
    controller_sim: obj({ behavior: str({ en: ['AUTO_ACK', 'AUTO_NACK', 'MANUAL', 'SILENT'], opt: true }), ack_delay_ms: n({ int: true }) }, true),
  };
}
const loginSchema = obj({ username: str({ min: 1, max: 64 }), password: str({ min: 1, max: 200 }) });

interface Req {
  req: IncomingMessage;
  url: URL;
  params: string[];
  principal: Principal | null;
  token: string | undefined;
  body: unknown;
  corr: string;
  ip: string;
}
interface Reply { status: number; body?: unknown; raw?: { type: string; data: string | Buffer }; headers?: Record<string, string> }
type Handler = (r: Req) => Reply | Promise<Reply>;
interface Route { method: string; re: RegExp; perm?: Permission | 'auth' | 'public'; handler: Handler; raw?: (r: Req, res: ServerResponse) => void }

export function createHttpServer(app: App, auth: Auth, opts: ServerOptions = {}): Server {
  const log = opts.log ?? (() => {});
  const rl = new RateLimiter(app.clock, opts.rateLimit?.enabled ?? true);
  const lim = opts.rateLimit ?? { enabled: true, login: 10, command: 120, telemetry: 1200 };
  const cors = new Set(opts.corsOrigins ?? []);
  const sseMs = opts.sseIntervalMs ?? 500;
  const routes: Route[] = [];
  const add = (method: string, path: string, perm: Route['perm'], handler: Handler) => routes.push({ method, re: new RegExp(`^${path}$`), perm, handler });
  const meta = (r: Req) => ({ actor: r.principal?.username ?? 'anonymous', correlationId: r.corr });
  const J = '/api/junctions/([A-Za-z0-9_-]{1,64})';

  add('GET', '/api/health', 'public', () => ({ status: 200, body: { status: 'ok', time: new Date(app.clock.now()).toISOString() } }));
  add('GET', '/api/openapi.json', 'public', () => ({ status: 200, body: openapi }));
  add('GET', '/api/docs', 'public', () => ({
    status: 200,
    headers: { 'content-security-policy': "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; style-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; img-src 'self' data:; connect-src 'self'" },
    raw: { type: 'text/html; charset=utf-8', data: '<!doctype html><html><head><meta charset="utf-8"><title>API docs</title><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head><body><div id="ui"></div><script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:"/api/openapi.json",dom_id:"#ui"})</script></body></html>' },
  }));

  add('POST', '/api/auth/login', 'public', (r) => {
    if (!rl.allow(`login:${r.ip}`, lim.login, 60_000)) throw new AppError(429, 'RATE_LIMITED', 'too many login attempts');
    const b = parse<{ username: string; password: string }>(loginSchema, r.body);
    const l = auth.login(b.username, b.password);
    return { status: 200, body: { token: l.token, token_type: 'Bearer', expires_at: l.expires_at, user: { username: l.principal.username, role: l.principal.role } } };
  });
  add('POST', '/api/auth/logout', 'auth', (r) => { auth.logout(r.token!); return { status: 204 }; });
  add('GET', '/api/auth/me', 'auth', (r) => ({ status: 200, body: { username: r.principal!.username, role: r.principal!.role } }));

  add('GET', '/api/overview', 'junction:read', () => ({ status: 200, body: app.overview() }));

  add('POST', '/api/telemetry/events', 'telemetry:write', (r) => {
    if (!rl.allow(`tel:${r.principal!.id}`, lim.telemetry, 60_000)) throw new AppError(429, 'RATE_LIMITED', 'telemetry rate limit exceeded');
    const b = parse<Parameters<App['ingestTelemetry']>[0]>(telemetrySchema, r.body);
    const t = Date.parse(b.timestamp);
    if (Number.isNaN(t) || !/^\d{4}-\d{2}-\d{2}T/.test(b.timestamp)) throw badRequest('request validation failed', ['body.timestamp: must be an ISO-8601 date-time']);
    if (t > app.clock.now() + 24 * 3600_000) throw badRequest('request validation failed', ['body.timestamp: is more than 24h in the future']);
    if (b.vehicle_type === 'EMERGENCY' && !can(r.principal!.role, 'emergency:trigger')) throw new AppError(403, 'FORBIDDEN', 'emergency telemetry requires SUPERVISOR or ADMIN');
    const out = app.ingestTelemetry(b, meta(r));
    const status = out.duplicate ? 200 : out.outcome === 'ACCEPTED' ? 201 : out.outcome === 'NO_OP' ? 200 : out.outcome === 'STALE' ? 409 : 422;
    return { status, body: { status: out.duplicate ? 'DUPLICATE' : out.outcome, ...out } };
  });

  add('GET', '/api/junctions', 'junction:read', () => ({ status: 200, body: { items: app.listJunctions() } }));
  add('POST', '/api/junctions', 'junction:create', (r) => {
    const b = parse<{ code: string; name: string; config?: Record<string, unknown> }>(createSchema, r.body);
    return { status: 201, body: app.createJunction(b, meta(r)) };
  });
  add('GET', `${J}`, 'junction:read', (r) => ({ status: 200, body: app.getJunction(r.params[0]!) }));
  add('PATCH', `${J}/config`, 'junction:configure', (r) => {
    const b = parse<Record<string, unknown>>(configSchema, r.body);
    if (!Object.keys(b).length) throw badRequest('request validation failed', ['body: at least one field is required']);
    return { status: 200, body: app.updateConfig(r.params[0]!, b, meta(r)) };
  });
  add('GET', `${J}/state`, 'junction:read', (r) => ({ status: 200, body: app.stateView(r.params[0]!) }));
  add('GET', `${J}/queues`, 'junction:read', (r) => ({ status: 200, body: app.queuesView(r.params[0]!) }));
  add('GET', `${J}/controller`, 'junction:read', (r) => ({ status: 200, body: app.controllerView(r.params[0]!) }));
  add('GET', `${J}/history`, 'history:read', (r) => {
    const q = r.url.searchParams;
    const enumQ = (k: string, en: readonly string[]) => { const v = q.get(k); if (v && !en.includes(v)) throw badRequest(`invalid ${k}`, [`${k} must be one of ${en.join(', ')}`]); return v ?? undefined; };
    const int = (k: string, d: number, min: number, max: number) => { const v = q.get(k); if (v === null || v === '') return d; const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`invalid ${k}`, [`${k} must be an integer in [${min}, ${max}]`]); return n; };
    const date = (k: string) => { const v = q.get(k); if (!v) return undefined; const t = Date.parse(v); if (Number.isNaN(t)) throw badRequest(`invalid ${k}`, [`${k} must be an ISO-8601 date`]); return t; };
    const text = (k: string, max: number) => { const v = q.get(k); if (v && v.length > max) throw badRequest(`invalid ${k}`, [`${k} is too long`]); return v || undefined; };
    return {
      status: 200,
      body: app.history(r.params[0]!, {
        type: text('type', 64), direction: enumQ('direction', DIRECTIONS), mode: enumQ('mode', ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED']), outcome: text('outcome', 64), actor: text('actor', 64),
        q: text('q', 100), from: date('from'), to: date('to'), limit: int('limit', 50, 1, 200), offset: int('offset', 0, 0, 10_000_000),
      }),
    };
  });
  add('POST', `${J}/commands`, 'auth', (r) => {
    if (!rl.allow(`cmd:${r.principal!.id}`, lim.command, 60_000)) throw new AppError(429, 'RATE_LIMITED', 'command rate limit exceeded');
    const b = parse<{ type: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC' | 'RECONCILE_CONTROLLER'; group?: 'NORTH_SOUTH' | 'EAST_WEST'; command_id?: string }>(commandSchema, r.body);
    const need: Permission = b.type === 'MANUAL_GREEN_REQUEST' ? 'command:manual' : b.type === 'RETURN_TO_AUTOMATIC' ? 'command:auto' : 'command:reconcile';
    if (!can(r.principal!.role, need)) throw new AppError(403, 'FORBIDDEN', `role ${r.principal!.role} lacks permission ${need}`);
    if (b.type === 'MANUAL_GREEN_REQUEST' && !b.group) throw badRequest('request validation failed', ['body.group: is required for MANUAL_GREEN_REQUEST']);
    if (b.type !== 'MANUAL_GREEN_REQUEST' && b.group) throw badRequest('request validation failed', [`body.group: not allowed for ${b.type}`]);
    const input = b.type === 'MANUAL_GREEN_REQUEST' ? { type: b.type, group: b.group!, command_id: b.command_id } : { type: b.type, command_id: b.command_id };
    const out = app.submitCommand(r.params[0]!, input, meta(r));
    return { status: out.duplicate ? 200 : out.accepted ? 202 : 409, body: { status: out.duplicate ? 'DUPLICATE' : out.accepted ? 'ACCEPTED' : 'REJECTED', ...out } };
  });
  add('POST', '/api/controller/ack', 'controller:simulate', (r) => {
    if (!rl.allow(`ack:${r.principal!.id}`, lim.command, 60_000)) throw new AppError(429, 'RATE_LIMITED', 'rate limit exceeded');
    const b = parse<Parameters<App['controllerEvent']>[0]>(ackSchema, r.body);
    const out = app.controllerEvent(b, meta(r));
    const status = out.scheduled ? 202 : out.accepted ? 200 : out.code === 'UNKNOWN_COMMAND' ? 404 : 409;
    return { status, body: { status: out.scheduled ? 'SCHEDULED' : out.accepted ? 'ACCEPTED' : 'REJECTED', ...out } };
  });

  // Server-Sent Events: a change token is pushed; clients refetch authoritative state (they never trust the event body).
  const sse = (idOrCode: string | undefined) => (r: Req, res: ServerResponse) => {
    const send = (t: string) => res.write(`event: update\ndata: ${JSON.stringify({ token: t, server_time: new Date(app.clock.now()).toISOString() })}\n\n`);
    if (idOrCode) app.junctionRow(idOrCode);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no', ...baseHeaders(r.corr) });
    res.write('retry: 2000\n\n');
    let last = '';
    let beat = 0;
    const tick = () => {
      try {
        const t = app.changeToken(idOrCode);
        if (t !== last) { last = t; send(t); beat = 0; } else if (++beat * sseMs >= 15_000) { res.write(': keep-alive\n\n'); beat = 0; }
      } catch { /* transient (e.g. busy): next tick retries */ }
    };
    tick();
    const iv = setInterval(tick, sseMs);
    r.req.on('close', () => clearInterval(iv));
  };
  routes.push({ method: 'GET', re: new RegExp(`^${J}/stream$`), perm: 'junction:read', handler: () => ({ status: 200 }), raw: (r, res) => sse(r.params[0])(r, res) });
  routes.push({ method: 'GET', re: /^\/api\/stream$/, perm: 'junction:read', handler: () => ({ status: 200 }), raw: (r, res) => sse(undefined)(r, res) });

  function baseHeaders(corr: string): Record<string, string> {
    return {
      'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      'x-correlation-id': corr,
    };
  }

  async function readBody(req: IncomingMessage): Promise<unknown> {
    const len = Number(req.headers['content-length'] ?? 0);
    if (len > MAX_BODY) throw new AppError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${MAX_BODY} bytes`);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) throw new AppError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${MAX_BODY} bytes`);
      chunks.push(c as Buffer);
    }
    if (!size) return undefined;
    if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json');
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw badRequest('malformed JSON body'); }
  }

  const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

  const server = createServer(async (req, res) => {
    const started = Date.now();
    const rawCorr = String(req.headers['x-correlation-id'] ?? '');
    const corr = /^[A-Za-z0-9_.:-]{1,64}$/.test(rawCorr) ? rawCorr : randomUUID();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const origin = String(req.headers.origin ?? '');
    const corsH: Record<string, string> = cors.has(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-headers': 'authorization, content-type, x-correlation-id', 'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS' } : {};
    const send = (rep: Reply) => {
      const h = { ...baseHeaders(corr), ...corsH, ...(rep.headers ?? {}) };
      if (rep.raw) { res.writeHead(rep.status, { ...h, 'content-type': rep.raw.type }); res.end(rep.raw.data); return; }
      if (rep.body === undefined) { res.writeHead(rep.status, h); res.end(); return; }
      res.writeHead(rep.status, { ...h, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(rep.body));
    };
    let status = 500;
    try {
      if (req.method === 'OPTIONS') { status = 204; return send({ status: 204 }); }
      // ---- static operator console
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') { status = 405; return send({ status: 405, body: { error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed' }, correlation_id: corr } }); }
        const file = url.pathname === '/' ? '/index.html' : url.pathname;
        if (!/^\/[A-Za-z0-9_.-]+$/.test(file) || file.includes('..')) { status = 404; return send({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'not found' }, correlation_id: corr } }); }
        const ext = file.slice(file.lastIndexOf('.'));
        try {
          const data = await readFile(join(WEB_DIR, file));
          status = 200;
          return send({ status: 200, raw: { type: MIME[ext] ?? 'application/octet-stream', data }, headers: { 'cache-control': 'no-cache' } });
        } catch { status = 404; return send({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'not found' }, correlation_id: corr } }); }
      }
      const route = routes.find((rt) => rt.method === req.method && rt.re.test(url.pathname));
      if (!route) {
        const pathMatch = routes.some((rt) => rt.re.test(url.pathname));
        throw new AppError(pathMatch ? 405 : 404, pathMatch ? 'METHOD_NOT_ALLOWED' : 'NOT_FOUND', pathMatch ? 'method not allowed' : 'route not found');
      }
      const params = (url.pathname.match(route.re) ?? []).slice(1);
      const authz = String(req.headers.authorization ?? '');
      const token = authz.startsWith('Bearer ') ? authz.slice(7).trim() : undefined;
      const principal = route.perm === 'public' ? null : auth.authenticate(token);
      if (route.perm !== 'public') {
        if (!principal) throw new AppError(401, 'UNAUTHENTICATED', 'authentication required');
        if (route.perm && route.perm !== 'auth' && !can(principal.role, route.perm)) throw new AppError(403, 'FORBIDDEN', `role ${principal.role} lacks permission ${route.perm}`);
      }
      const body = req.method === 'POST' || req.method === 'PATCH' ? await readBody(req) : undefined;
      const r: Req = { req, url, params, principal, token, body: body === undefined ? (req.method === 'GET' ? undefined : {}) : body, corr, ip: req.socket.remoteAddress ?? 'unknown' };
      if (route.raw) { status = 200; Object.entries(corsH).forEach(([k, v]) => res.setHeader(k, v)); return route.raw(r, res); }
      const rep = await route.handler(r);
      status = rep.status;
      send(rep);
    } catch (e) {
      let rep: Reply;
      if (e instanceof AppError) {
        status = e.status;
        rep = { status: e.status, body: { error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) }, correlation_id: corr } };
      } else if (e instanceof SafetyViolation) {
        status = 500;
        log({ level: 'error', corr, safety_violation: e.code, message: e.message });
        rep = { status: 500, body: { error: { code: 'SAFETY_VIOLATION', message: 'operation refused by the safety interlock' }, correlation_id: corr } };
      } else if (/database is locked|SQLITE_BUSY/i.test(String((e as Error)?.message))) {
        status = 503;
        rep = { status: 503, headers: { 'retry-after': '1' }, body: { error: { code: 'BUSY', message: 'service temporarily busy, retry' }, correlation_id: corr } };
      } else {
        status = 500;
        log({ level: 'error', corr, error: String((e as Error)?.message ?? e) });
        rep = { status: 500, body: { error: { code: 'INTERNAL', message: 'internal server error' }, correlation_id: corr } };
      }
      if (!res.headersSent) send(rep);
      else res.end();
    } finally {
      log({ level: 'info', corr, method: req.method, path: url.pathname, status, ms: Date.now() - started });
    }
  });
  server.keepAliveTimeout = 5000;
  return server;
}

