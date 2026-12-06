import test from 'node:test';
import assert from 'node:assert/strict';
import { signalViolations } from '../../src/domain/index.ts';
import { SystemClock } from '../../src/infra/clock.ts';
import { App } from '../../src/app/service.ts';
import { makeApp, META, tmpDbPath } from '../integration/helpers.ts';
import { runThreads, split } from './helpers.ts';

const THREADS = 8;
const tel = (junction_id: string, i: number, over: Record<string, unknown> = {}) => ({
  kind: 'telemetry', input: { event_id: `ev-${i}`, junction_id, vehicle_id: `V${i}`, vehicle_type: 'FORKLIFT', event_type: 'VEHICLE_ARRIVED', direction: (['NORTH', 'SOUTH', 'EAST', 'WEST'] as const)[i % 4], sequence_no: 1, timestamp: new Date().toISOString(), ...over },
});

function setup(code = 'C1', config: Record<string, unknown> = {}) {
  const path = tmpDbPath();
  const { app } = makeApp(path, new SystemClock());
  const id = app.createJunction({ code, name: code, config }, META).junction.id;
  return { app, id, path };
}
const count = (app: App, sql: string, ...a: any[]) => (app.db.prepare(sql).get(...a) as { n: number }).n;

test('100 simultaneous unique arrivals from 8 threads: each applied exactly once, counts exact', async () => {
  const { app, id, path } = setup();
  const jobs = Array.from({ length: 100 }, (_, i) => tel(id, i));
  const out = await runThreads(path, split(jobs, THREADS));
  const results = out.flatMap((o) => o.results);
  assert.equal(results.length, 100);
  assert.deepEqual(results.filter((r) => r.error), []);
  assert.equal(results.filter((r) => r.outcome === 'ACCEPTED' && !r.duplicate).length, 100);
  const q = app.queuesView(id);
  assert.equal(q.total, 100);
  assert.deepEqual(q.counts, { NORTH: 25, SOUTH: 25, EAST: 25, WEST: 25 });
  assert.equal(count(app, 'SELECT COUNT(*) AS n FROM telemetry_events'), 100);
  assert.equal(count(app, "SELECT COUNT(*) AS n FROM audit_events WHERE type = 'TELEMETRY_ARRIVED'"), 100);
  // versions handed out are unique: the junction row was serialized
  const versions = results.map((r) => r.junction_version as number);
  assert.equal(new Set(versions).size, 100);
});

test('100 simultaneous copies of ONE event id: exactly one logical effect', async () => {
  const { app, id, path } = setup();
  const jobs = Array.from({ length: 100 }, () => tel(id, 7, { event_id: 'same-event' }));
  const out = await runThreads(path, split(jobs, THREADS));
  const results = out.flatMap((o) => o.results);
  assert.deepEqual(results.filter((r) => r.error), []);
  assert.equal(results.filter((r) => r.duplicate === false).length, 1);
  assert.equal(results.filter((r) => r.duplicate === true).length, 99);
  assert.equal(app.queuesView(id).total, 1);
  assert.equal(count(app, "SELECT COUNT(*) AS n FROM telemetry_events WHERE event_id = 'same-event'"), 1);
  assert.equal(count(app, "SELECT COUNT(*) AS n FROM audit_events WHERE type = 'TELEMETRY_ARRIVED'"), 1);
});

test('concurrent arrival + clearance of the same vehicle, in every interleaving, never leaves a queued ghost or a negative count', async () => {
  const { app, id, path } = setup();
  const N = 40;
  const lists: any[][] = Array.from({ length: THREADS }, () => []);
  for (let v = 0; v < N; v++) {
    const arrive = tel(id, v, { event_id: `a-${v}`, vehicle_id: `X${v}`, sequence_no: 1 });
    const clear = tel(id, v, { event_id: `c-${v}`, vehicle_id: `X${v}`, sequence_no: 2, event_type: 'VEHICLE_CLEARED' });
    // different threads, random placement => both orders occur
    const a = Math.floor(Math.random() * THREADS);
    const b = (a + 1 + Math.floor(Math.random() * (THREADS - 1))) % THREADS;
    lists[a]!.push(arrive);
    lists[b]!.push(clear);
  }
  const out = await runThreads(path, lists);
  const results = out.flatMap((o) => o.results);
  assert.deepEqual(results.filter((r) => r.error), []);
  assert.equal(app.queuesView(id).total, 0, 'highest-sequence-wins: every vehicle ends cleared');
  const wm = count(app, 'SELECT COUNT(*) AS n FROM vehicle_sequences WHERE last_seq = 2');
  assert.equal(wm, N);
  for (const row of app.db.prepare('SELECT direction, COUNT(*) AS n FROM vehicle_queue GROUP BY direction').all()) assert.fail(`unexpected queue row ${JSON.stringify(row)}`);
});

