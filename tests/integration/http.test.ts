import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, telemetry } from './http-helpers.ts';

test('authentication: 401 without/with bad token, generic login failure, logout revokes the session', async () => {
  const s = await startServer();
  try {
    assert.equal((await s.call('GET', '/api/junctions', null)).status, 401);
    assert.equal((await s.call('GET', '/api/junctions', null, undefined, { authorization: 'Bearer nope' })).status, 401);
    const bad = await s.call('POST', '/api/auth/login', null, { username: 'admin', password: 'wrong-password' });
    const none = await s.call('POST', '/api/auth/login', null, { username: 'ghost', password: 'wrong-password' });
    assert.deepEqual([bad.status, none.status], [401, 401]);
    assert.equal(bad.json.error.message, none.json.error.message, 'no user enumeration');
    assert.equal((await s.call('GET', '/api/auth/me', 'viewer')).json.role, 'VIEWER');
    assert.equal((await s.call('POST', '/api/auth/logout', 'viewer')).status, 204);
    assert.equal((await s.call('GET', '/api/auth/me', 'viewer')).status, 401);
    s.clock.advance(9 * 3600_000);
    assert.equal((await s.call('GET', '/api/auth/me', 'admin')).status, 401, 'sessions expire');
  } finally { await s.close(); }
});

test('passwords are stored as scrypt hashes, never in clear text; tokens are stored hashed', async () => {
  const s = await startServer();
  try {
    const h = (s.app.db.prepare("SELECT password_hash FROM operators WHERE username = 'admin'").get() as { password_hash: string }).password_hash;
    assert.match(h, /^scrypt\$/);
    assert.ok(!h.includes('correct-horse'));
    const stored = (s.app.db.prepare('SELECT token_hash FROM sessions LIMIT 1').get() as { token_hash: string }).token_hash;
    assert.ok(!Object.values(s.tokens).includes(stored));
  } finally { await s.close(); }
});

test('RBAC is enforced on the backend for every protected operation', async () => {
  const s = await startServer();
  try {
    const c = await s.call('POST', '/api/junctions', 'admin', { code: 'JA', name: 'A', config: { controller_sim: { behavior: 'MANUAL', ack_delay_ms: 0 } } });
    assert.equal(c.status, 201);
    const j = c.json.junction.code as string;
    assert.equal((await s.call('GET', `/api/junctions/${j}/state`, 'viewer')).status, 200);
    assert.equal((await s.call('GET', `/api/junctions/${j}/history`, 'viewer')).status, 200);
    assert.equal((await s.call('POST', '/api/telemetry/events', 'viewer', telemetry(j))).status, 403);
    assert.equal((await s.call('POST', `/api/junctions/${j}/commands`, 'viewer', { type: 'RETURN_TO_AUTOMATIC' })).status, 403);
    assert.equal((await s.call('POST', '/api/controller/ack', 'viewer', { junction_id: j, result: 'ACK' })).status, 403);
    assert.equal((await s.call('POST', '/api/junctions', 'operator', { code: 'JX', name: 'x' })).status, 403);
    assert.equal((await s.call('PATCH', `/api/junctions/${j}/config`, 'operator', { min_green_ms: 1000 })).status, 403);
    assert.equal((await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j, { vehicle_type: 'EMERGENCY' }))).status, 403);
    assert.equal((await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j))).status, 201);
    assert.equal((await s.call('POST', `/api/junctions/${j}/commands`, 'operator', { type: 'RECONCILE_CONTROLLER' })).status, 403);
    assert.equal((await s.call('POST', `/api/junctions/${j}/commands`, 'operator', { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' })).status, 202);
    assert.equal((await s.call('POST', '/api/telemetry/events', 'supervisor', telemetry(j, { vehicle_type: 'EMERGENCY' }))).status, 201);
    assert.equal((await s.call('POST', '/api/junctions', 'supervisor', { code: 'JY', name: 'y' })).status, 403);
    const refused = await s.call('PATCH', `/api/junctions/${j}/config`, 'admin', { min_green_ms: 1000 });
    assert.deepEqual([refused.status, refused.json.error.code], [409, 'TRANSITION_IN_PROGRESS'], 'even ADMIN cannot reconfigure during a transition');
  } finally { await s.close(); }
});

test('even ADMIN cannot bypass safety: there is no raw signal-write path and unknown fields are rejected', async () => {
  const s = await startServer();
  try {
    const j = (await s.call('POST', '/api/junctions', 'admin', { code: 'JS', name: 'S' })).json.junction.code as string;
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await s.call(m, `/api/junctions/${j}/state`, 'admin', { desired_state: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'GREEN' } });
      assert.ok([404, 405].includes(r.status), `${m} /state -> ${r.status}`);
    }
    for (const body of [
      { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST', signals: { NORTH: 'GREEN' } },
      { type: 'SET_SIGNALS', signals: { NORTH: 'GREEN', EAST: 'GREEN' } },
      { type: 'MANUAL_GREEN_REQUEST', group: 'ALL' },
      { type: 'RETURN_TO_AUTOMATIC', group: 'EAST_WEST' },
    ]) assert.equal((await s.call('POST', `/api/junctions/${j}/commands`, 'admin', body)).status, 400);
    assert.equal((await s.call('PATCH', `/api/junctions/${j}/config`, 'admin', { desired_state: {} })).status, 400);
    assert.equal((await s.call('PATCH', `/api/junctions/${j}/config`, 'admin', { yellow_ms: 1 })).status, 400, 'cannot configure below the mandatory 5s');
    assert.equal((await s.call('POST', '/api/controller/ack', 'admin', { junction_id: j, result: 'ACK', actual_state: { NORTH: 'GREEN' } })).status, 400);
    const paths = Object.keys((await s.call('GET', '/api/openapi.json', null)).json.paths);
    assert.ok(!paths.some((p) => /signal/i.test(p)));
  } finally { await s.close(); }
});

