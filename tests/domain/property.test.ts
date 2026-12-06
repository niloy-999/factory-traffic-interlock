import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOperatorCommand, assertLegalStageChange, assertLegalTransition, decideTelemetry, degrade, directionCounts, evaluate, signalViolations, signalsForPhase, DIRECTIONS, VEHICLE_TYPES,
} from '../../src/domain/index.ts';
import type { EngineState, QueueEntry, Direction, VehicleType } from '../../src/domain/index.ts';
import { freshState, timerCfg, confirmCfg } from './helpers.ts';

/** Small deterministic PRNG (mulberry32) so failures are reproducible from the seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function simulate(seed: number, cfg = timerCfg) {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  let now = 0;
  let state: EngineState = freshState(0, cfg);
  const queue = new Map<string, QueueEntry>();
  const watermark = new Map<string, number>();
  let lastCmd = 0;

  for (let i = 0; i < 400; i++) {
    now += Math.floor(r() * 4000) + 100;
    const roll = r();
    if (roll < 0.35) {
      // telemetry (random type/direction/sequence, including stale, gaps, duplicates and mismatches)
      const vid = `V${Math.floor(r() * 6)}`;
      const type: VehicleType = r() < 0.1 ? 'EMERGENCY' : pick(VEHICLE_TYPES);
      const dir: Direction = pick(DIRECTIONS);
      const wm = watermark.get(vid) ?? 0;
      const seq = Math.max(1, wm + Math.floor(r() * 5) - 1);
      const evType = r() < 0.55 ? 'VEHICLE_ARRIVED' : 'VEHICLE_CLEARED';
      const d = decideTelemetry({ eventType: evType, vehicleId: vid, vehicleType: type, direction: dir, sequenceNo: seq }, wm, queue.get(vid));
      watermark.set(vid, d.watermark);
      if (d.action === 'ADD') queue.set(vid, { vehicleId: vid, vehicleType: type, direction: dir, arrivedAtMs: now, sequenceNo: seq, eventId: `e${i}` });
      if (d.action === 'REMOVE') queue.delete(vid);
    } else if (roll < 0.45) {
      state = applyOperatorCommand(state, { type: 'MANUAL_GREEN_REQUEST', group: r() < 0.5 ? 'NORTH_SOUTH' : 'EAST_WEST' }, now, cfg).state;
    } else if (roll < 0.52) {
      state = applyOperatorCommand(state, { type: 'RETURN_TO_AUTOMATIC' }, now, cfg).state;
    } else if (roll < 0.56) {
      state = degrade(state, 'RANDOM_FAULT').state;
    }
    // evaluate (as the worker would) + simulate a controller that ACKs instantly or sometimes not
    const before = state.phase;
    const res = evaluate(state, { actualKnown: r() < 0.8, actualMatchesDesired: r() < 0.9 }, [...queue.values()], now, cfg);
    state = res.state;
    if (state.phase.confirmedAtMs === null && r() < 0.85) state = { ...state, phase: { ...state.phase, confirmedAtMs: now } };
    if (r() < 0.1 && state.needsReconcile) state = { ...state, needsReconcile: false };

    // ---- invariants after every operation
    assert.deepEqual(signalViolations(signalsForPhase(state.phase)), [], `seed ${seed} step ${i}: conflicting signals`);
    for (const ev of res.events) {
      if (ev.type === 'STAGE_CHANGED') {
        assert.doesNotThrow(() => assertLegalTransition(ev.from, ev.to, now, cfg, state.mode === 'DEGRADED'), `seed ${seed} step ${i}: illegal transition ${ev.from.stage}->${ev.to.stage}`);
      }
    }
    // at most one stage change per evaluate
    assert.ok(res.events.filter((e) => e.type === 'STAGE_CHANGED').length <= 1);
    if (before.stage !== state.phase.stage) {
      assert.doesNotThrow(() => assertLegalStageChange(before, state.phase, now, cfg, true), `seed ${seed} step ${i}: persisted phase is not a legal successor`);
      const allowed: Record<string, string> = { GREEN: 'YELLOW', YELLOW: 'ALL_RED', ALL_RED: 'GREEN' };
      assert.equal(allowed[before.stage], state.phase.stage, `seed ${seed} step ${i}: stage order violated`);
    }
    // queue consistency
    const counts = directionCounts([...queue.values()]);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    assert.equal(total, queue.size);
    assert.ok(Object.values(counts).every((c) => c >= 0));
    // DEGRADED never leaves a green showing after the fail-safe sequence has had time to finish is covered in engine tests
    lastCmd = now;
  }
  return lastCmd;
}

test('property: random event/command/fault sequences never violate safety (200 seeds, timer mode)', () => {
  for (let seed = 1; seed <= 200; seed++) simulate(seed, timerCfg);
});

test('property: same with controller-confirmation timing (200 seeds)', () => {
  for (let seed = 1001; seed <= 1200; seed++) simulate(seed, confirmCfg);
});

test('property: telemetry decisions never produce a negative queue and watermarks never decrease', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const r = rng(seed);
    let wm = 0;
    let active: QueueEntry | undefined;
    let count = 0;
    for (let i = 0; i < 300; i++) {
      const seq = Math.max(1, wm + Math.floor(r() * 5) - 2);
      const type = r() < 0.5 ? 'VEHICLE_ARRIVED' : 'VEHICLE_CLEARED';
      const d = decideTelemetry({ eventType: type, vehicleId: 'V', vehicleType: 'TRUCK', direction: 'NORTH', sequenceNo: seq }, wm, active);
      assert.ok(d.watermark >= wm);
      wm = d.watermark;
      if (d.action === 'ADD') { active = { vehicleId: 'V', vehicleType: 'TRUCK', direction: 'NORTH', arrivedAtMs: 0, sequenceNo: seq, eventId: 'x' }; count++; }
      if (d.action === 'REMOVE') { active = undefined; count--; }
      assert.ok(count >= 0 && count <= 1);
    }
  }
});
