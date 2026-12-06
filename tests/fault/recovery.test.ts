import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../../src/infra/clock.ts';
import { advance, audit, ev, makeApp, makeJunction, META, toGreen } from '../integration/helpers.ts';
import { signalViolations } from '../../src/domain/index.ts';

test('crash during YELLOW: restart -> DEGRADED, queues preserved, in-flight command UNKNOWN, legal fail-safe, reconcile, resume and serve traffic', async () => {
  const c = await makeJunction('R1', { min_green_ms: 0, controller_sim: { behavior: 'MANUAL', ack_delay_ms: 0 } });
  await advance(c, 200);
  c.app.controllerEvent({ junction_id: c.id, result: 'ACK' }, META);
  await advance(c, 2000);
  c.app.controllerEvent({ junction_id: c.id, result: 'ACK' }, META); // GREEN confirmed
  ev(c, { vehicle_id: 'E1', direction: 'EAST', vehicle_type: 'TRUCK' });
  ev(c, { vehicle_id: 'N1', direction: 'NORTH', vehicle_type: 'EMPLOYEE_VEHICLE' });
  await advance(c, 1000); // YELLOW commanded, unacknowledged, process "crashes" here
  const pre = c.app.stateView(c.id);
  assert.equal(pre.phase.stage, 'YELLOW');
  const inflight = c.app.controllerView(c.id).pending_commands.length;
  assert.equal(inflight, 1);

  // ---- new process on the same database file, 60 s later; controller behaviour now AUTO_ACK
  const clock2 = new FakeClock(c.clock.now() + 60_000);
  const p = makeApp(c.path, clock2);
  p.app.updateConfig(c.id, { controller_sim: { behavior: 'AUTO_ACK', ack_delay_ms: 0 } }, META);
  const report = p.app.recover();
  assert.equal(report[0]!.stage_at_crash, 'YELLOW');
  assert.equal(report[0]!.commands_marked_unknown, 1);
  let s = p.app.stateView(c.id);
  assert.equal(s.mode, 'DEGRADED');
  assert.equal(s.degraded.reason, 'RESTART_RECOVERY');
  assert.equal(s.actual_known, false, 'actual controller state is NOT assumed');
  assert.equal(s.queue_counts.EAST + s.queue_counts.NORTH, 2, 'queues were persisted');
  assert.equal(p.app.controllerView(c.id).commands.some((x) => x.status === 'UNKNOWN'), true);
  assert.ok(audit({ ...c, app: p.app }, 'RECOVERY_STARTED').length === 1);

  // never skips a stage: the persisted YELLOW had long elapsed, so recovery may complete it to ALL_RED (target dropped), never straight to GREEN
  assert.deepEqual([s.phase.stage, s.phase.target], ['ALL_RED', null]);
  const stages: string[] = [`${s.phase.stage}${s.phase.group ?? ''}`];
  for (let i = 0; i < 80; i++) {
    await advance({ app: p.app, clock: clock2 }, 250);
    s = p.app.stateView(c.id);
    assert.deepEqual(signalViolations(s.desired_state), []);
    if (stages.at(-1) !== `${s.phase.stage}${s.phase.group ?? ''}`) stages.push(`${s.phase.stage}${s.phase.group ?? ''}`);
  }
  assert.deepEqual(stages.slice(0, 2), ['ALL_RED', 'GREENEAST_WEST']);
  assert.equal(s.mode === 'DEGRADED', false, 'reconciled and recovered');
  assert.ok(audit({ ...c, app: p.app }, 'RECOVERED').length === 1);
});

test('restart with the controller OFFLINE stays DEGRADED and issues no commands until ONLINE', async () => {
  const c = await makeJunction('R2', { min_green_ms: 0 });
  await toGreen(c);
  c.app.controllerEvent({ junction_id: c.id, result: 'OFFLINE' }, META);
  const clock2 = new FakeClock(c.clock.now() + 1000);
  const p = makeApp(c.path, clock2);
  const rep = p.app.recover();
  assert.equal(rep[0]!.reconcile_issued, false);
  await advance({ app: p.app, clock: clock2 }, 20_000);
  assert.equal(p.app.stateView(c.id).mode, 'DEGRADED');
  p.app.controllerEvent({ junction_id: c.id, result: 'ONLINE' }, META);
  await advance({ app: p.app, clock: clock2 }, 500);
  assert.equal(p.app.stateView(c.id).mode, 'AUTOMATIC');
});

test('restart of a healthy idle junction: recovers automatically and mode/queue/audit persisted', async () => {
  const c = await makeJunction('R3', { min_green_ms: 0 });
  await toGreen(c);
  ev(c, { vehicle_id: 'Q1', direction: 'WEST' });
  const n = c.app.history(c.id, { limit: 1, offset: 0 }).total;
  const clock2 = new FakeClock(c.clock.now() + 500);
  const p = makeApp(c.path, clock2);
  p.app.recover();
  assert.ok(p.app.history(c.id, { limit: 1, offset: 0 }).total > n, 'audit history survived and grew');
  assert.equal(p.app.queuesView(c.id).total, 1);
  await advance({ app: p.app, clock: clock2 }, 30_000);
  const s = p.app.stateView(c.id);
  assert.notEqual(s.mode, 'DEGRADED');
  assert.equal(s.phase.group, 'EAST_WEST');
});