test('telemetry validation: malformed payloads are rejected with field-level details', async () => {
  const s = await startServer();
  try {
    const j = (await s.call('POST', '/api/junctions', 'admin', { code: 'JV', name: 'V' })).json.junction.code as string;
    const bad: [string, unknown][] = [
      ['empty', {}],
      ['missing event_id', { ...telemetry(j), event_id: undefined }],
      ['bad vehicle type', telemetry(j, { vehicle_type: 'BICYCLE' })],
      ['bad direction', telemetry(j, { direction: 'UP' })],
      ['bad event type', telemetry(j, { event_type: 'VEHICLE_TELEPORTED' })],
      ['zero sequence', telemetry(j, { sequence_no: 0 })],
      ['negative sequence', telemetry(j, { sequence_no: -3 })],
      ['fractional sequence', telemetry(j, { sequence_no: 1.5 })],
      ['string sequence', telemetry(j, { sequence_no: '1' })],
      ['bad timestamp', telemetry(j, { timestamp: 'yesterday-ish' })],
      ['far future timestamp', telemetry(j, { timestamp: new Date(s.clock.now() + 5 * 86_400_000).toISOString() })],
      ['unknown field', { ...telemetry(j), is_admin: true }],
      ['injection-ish id', telemetry(j, { vehicle_id: "x'; DROP TABLE vehicle_queue;--" })],
    ];
    for (const [name, body] of bad) {
      const r = await s.call('POST', '/api/telemetry/events', 'operator', body);
      assert.equal(r.status, 400, name);
      assert.equal(r.json.error.code, 'VALIDATION_ERROR');
      assert.ok(r.json.correlation_id);
    }
    assert.equal((await s.call('POST', '/api/telemetry/events', 'operator', '{not json')).status, 400);
    assert.equal((await s.call('POST', '/api/telemetry/events', 'operator', JSON.stringify(telemetry(j)), { 'content-type': 'text/plain' })).status, 415);
    const huge = await fetch(`${s.base}/api/telemetry/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.tokens.operator}` }, body: JSON.stringify({ pad: 'x'.repeat(70_000) }) });
    assert.equal(huge.status, 413);
    assert.equal((await s.call('POST', '/api/telemetry/events', 'operator', telemetry('ghost'))).status, 404);
    assert.equal(s.app.queuesView(j).total, 0, 'nothing leaked through');
  } finally { await s.close(); }
});