test('simultaneous emergency / manual / controller failure: arbitration is deterministic and never produces an illegal phase', async () => {
  for (let trial = 0; trial < 12; trial++) {
    const { app, id, path } = setup(`R${trial}`, { min_green_ms: 0, controller_sim: { behavior: 'AUTO_ACK', ack_delay_ms: 0 } });
    await app.runUntilIdle();
    // get to a settled GREEN using real time is slow; instead just run the race from ALL_RED/early state
    const jobs = [
      [tel(id, 1, { vehicle_id: 'AMB', vehicle_type: 'EMERGENCY', direction: 'EAST' })],
      [{ kind: 'command', junction: id, input: { type: 'MANUAL_GREEN_REQUEST', group: 'NORTH_SOUTH' } }],
      [{ kind: 'command', junction: id, input: { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' } }],
      [{ kind: 'ctrl', input: { junction_id: id, result: trial % 2 ? 'NACK' : 'OFFLINE' } }],
      [tel(id, 2, { vehicle_id: 'T2', direction: 'NORTH' })],
    ];
    const out = await runThreads(path, jobs);
    const results = out.flatMap((o) => o.results);
    assert.deepEqual(results.filter((r) => r.error), [], `trial ${trial}`);
    const s = app.stateView(id);
    assert.deepEqual(signalViolations(s.desired_state), []);
    if (s.actual_state) assert.deepEqual(signalViolations(s.actual_state), []);
    assert.ok(['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'].includes(s.mode));
    // if the controller failure was accepted, the junction must be in DEGRADED (it inhibits everything else)
    if (app.controllerView(id).status === 'OFFLINE') assert.equal(s.mode, 'DEGRADED');
    // every persisted stage change obeyed the legal-transition guard (writeState would have thrown otherwise)
    assert.equal(count(app, "SELECT COUNT(*) AS n FROM junction_state WHERE json_extract(desired_json,'$.NORTH') <> 'RED' AND json_extract(desired_json,'$.EAST') <> 'RED'"), 0);
    assert.equal(app.queuesView(id).total, 2);
  }
});

test('junctions A and B in parallel: no cross-junction contamination', async () => {
  const { app, id: a, path } = setup('PA');
  const b = app.createJunction({ code: 'PB', name: 'PB' }, META).junction.id;
  const jobs = [
    ...Array.from({ length: 60 }, (_, i) => tel(a, i, { event_id: `a-${i}`, direction: 'NORTH' })),
    ...Array.from({ length: 40 }, (_, i) => tel(b, i, { event_id: `b-${i}`, direction: 'EAST' })),
  ];
  // interleave so both junctions are hit from every thread
  const shuffled = jobs.map((j, i) => ({ j, k: (i * 7919) % jobs.length })).sort((x, y) => x.k - y.k).map((x) => x.j);
  const out = await runThreads(path, split(shuffled, THREADS));
  assert.deepEqual(out.flatMap((o) => o.results).filter((r) => r.error), []);
  assert.deepEqual(app.queuesView(a).counts, { NORTH: 60, SOUTH: 0, EAST: 0, WEST: 0 });
  assert.deepEqual(app.queuesView(b).counts, { NORTH: 0, SOUTH: 0, EAST: 40, WEST: 0 });
  assert.equal(count(app, 'SELECT COUNT(*) AS n FROM audit_events WHERE junction_id = ? AND direction = ?', a, 'EAST'), 0);
});

test('several workers (threads, separate connections) competing for the same outbox: each command is sent exactly once', async () => {
  const path = tmpDbPath();
  const { app } = makeApp(path, new SystemClock());
  // every createJunction enqueues a CONTROLLER_SEND row; these pile up because nobody drains them yet
  for (let i = 0; i < 30; i++) app.createJunction({ code: `W${i}`, name: `W${i}`, config: { controller_sim: { behavior: 'MANUAL', ack_delay_ms: 0 } } }, META);
  assert.equal(count(app, "SELECT COUNT(*) AS n FROM outbox_events WHERE processed_at IS NULL"), 30);
  const out = await runThreads(path, Array.from({ length: 6 }, () => [{ kind: 'drain' }]));
  const sentLists = out.flatMap((o) => o.sent);
  assert.equal(sentLists.length, 30, 'all 30 commands reached the controller');
  assert.ok(sentLists.every(([, n]) => n === 1), 'no thread sent one twice');
  assert.equal(new Set(sentLists.map(([cid]) => cid)).size, 30, 'no command was sent by two different workers');
  assert.equal(count(app, 'SELECT COUNT(*) AS n FROM outbox_events WHERE attempts <> 1'), 0, 'every row claimed exactly once');
  assert.equal(count(app, "SELECT COUNT(*) AS n FROM controller_commands WHERE status = 'SENT'"), 30);
  assert.equal(count(app, "SELECT COUNT(*) AS n FROM outbox_events WHERE processed_at IS NULL"), 0);
});

test('same-instant operator commands are serialized: the last accepted manual request wins, all recorded', async () => {
  const { app, id, path } = setup('M1', { min_green_ms: 0 });
  const jobs = Array.from({ length: 20 }, (_, i) => [{ kind: 'command', junction: id, input: { type: 'MANUAL_GREEN_REQUEST', group: i % 2 ? 'NORTH_SOUTH' : 'EAST_WEST', command_id: `cmd-${i}` } }]);
  const out = await runThreads(path, jobs);
  assert.deepEqual(out.flatMap((o) => o.results).filter((r) => r.error), []);
  assert.equal(count(app, 'SELECT COUNT(*) AS n FROM operator_commands'), 20);
  const last = app.db.prepare("SELECT params_json FROM operator_commands WHERE status = 'ACCEPTED' ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { params_json: string };
  assert.equal(app.stateView(id).manual!.group, JSON.parse(last.params_json).group);
});
