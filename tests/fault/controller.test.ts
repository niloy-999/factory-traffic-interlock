import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, audit, ev, makeJunction, META, toGreen } from '../integration/helpers.ts';
import type { Ctx } from '../integration/helpers.ts';

const manual = { controller_sim: { behavior: 'MANUAL', ack_delay_ms: 0 } };
const ack = (c: Ctx, over: Record<string, unknown> = {}) => c.app.controllerEvent({ junction_id: c.id, result: 'ACK', ...over } as never, META);
const lastCmd = (c: Ctx) => c.app.controllerView(c.id).commands[0]!;

test('MANUAL controller: command is SENT but actual stays unknown until an ACK arrives (desired != actual)', async () => {
  const c = await makeJunction('F1', manual);
  await advance(c, 1000);
  let s = c.app.stateView(c.id);
  assert.equal(lastCmd(c).status, 'SENT');
  assert.equal(s.actual_known, false);
  assert.equal(s.actual_state, null, 'UI must not be told an unconfirmed state');
  assert.equal(s.phase.awaiting_controller_confirmation, true);
  const r = ack(c);
  assert.equal(r.accepted, true);
  s = c.app.stateView(c.id);
  assert.deepEqual([s.actual_known, s.mode, s.diverged], [true, 'AUTOMATIC', false]);
});

test('NACK -> DEGRADED/FAIL_SAFE, actual unknown, intents inhibited, then reconciliation recovers', async () => {
  const c = await makeJunction('F2', manual);
  await advance(c, 500);
  const r = ack(c, { result: 'NACK' });
  assert.equal(r.code, 'NACKED');
  let s = c.app.stateView(c.id);
  assert.deepEqual([s.mode, s.degraded.reason, s.actual_known], ['DEGRADED', 'COMMAND_NACKED', false]);
  const rej = c.app.submitCommand(c.id, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, META);
  assert.deepEqual([rej.accepted, rej.code], [false, 'JUNCTION_DEGRADED']);
  // reconcile: new command; controller ACKs it -> recovered
  const rc = c.app.submitCommand(c.id, { type: 'RECONCILE_CONTROLLER' }, META);
  assert.equal(rc.accepted, true);
  await advance(c, 100);
  assert.equal(lastCmd(c).kind, 'RECONCILE');
  ack(c);
  s = c.app.stateView(c.id);
  assert.equal(s.mode, 'AUTOMATIC');
  assert.equal(audit(c, 'RECOVERED').length, 1);
});

test('timeout -> DEGRADED; a late ACK after the timeout is rejected and does not restore the obsolete command', async () => {
  const c = await makeJunction('F3', manual);
  await advance(c, 1000);
  const timedOut = lastCmd(c);
  await advance(c, 3000);
  let s = c.app.stateView(c.id);
  assert.deepEqual([s.mode, s.degraded.reason, lastCmd(c).status], ['DEGRADED', 'COMMAND_TIMEOUT', 'TIMED_OUT']);
  const late = ack(c, { command_id: timedOut.command_id });
  assert.deepEqual([late.accepted, late.code], [false, 'LATE_ACK_AFTER_TIMEOUT']);
  s = c.app.stateView(c.id);
  assert.deepEqual([s.mode, s.actual_known], ['DEGRADED', false]);
  assert.ok(audit(c, 'CONTROLLER_ACK').some((a) => a.outcome === 'REJECTED'));
});

test('stale ACK for a superseded command never overwrites newer state', async () => {
  const c = await makeJunction('F4', { ...manual, min_green_ms: 0 });
  await advance(c, 200);
  ack(c); // ALL_RED confirmed
  await advance(c, 2000); // GREEN NS commanded (cmd #2) and left unacknowledged
  const green = lastCmd(c);
  assert.equal(green.stage, 'GREEN');
  ev(c, { vehicle_id: 'AMB', vehicle_type: 'EMERGENCY', direction: 'EAST' }); // -> YELLOW (cmd #3 supersedes #2)
  assert.equal(c.app.controllerView(c.id).commands.find((x) => x.command_id === green.command_id)!.status, 'SUPERSEDED');
  const before = c.app.stateView(c.id);
  const r = ack(c, { command_id: green.command_id });
  assert.deepEqual([r.accepted, r.code], [false, 'STALE_ACK']);
  const after = c.app.stateView(c.id);
  assert.deepEqual(after.actual_state, before.actual_state);
  assert.equal(after.version, before.version, 'no state change at all');
});

test('duplicate ACK is rejected idempotently; unknown command id is rejected', async () => {
  const c = await makeJunction('F5', manual);
  await advance(c, 200);
  const first = lastCmd(c);
  assert.equal(ack(c).accepted, true);
  assert.equal(ack(c, { command_id: first.command_id }).code, 'DUPLICATE_ACK');
  assert.equal(ack(c, { command_id: 'does-not-exist' }).code, 'UNKNOWN_COMMAND');
});