test('telemetry status codes: 201 accepted, 200 duplicate / no-op, 409 stale / reused id, 422 mismatch', async () => {
  const s = await startServer();
  try {
    const j = (await s.call('POST', '/api/junctions', 'admin', { code: 'JT', name: 'T' })).json.junction.code as string;
    const a = telemetry(j, { event_id: 'A1', vehicle_id: 'T1' });
    const r1 = await s.call('POST', '/api/telemetry/events', 'operator', a);
    assert.deepEqual([r1.status, r1.json.status, r1.json.queue_counts.NORTH], [201, 'ACCEPTED', 1]);
    const r2 = await s.call('POST', '/api/telemetry/events', 'operator', a);
    assert.deepEqual([r2.status, r2.json.status, r2.json.duplicate], [200, 'DUPLICATE', true]);
    const r3 = await s.call('POST', '/api/telemetry/events', 'operator', { ...a, vehicle_id: 'OTHER' });
    assert.deepEqual([r3.status, r3.json.error.code], [409, 'EVENT_ID_CONFLICT']);
    const r4 = await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j, { vehicle_id: 'T1', sequence_no: 2 }));
    assert.deepEqual([r4.status, r4.json.status, r4.json.reason], [200, 'NO_OP', 'ALREADY_QUEUED']);
    const r5 = await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j, { vehicle_id: 'T1', sequence_no: 2, event_type: 'VEHICLE_CLEARED' }));
    assert.deepEqual([r5.status, r5.json.status], [409, 'STALE']);
    const r6 = await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j, { vehicle_id: 'T1', sequence_no: 3, event_type: 'VEHICLE_CLEARED', direction: 'EAST' }));
    assert.deepEqual([r6.status, r6.json.status, r6.json.reason], [422, 'REJECTED', 'DIRECTION_MISMATCH']);
    const r7 = await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j, { vehicle_id: 'T1', sequence_no: 3, event_type: 'VEHICLE_CLEARED' }));
    assert.deepEqual([r7.status, r7.json.queue_counts.NORTH], [201, 0]);
    const r8 = await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j, { vehicle_id: 'T1', sequence_no: 4, event_type: 'VEHICLE_CLEARED' }));
    assert.deepEqual([r8.status, r8.json.reason, r8.json.queue_counts.NORTH], [200, 'NOT_QUEUED', 0]);
  } finally { await s.close(); }
});

