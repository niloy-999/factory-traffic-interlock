import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, audit, ev, makeJunction, META, toGreen } from './helpers.ts';
import { signalViolations } from '../../src/domain/index.ts';

test('junctions are created dynamically (nothing hardcoded) and start safely in ALL_RED', async () => {
  const a = await makeJunction('JCT-A');
  const s = a.app.stateView(a.id);
  assert.equal(s.mode, 'AUTOMATIC');
  assert.equal(s.phase.stage, 'ALL_RED');
  assert.deepEqual(s.desired_state, { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
  assert.equal(s.actual_known, false, 'actual is unknown until the controller confirms');
  assert.equal(s.actual_state, null);
  // a second junction in the same database
  const b = a.app.createJunction({ code: 'JCT-B', name: 'Bay B' }, META);
  assert.equal(a.app.listJunctions().length, 2);
  assert.notEqual(b.junction.id, a.id);
  assert.throws(() => a.app.createJunction({ code: 'JCT-B', name: 'dup' }, META), (e: { code: string }) => e.code === 'JUNCTION_CODE_EXISTS');
  assert.throws(() => a.app.createJunction({ code: 'X', name: 'bad', config: { yellow_ms: 1000 } }, META), (e: { code: string }) => e.code === 'VALIDATION_ERROR');
});

test('actual state changes only after the controller ACK; mandatory durations are honoured on the real timeline', async () => {
  const c = await makeJunction('JCT-T', { min_green_ms: 0 });
  await advance(c, 0);
  let s = c.app.stateView(c.id);
  assert.equal(s.actual_known, true);
  assert.deepEqual(s.actual_state, s.desired_state);
  await advance(c, 2000);
  s = c.app.stateView(c.id);
  assert.equal(s.phase.stage, 'GREEN');
  assert.deepEqual(s.actual_state, { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' });
  // traffic on the other axis -> clearance sequence; record when each stage was entered
  ev(c, { direction: 'EAST' });
  const seen: { t: number; stage: string }[] = [];
  let last = 'GREEN';
  const t0 = c.clock.now();
  for (let i = 0; i < 120; i++) {
    await advance(c, 250);
    const st = c.app.stateView(c.id);
    assert.deepEqual(signalViolations(st.desired_state), []);
    if (st.actual_state) assert.deepEqual(signalViolations(st.actual_state), []);
    const key = `${st.phase.stage}:${st.phase.group ?? ''}`;
    if (key !== last) { seen.push({ t: c.clock.now() - t0, stage: key }); last = key; }
  }
  assert.deepEqual(seen.map((x) => x.stage), ['YELLOW:NORTH_SOUTH', 'ALL_RED:', 'GREEN:EAST_WEST']);
  // exact timeline from the audit trail (desired plan) ...
  const changes = audit(c, 'STAGE_CHANGED').slice().reverse().filter((x) => x.timestamp >= new Date(t0).toISOString());
  const at = (stage: string) => Date.parse(changes.filter((x) => (x.after as { stage: string }).stage === stage).at(-1)!.timestamp);
  assert.ok(at('ALL_RED') - at('YELLOW') >= 5000, `desired YELLOW lasted ${at('ALL_RED') - at('YELLOW')}ms`);
  assert.ok(at('GREEN') - at('ALL_RED') >= 2000, `desired ALL_RED lasted ${at('GREEN') - at('ALL_RED')}ms`);
  // ... and from the controller's confirmations (what the *actual* lights did): ACK(YELLOW) -> ACK(ALL_RED) -> ACK(GREEN)
  const cmds = c.app.controllerView(c.id).commands.filter((x) => x.status === 'ACKNOWLEDGED' && Date.parse(x.resolved_at!) >= t0).reverse();
  const ack = (stage: string) => Date.parse(cmds.filter((x) => x.stage === stage).at(-1)!.resolved_at!);
  assert.ok(ack('ALL_RED') - ack('YELLOW') >= 5000, `actual YELLOW lasted ${ack('ALL_RED') - ack('YELLOW')}ms`);
  assert.ok(ack('GREEN') - ack('ALL_RED') >= 2000, `actual ALL_RED lasted ${ack('GREEN') - ack('ALL_RED')}ms`);
});

test('telemetry: accepted, duplicate (idempotent), stale, gap, no-op and event-id reuse', async () => {
  const c = await makeJunction('JCT-T');
  const r1 = ev(c, { event_id: 'E1', vehicle_id: 'T1', sequence_no: 1 });
  assert.deepEqual([r1.outcome, r1.duplicate, r1.queue_counts.NORTH], ['ACCEPTED', false, 1]);
  const dup = ev(c, { event_id: 'E1', vehicle_id: 'T1', sequence_no: 1 });
  assert.deepEqual([dup.outcome, dup.duplicate, dup.queue_counts.NORTH], ['ACCEPTED', true, 1]);
  assert.equal(r1.junction_version, dup.junction_version, 'duplicate has no side effects');
  assert.throws(() => ev(c, { event_id: 'E1', vehicle_id: 'OTHER', sequence_no: 1 }), (e: { code: string }) => e.code === 'EVENT_ID_CONFLICT');
  const noop = ev(c, { event_id: 'E2', vehicle_id: 'T1', sequence_no: 2 });
  assert.deepEqual([noop.outcome, noop.reason, noop.queue_counts.NORTH], ['NO_OP', 'ALREADY_QUEUED', 1]);
  const stale = ev(c, { event_id: 'E3', vehicle_id: 'T1', sequence_no: 2, event_type: 'VEHICLE_CLEARED' });
  assert.deepEqual([stale.outcome, stale.reason], ['STALE', 'STALE_SEQUENCE']);
  const gap = ev(c, { event_id: 'E4', vehicle_id: 'T1', sequence_no: 9, event_type: 'VEHICLE_CLEARED' });
  assert.deepEqual([gap.outcome, gap.gap, gap.queue_counts.NORTH], ['ACCEPTED', { expected: 3, received: 9 }, 0]);
  const neg = ev(c, { event_id: 'E5', vehicle_id: 'T1', sequence_no: 10, event_type: 'VEHICLE_CLEARED' });
  assert.deepEqual([neg.outcome, neg.reason, neg.queue_counts.NORTH], ['NO_OP', 'NOT_QUEUED', 0]);
  const unknown = ev(c, { event_id: 'E6', vehicle_id: 'NEVER', sequence_no: 1, event_type: 'VEHICLE_CLEARED' });
  assert.deepEqual([unknown.outcome, unknown.queue_counts.NORTH], ['NO_OP', 0]);
  assert.throws(() => ev(c, { junction_id: 'nope' }), (e: { status: number }) => e.status === 404);
});

test('out-of-order CLEARED(2) then ARRIVED(1): vehicle never ends up queued', async () => {
  const c = await makeJunction('JCT-T');
  ev(c, { vehicle_id: 'X', sequence_no: 2, event_type: 'VEHICLE_CLEARED' });
  const late = ev(c, { vehicle_id: 'X', sequence_no: 1, event_type: 'VEHICLE_ARRIVED' });
  assert.equal(late.outcome, 'STALE');
  assert.equal(c.app.queuesView(c.id).total, 0);
});

test('manual green request and return to automatic go through the safe sequence; commands are idempotent and audited', async () => {
  const c = await makeJunction('JCT-T', { min_green_ms: 0 });
  await toGreen(c);
  const r = c.app.submitCommand(c.id, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST', command_id: 'cmd-1' }, META);
  assert.deepEqual([r.accepted, r.code, r.state.mode], [true, 'MANUAL_SET', 'MANUAL']);
  assert.equal(r.state.phase.stage, 'YELLOW', 'intent is accepted, signals still go through YELLOW first');
  assert.deepEqual(r.state.desired_state.NORTH, 'YELLOW');
  const dup = c.app.submitCommand(c.id, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST', command_id: 'cmd-1' }, META);
  assert.deepEqual([dup.duplicate, dup.accepted], [true, true]);
  await advance(c, 9000);
  assert.equal(c.app.stateView(c.id).phase.group, 'EAST_WEST');
  const back = c.app.submitCommand(c.id, { type: 'RETURN_TO_AUTOMATIC' }, META);
  assert.equal(back.state.mode, 'AUTOMATIC');
  assert.equal(audit(c, 'COMMAND_ACCEPTED').length, 2);
  assert.throws(() => c.app.submitCommand(c.id, { type: 'RETURN_TO_AUTOMATIC', command_id: 'cmd-1' }, META), (e: { code: string }) => e.code === 'COMMAND_ID_CONFLICT');
});

test('manual override expires (configurable) and requests a safe return to automatic', async () => {
  const c = await makeJunction('JCT-T', { min_green_ms: 0, manual_expiry_ms: 20_000 });
  await toGreen(c);
  c.app.submitCommand(c.id, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, META);
  await advance(c, 10_000);
  assert.equal(c.app.stateView(c.id).mode, 'MANUAL');
  ev(c, { direction: 'NORTH' });
  await advance(c, 12_000);
  assert.ok(audit(c, 'MANUAL_EXPIRED').length === 1);
  assert.equal(c.app.stateView(c.id).mode, 'AUTOMATIC');
  await advance(c, 12_000);
  assert.equal(c.app.stateView(c.id).phase.group, 'NORTH_SOUTH', 'scheduler served the waiting NS vehicle after expiry');
});

test('emergency preempts, manual is rejected during emergency, and mode returns afterwards', async () => {
  const c = await makeJunction('JCT-T');
  await toGreen(c);
  ev(c, { vehicle_id: 'AMB', vehicle_type: 'EMERGENCY', direction: 'EAST' });
  let s = c.app.stateView(c.id);
  assert.equal(s.mode, 'EMERGENCY');
  assert.equal(s.phase.stage, 'YELLOW', 'preemption starts with YELLOW, never a direct switch');
  assert.deepEqual(s.emergency, { vehicle_id: 'AMB', direction: 'EAST', group: 'EAST_WEST' });
  const rej = c.app.submitCommand(c.id, { type: 'MANUAL_GREEN_REQUEST', group: 'NORTH_SOUTH' }, META);
  assert.deepEqual([rej.accepted, rej.code], [false, 'EMERGENCY_ACTIVE']);
  await advance(c, 9000);
  s = c.app.stateView(c.id);
  assert.deepEqual([s.phase.stage, s.phase.group], ['GREEN', 'EAST_WEST']);
  assert.deepEqual(s.actual_state, { NORTH: 'RED', SOUTH: 'RED', EAST: 'GREEN', WEST: 'GREEN' });
  ev(c, { vehicle_id: 'AMB', vehicle_type: 'EMERGENCY', direction: 'EAST', event_type: 'VEHICLE_CLEARED', sequence_no: 2 });
  assert.equal(c.app.stateView(c.id).mode, 'AUTOMATIC');
});

test('queues view exposes the scheduler score breakdown', async () => {
  const c = await makeJunction('JCT-T');
  ev(c, { vehicle_id: 'a', vehicle_type: 'TRUCK', direction: 'NORTH' });
  ev(c, { vehicle_id: 'b', vehicle_type: 'FORKLIFT', direction: 'SOUTH' });
  const q = c.app.queuesView(c.id);
  assert.deepEqual(q.counts, { NORTH: 1, SOUTH: 1, EAST: 0, WEST: 0 });
  const ns = (q.scores as Record<string, { count: number; queue: number; priority: number }>).NORTH_SOUTH!;
  assert.equal(ns.count, 2);
  assert.equal(ns.queue, 20);
  assert.equal(ns.priority, 100);
});

test('audit history is filterable and immutable', async () => {
  const c = await makeJunction('JCT-T');
  ev(c, { vehicle_id: 'a', direction: 'EAST' });
  ev(c, { vehicle_id: 'b', direction: 'NORTH' });
  c.app.submitCommand(c.id, { type: 'MANUAL_GREEN_REQUEST', group: 'NORTH_SOUTH' }, META);
  const all = c.app.history(c.id, { limit: 500, offset: 0 });
  assert.ok(all.total >= 6);
  assert.equal(c.app.history(c.id, { direction: 'EAST', limit: 50, offset: 0 }).items.every((i) => i.direction === 'EAST'), true);
  assert.equal(c.app.history(c.id, { type: 'COMMAND_ACCEPTED', limit: 50, offset: 0 }).total, 1);
  assert.equal(c.app.history(c.id, { mode: 'MANUAL', limit: 50, offset: 0 }).items.every((i) => i.mode === 'MANUAL'), true);
  assert.ok(c.app.history(c.id, { q: 'MANUAL_SET', limit: 50, offset: 0 }).total >= 1);
  assert.equal(c.app.history(c.id, { from: c.clock.now() + 10_000, limit: 50, offset: 0 }).total, 0);
  assert.equal(c.app.history(c.id, { limit: 2, offset: 0 }).items.length, 2);
  // immutability enforced by the database itself
  assert.throws(() => c.app.db.exec("UPDATE audit_events SET outcome = 'X'"), /append-only/);
  assert.throws(() => c.app.db.exec('DELETE FROM audit_events'), /append-only/);
});

test('database constraints: conflicting desired signals and negative/zero sequences cannot be persisted', async () => {
  const c = await makeJunction('JCT-T');
  assert.throws(() => c.app.db.prepare("UPDATE junction_state SET desired_json = '{\"NORTH\":\"GREEN\",\"SOUTH\":\"GREEN\",\"EAST\":\"GREEN\",\"WEST\":\"GREEN\"}'").run(), /CHECK constraint/);
  assert.throws(() => c.app.db.prepare("INSERT INTO vehicle_sequences (junction_id, vehicle_id, last_seq, updated_at) VALUES (?, 'x', 0, 0)").run(c.id), /CHECK constraint/);
  assert.throws(() => c.app.db.prepare("INSERT INTO vehicle_queue (junction_id, vehicle_id, vehicle_type, direction, arrived_at, sequence_no, event_id) VALUES (?, 'x', 'TRUCK', 'UP', 0, 1, 'e')").run(c.id), /CHECK constraint/);
  ev(c, { vehicle_id: 'dup', event_id: 'ed1' });
  assert.throws(() => c.app.db.prepare("INSERT INTO vehicle_queue (junction_id, vehicle_id, vehicle_type, direction, arrived_at, sequence_no, event_id) VALUES (?, 'dup', 'TRUCK', 'NORTH', 0, 5, 'e')").run(c.id), /UNIQUE|PRIMARY/);
});

test('configuration: validated, audited, and refused during an active transition', async () => {
  const c = await makeJunction('JCT-T', { min_green_ms: 0 });
  await toGreen(c);
  const upd = c.app.updateConfig(c.id, { weights: { queue: 25 } }, META);
  assert.equal(upd.junction.code, 'JCT-T');
  assert.equal(c.app.getJunction(c.id).config.weights.queue, 25);
  assert.throws(() => c.app.updateConfig(c.id, { yellow_ms: 1000 }, META), (e: { code: string }) => e.code === 'VALIDATION_ERROR');
  assert.equal(audit(c, 'CONFIG_UPDATED').length, 1);
  c.app.submitCommand(c.id, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, META);
  assert.throws(() => c.app.updateConfig(c.id, { yellow_ms: 6000 }, META), (e: { code: string }) => e.code === 'TRANSITION_IN_PROGRESS');
  assert.doesNotThrow(() => c.app.updateConfig(c.id, { controller_sim: { behavior: 'MANUAL' } }, META));
});

test('two junctions are fully independent', async () => {
  const a = await makeJunction('JCT-A');
  a.app.createJunction({ code: 'JCT-B', name: 'B', config: { controller_sim: { behavior: 'AUTO_ACK', ack_delay_ms: 0 } } }, META);
  await advance(a, 2500);
  ev(a, { vehicle_id: 'only-a', direction: 'EAST' });
  const b = a.app.listJunctions().find((x) => x.code === 'JCT-B')!;
  assert.equal(b.queued, 0);
  assert.equal(a.app.listJunctions().find((x) => x.code === 'JCT-A')!.queued, 1);
});