test('divergence: controller reports a different state -> DEGRADED + diverged flag; unsafe report is flagged', async () => {
  const c = await makeJunction('F6', manual);
  await advance(c, 200);
  ack(c, { reported_signals: { NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' } });
  let s = c.app.stateView(c.id);
  assert.deepEqual([s.mode, s.degraded.reason, s.diverged, s.actual_known], ['DEGRADED', 'ACTUAL_DIVERGED', true, true]);
  assert.deepEqual(s.actual_state, { NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' });
  const d = await makeJunction('F6b', manual);
  await advance(d, 200);
  ack(d, { reported_signals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'GREEN' } });
  s = d.app.stateView(d.id);
  assert.equal(s.degraded.reason, 'CONTROLLER_REPORTED_UNSAFE_STATE');
});

test('delayed ACK within the timeout is applied when it arrives; before that actual is unknown', async () => {
  const c = await makeJunction('F7', manual);
  await advance(c, 200);
  const r = ack(c, { delay_ms: 1500 });
  assert.deepEqual([r.accepted, r.scheduled], [true, true]);
  await advance(c, 1000);
  assert.equal(c.app.stateView(c.id).actual_known, false);
  await advance(c, 600);
  const s = c.app.stateView(c.id);
  assert.deepEqual([s.actual_known, s.mode], [true, 'AUTOMATIC']);
});

test('delayed ACK that arrives AFTER the timeout is rejected (no silent restore)', async () => {
  const c = await makeJunction('F8', manual);
  await advance(c, 200);
  ack(c, { delay_ms: 6000 });
  await advance(c, 7000);
  const s = c.app.stateView(c.id);
  assert.deepEqual([s.mode, s.actual_known], ['DEGRADED', false]);
  assert.ok(c.app.controllerView(c.id).acks.some((a) => a.reason === 'LATE_ACK_AFTER_TIMEOUT' && !a.accepted));
});

test('AUTO_ACK with ack_delay_ms: actual lags desired by the delay', async () => {
  const c = await makeJunction('F9', { controller_sim: { behavior: 'AUTO_ACK', ack_delay_ms: 800 } });
  await advance(c, 400);
  assert.equal(c.app.stateView(c.id).actual_known, false);
  await advance(c, 600);
  assert.equal(c.app.stateView(c.id).actual_known, true);
});

test('AUTO_NACK and SILENT controllers degrade the junction', async () => {
  const n = await makeJunction('F10', { controller_sim: { behavior: 'AUTO_NACK', ack_delay_ms: 0 } });
  await advance(n, 100);
  assert.equal(n.app.stateView(n.id).degraded.reason, 'COMMAND_NACKED');
  const s = await makeJunction('F11', { controller_sim: { behavior: 'SILENT', ack_delay_ms: 0 } });
  await advance(s, 3500);
  assert.equal(s.app.stateView(s.id).degraded.reason, 'COMMAND_TIMEOUT');
});

test('controller OFFLINE during GREEN: FAIL_SAFE clears legally to ALL_RED; ONLINE + reconcile recovers', async () => {
  const c = await makeJunction('F12', { min_green_ms: 0 });
  await toGreen(c);
  const off = c.app.controllerEvent({ junction_id: c.id, result: 'OFFLINE' }, META);
  assert.equal(off.accepted, true);
  let s = c.app.stateView(c.id);
  assert.deepEqual([s.mode, s.degraded.reason, s.controller.status, s.actual_known], ['DEGRADED', 'CONTROLLER_OFFLINE', 'OFFLINE', false]);
  assert.equal(s.phase.stage, 'YELLOW', 'fail-safe still goes GREEN -> YELLOW first');
  await advance(c, 5000);
  s = c.app.stateView(c.id);
  assert.equal(s.phase.stage, 'ALL_RED');
  assert.equal(s.phase.target, null);
  assert.equal(c.app.submitCommand(c.id, { type: 'RECONCILE_CONTROLLER' }, META).code, 'CONTROLLER_OFFLINE');
  assert.equal(c.app.controllerEvent({ junction_id: c.id, result: 'ACK' }, META).accepted, false);
  assert.equal(c.app.controllerEvent({ junction_id: c.id, result: 'OFFLINE' }, META).code, 'ALREADY_OFFLINE');
  c.app.controllerEvent({ junction_id: c.id, result: 'ONLINE' }, META);
  await advance(c, 500);
  s = c.app.stateView(c.id);
  assert.equal(s.mode, 'AUTOMATIC');
  assert.equal(s.controller.status, 'ONLINE');
  assert.deepEqual(s.actual_state, s.desired_state);
});

test('emergency arriving while the controller is OFFLINE is queued but does not bypass DEGRADED', async () => {
  const c = await makeJunction('F13', { min_green_ms: 0 });
  await toGreen(c);
  c.app.controllerEvent({ junction_id: c.id, result: 'OFFLINE' }, META);
  await advance(c, 8000);
  ev(c, { vehicle_id: 'AMB', vehicle_type: 'EMERGENCY', direction: 'EAST' });
  await advance(c, 10_000);
  const s = c.app.stateView(c.id);
  assert.deepEqual([s.mode, s.phase.stage], ['DEGRADED', 'ALL_RED']);
  assert.equal(c.app.queuesView(c.id).total, 1, 'vehicle remains queued');
  c.app.controllerEvent({ junction_id: c.id, result: 'ONLINE' }, META);
  await advance(c, 12_000);
  const e = c.app.stateView(c.id);
  assert.deepEqual([e.mode, e.phase.stage, e.phase.group], ['EMERGENCY', 'GREEN', 'EAST_WEST']);
});

test('duplicate outbox delivery has no second effect', async () => {
  const c = await makeJunction('F14', manual);
  await advance(c, 200);
  c.app.controllerEvent({ junction_id: c.id, result: 'ACK', delay_ms: 100 }, META);
  const row = c.app.db.prepare("SELECT * FROM outbox_events WHERE kind = 'SIM_ACK'").get() as Record<string, unknown>;
  c.app.db.prepare("INSERT INTO outbox_events (junction_id, kind, payload_json, created_at, available_at) VALUES (?, 'SIM_ACK', ?, ?, ?)").run(row.junction_id as string, row.payload_json as string, row.created_at as number, row.available_at as number);
  await advance(c, 300);
  const acks = c.app.controllerView(c.id).acks;
  assert.equal(acks.filter((a) => a.accepted).length, 1);
  assert.ok(acks.some((a) => a.reason === 'DUPLICATE_ACK'));
});

test('worker crash after claim: lease prevents double processing, then the row is re-claimed once', async () => {
  const c = await makeJunction('F15', { ...manual, ack_timeout_ms: 600_000 });
  // a "dead" worker claimed the send but never finished
  c.app.db.prepare("UPDATE outbox_events SET claimed_by = 'dead-worker', lease_until = ?, attempts = 1 WHERE kind = 'CONTROLLER_SEND'").run(c.clock.now() + 30_000);
  await advance(c, 10_000);
  assert.equal(c.adapter.received.size, 0, 'lease still held: nobody else may send');
  await advance(c, 25_000);
  assert.equal(c.adapter.received.size, 1);
  assert.deepEqual([...c.adapter.received.values()], [1]);
  assert.equal(lastCmd(c).status, 'SENT');
});

test('a command that is already SENT is never re-sent after a lease expiry (no blind retry of ambiguous commands)', async () => {
  const c = await makeJunction('F16', { ...manual, ack_timeout_ms: 600_000 });
  await advance(c, 200);
  assert.equal(c.adapter.received.size, 1);
  // simulate: send row re-delivered (e.g. claimed by a crashed worker after the status update)
  c.app.db.prepare("UPDATE outbox_events SET processed_at = NULL, claimed_by = NULL, outcome = NULL WHERE kind = 'CONTROLLER_SEND'").run();
  await advance(c, 200);
  assert.deepEqual([...c.adapter.received.values()], [1]);
  assert.match(String((c.app.db.prepare("SELECT outcome FROM outbox_events WHERE kind = 'CONTROLLER_SEND'").get() as { outcome: string }).outcome), /SKIPPED_SENT/);
});

test('database error during an operation rolls back completely (no partial state)', async () => {
  const c = await makeJunction('F17');
  const before = c.app.stateView(c.id);
  const n0 = c.app.history(c.id, { limit: 1, offset: 0 }).total;
  c.app.db.exec("CREATE TRIGGER boom BEFORE INSERT ON vehicle_queue BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END");
  assert.throws(() => ev(c, { vehicle_id: 'boom' }), /simulated database failure/);
  c.app.db.exec('DROP TRIGGER boom');
  const after = c.app.stateView(c.id);
  assert.equal(after.version, before.version);
  assert.equal(c.app.history(c.id, { limit: 1, offset: 0 }).total, n0, 'audit row rolled back too');
  assert.equal(c.app.db.prepare("SELECT COUNT(*) AS n FROM telemetry_events").get()!.n, 0, 'telemetry row rolled back; the same event can be retried');
  assert.equal(ev(c, { vehicle_id: 'boom' }).outcome, 'ACCEPTED');
});

test('database outage (read-only / unavailable): operations fail cleanly, nothing is half-applied, service recovers when the database returns', async () => {
  const c = await makeJunction('F18');
  await toGreen(c);
  const before = c.app.stateView(c.id);
  const auditBefore = c.app.history(c.id, { limit: 1, offset: 0 }).total;
  c.app.db.exec('PRAGMA query_only = ON'); // writes now fail like a read-only / failing disk
  assert.throws(() => ev(c, { vehicle_id: 'during-outage' }), /readonly|read-only|query_only/i);
  assert.throws(() => c.app.submitCommand(c.id, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, META), /readonly|read-only|query_only/i);
  await assert.doesNotReject(() => c.app.runOnce().catch((e) => { if (!/readonly|read-only|query_only/i.test(String(e.message))) throw e; }));
  c.app.db.exec('PRAGMA query_only = OFF');
  const mid = c.app.stateView(c.id);
  assert.equal(mid.version, before.version, 'state untouched by failed writes');
  assert.equal(c.app.history(c.id, { limit: 1, offset: 0 }).total, auditBefore);
  assert.equal(c.app.queuesView(c.id).total, 0);
  assert.equal(ev(c, { vehicle_id: 'after-outage' }).outcome, 'ACCEPTED', 'the same event is accepted once the database is back');
});