test('commands: 202 accepted (not executed), 409 rejected with reason, 200 duplicate; controller endpoint codes', async () => {
  const s = await startServer();
  try {
    const j = (await s.call('POST', '/api/junctions', 'admin', { code: 'JC', name: 'C', config: { controller_sim: { behavior: 'MANUAL', ack_delay_ms: 0 } } })).json.junction.code as string;
    await s.app.runUntilIdle();
    assert.equal((await s.call('GET', `/api/junctions/${j}/state`, 'viewer')).json.actual_state, null);
    const m = await s.call('POST', `/api/junctions/${j}/commands`, 'operator', { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST', command_id: 'k1' });
    assert.deepEqual([m.status, m.json.status, m.json.state.mode], [202, 'ACCEPTED', 'MANUAL']);
    assert.equal((await s.call('POST', `/api/junctions/${j}/commands`, 'operator', { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST', command_id: 'k1' })).json.status, 'DUPLICATE');
    assert.equal((await s.call('POST', `/api/junctions/${j}/commands`, 'operator', { type: 'MANUAL_GREEN_REQUEST' })).status, 400);
    assert.equal((await s.call('POST', '/api/junctions/nope/commands', 'operator', { type: 'RETURN_TO_AUTOMATIC' })).status, 404);
    const nack = await s.call('POST', '/api/controller/ack', 'operator', { junction_id: j, result: 'NACK' });
    assert.deepEqual([nack.status, nack.json.code], [200, 'NACKED']);
    const rej = await s.call('POST', `/api/junctions/${j}/commands`, 'operator', { type: 'MANUAL_GREEN_REQUEST', group: 'NORTH_SOUTH' });
    assert.deepEqual([rej.status, rej.json.status, rej.json.code], [409, 'REJECTED', 'JUNCTION_DEGRADED']);
    assert.equal((await s.call('POST', '/api/controller/ack', 'operator', { junction_id: j, result: 'ACK', command_id: 'ghost' })).status, 404);
    const view = (await s.call('GET', `/api/junctions/${j}/controller`, 'viewer')).json;
    assert.ok(Array.isArray(view.commands) && view.commands.length >= 1);
    const delayed = await s.call('POST', '/api/controller/ack', 'operator', { junction_id: j, result: 'ACK', command_id: view.commands[0].command_id, delay_ms: 500 });
    assert.ok([202, 409].includes(delayed.status));
  } finally { await s.close(); }
});

test('history endpoint: filters + pagination + validation', async () => {
  const s = await startServer();
  try {
    const j = (await s.call('POST', '/api/junctions', 'admin', { code: 'JH', name: 'H' })).json.junction.code as string;
    for (let i = 0; i < 5; i++) await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j, { direction: i % 2 ? 'EAST' : 'WEST' }));
    const all = (await s.call('GET', `/api/junctions/${j}/history?limit=3`, 'viewer')).json;
    assert.equal(all.items.length, 3);
    assert.ok(all.total >= 5);
    const east = (await s.call('GET', `/api/junctions/${j}/history?direction=EAST&type=TELEMETRY_ARRIVED`, 'viewer')).json;
    assert.equal(east.total, 2);
    assert.ok(east.items.every((i: any) => i.direction === 'EAST'));
    const page2 = (await s.call('GET', `/api/junctions/${j}/history?limit=3&offset=3`, 'viewer')).json;
    assert.notEqual(page2.items[0].id, all.items[0].id);
    for (const q of ['direction=UP', 'limit=0', 'limit=9999', 'offset=-1', 'from=garbage', 'mode=FAST']) assert.equal((await s.call('GET', `/api/junctions/${j}/history?${q}`, 'viewer')).status, 400, q);
    assert.equal((await s.call('GET', `/api/junctions/${j}/history?q=${encodeURIComponent("'; DROP TABLE audit_events; --")}`, 'viewer')).status, 200);
    assert.ok(s.app.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get());
  } finally { await s.close(); }
});

test('errors never leak internals; security headers and correlation id are always present', async () => {
  const s = await startServer();
  try {
    const r = await s.call('GET', '/api/junctions/does-not-exist/state', 'viewer', undefined, { 'x-correlation-id': 'my-trace-1' });
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('x-correlation-id'), 'my-trace-1');
    assert.equal(r.json.correlation_id, 'my-trace-1');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.ok(r.headers.get('content-security-policy'));
    assert.ok(!/at .*\.ts|node:internal|SQLITE/.test(r.text));
    assert.equal((await s.call('GET', '/api/nothing-here', 'viewer')).status, 404);
    assert.equal((await s.call('DELETE', '/api/junctions', 'admin')).status, 405);
  } finally { await s.close(); }
});

test('CORS: only allow-listed origins receive CORS headers', async () => {
  const s = await startServer({ corsOrigins: ['https://console.example'] });
  try {
    const ok = await fetch(`${s.base}/api/health`, { headers: { origin: 'https://console.example' } });
    const no = await fetch(`${s.base}/api/health`, { headers: { origin: 'https://evil.example' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://console.example');
    assert.equal(no.headers.get('access-control-allow-origin'), null);
  } finally { await s.close(); }
});

test('rate limiting: login attempts are limited', async () => {
  const s = await startServer({ rateLimit: { enabled: true, login: 3, command: 1000, telemetry: 1000 } });
  try {
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await s.call('POST', '/api/auth/login', null, { username: 'admin', password: 'nope-nope-nope' })).status);
    assert.deepEqual(codes.slice(3), [429, 429]);
  } finally { await s.close(); }
});

test('SSE: clients get an update event on connect and again when state changes (no reload needed)', async () => {
  const s = await startServer();
  try {
    const j = (await s.call('POST', '/api/junctions', 'admin', { code: 'JE', name: 'E' })).json.junction.code as string;
    const ctl = new AbortController();
    const res = await fetch(`${s.base}/api/junctions/${j}/stream`, { headers: { authorization: `Bearer ${s.tokens.viewer}` }, signal: ctl.signal });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const events: string[] = [];
    const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; events.push(...dec.decode(value).split('\n\n').filter((x) => x.includes('event: update'))); } } catch { /* aborted */ } })();
    await new Promise((r) => setTimeout(r, 200));
    const first = events.length;
    assert.ok(first >= 1);
    await s.call('POST', '/api/telemetry/events', 'operator', telemetry(j));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(events.length > first, 'second update pushed after the change');
    ctl.abort();
    await pump;
    assert.equal((await fetch(`${s.base}/api/junctions/${j}/stream`)).status, 401);
  } finally { await s.close(); }
});

test('OpenAPI document covers every required endpoint', async () => {
  const s = await startServer();
  try {
    const spec = (await s.call('GET', '/api/openapi.json', null)).json;
    const need: [string, string][] = [
      ['/api/telemetry/events', 'post'], ['/api/junctions', 'post'], ['/api/junctions', 'get'], ['/api/junctions/{id}', 'get'], ['/api/junctions/{id}/state', 'get'],
      ['/api/junctions/{id}/queues', 'get'], ['/api/junctions/{id}/commands', 'post'], ['/api/controller/ack', 'post'], ['/api/junctions/{id}/history', 'get'], ['/api/junctions/{id}/stream', 'get'],
    ];
    for (const [p, m] of need) assert.ok(spec.paths[p]?.[m], `${m.toUpperCase()} ${p}`);
    assert.equal((await s.call('GET', '/api/docs', null)).status, 200);
  } finally { await s.close(); }
});
