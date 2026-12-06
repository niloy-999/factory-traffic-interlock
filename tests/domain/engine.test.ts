import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOperatorCommand, degrade, evaluate, mergeConfig, DEFAULT_CONFIG, signalsForPhase } from '../../src/domain/index.ts';
import type { EngineState } from '../../src/domain/index.ts';
import { entry, freshState, run, stages, timerCfg, confirmCfg } from './helpers.ts';

const ok = { actualKnown: true, actualMatchesDesired: true };

test('new junction: ALL_RED for >= 2s, then first group GREEN; idle junction rests in GREEN', () => {
  const steps = run(freshState(0), [], 0, 10_000);
  const first = steps.find((s) => s.state.phase.stage === 'GREEN')!;
  assert.equal(first.t, 2000);
  assert.equal(first.state.phase.group, 'NORTH_SOUTH');
  assert.equal(steps.at(-1)!.state.phase.stage, 'GREEN');
});

test('automatic: traffic on the other axis causes YELLOW(5s) -> ALL_RED(2s) -> GREEN', () => {
  let s = run(freshState(0), [], 0, 3000).at(-1)!.state; // NS green since 2000
  const q = [entry('e1', 'TRUCK', 'EAST', 3000)];
  const steps = run(s, q, 3000, 40_000);
  const seq = stages(steps);
  // min green 10s from t=2000 => YELLOW at 12000, ALL_RED at 17000, GREEN EW at 19000
  assert.deepEqual(seq, ['12000:YELLOWNORTH_SOUTH', '17000:ALL_RED', '19000:GREENEAST_WEST']);
});

test('max green forces a change even when the current axis has the better score (starvation guard)', () => {
  const s = run(freshState(0), [], 0, 3000).at(-1)!.state;
  const heavy = Array.from({ length: 8 }, (_, i) => entry(`n${i}`, 'TRUCK', 'NORTH', 0, i + 1));
  const light = [entry('w1', 'EMPLOYEE_VEHICLE', 'WEST', 3000)];
  const steps = run(s, [...heavy, ...light], 3000, 70_000);
  const firstChange = steps.find((x) => x.state.phase.stage === 'YELLOW')!;
  assert.ok(firstChange.t >= 2000 + DEFAULT_CONFIG.max_green_ms - 1000 && firstChange.t <= 2000 + DEFAULT_CONFIG.max_green_ms + 500, `changed at ${firstChange.t}`);
});

test('emergency preempts with the full clearance sequence, ignoring min green', () => {
  const s = run(freshState(0), [], 0, 3000).at(-1)!.state;
  const q = [entry('amb', 'EMERGENCY', 'WEST', 3500)];
  const steps = run(s, q, 3500, 20_000);
  assert.deepEqual(stages(steps).slice(0, 3), ['3500:YELLOWNORTH_SOUTH', '8500:ALL_RED', '10500:GREENEAST_WEST']);
  assert.equal(steps.at(-1)!.state.mode, 'EMERGENCY');
});

test('emergency arriving while YELLOW/ALL_RED retargets without touching the signals', () => {
  let s = run(freshState(0), [], 0, 3000).at(-1)!.state;
  s = run(s, [entry('t', 'TRUCK', 'EAST', 2500)], 3000, 12_500).at(-1)!.state; // now YELLOW NS->EW
  assert.equal(s.phase.stage, 'YELLOW');
  const q = [entry('t', 'TRUCK', 'EAST', 2500), entry('amb', 'EMERGENCY', 'NORTH', 12_600)];
  const r = evaluate(s, ok, q, 12_750, timerCfg);
  assert.equal(r.state.phase.stage, 'YELLOW');
  assert.equal(r.state.phase.target, 'NORTH_SOUTH');
  const steps = run(r.state, q, 12_750, 30_000);
  assert.equal(steps.find((x) => x.state.phase.stage === 'GREEN')!.state.phase.group, 'NORTH_SOUTH');
});

test('emergency clears -> returns to AUTOMATIC (or MANUAL if a manual intent is still valid)', () => {
  let s = run(freshState(0), [], 0, 3000).at(-1)!.state;
  const em = [entry('amb', 'EMERGENCY', 'EAST', 3100)];
  s = run(s, em, 3100, 15_000).at(-1)!.state;
  assert.equal(s.mode, 'EMERGENCY');
  assert.equal(evaluate(s, ok, [], 15_250, timerCfg).state.mode, 'AUTOMATIC');
  const withManual: EngineState = { ...s, manualGroup: 'NORTH_SOUTH', manualExpiresAtMs: 900_000 };
  assert.equal(evaluate(withManual, ok, [], 15_250, timerCfg).state.mode, 'MANUAL');
});

test('multiple emergencies are served oldest-first', () => {
  let s = run(freshState(0), [], 0, 3000).at(-1)!.state;
  const q = [entry('b', 'EMERGENCY', 'NORTH', 3100), entry('a', 'EMERGENCY', 'EAST', 3000)];
  const steps = run(s, q, 3100, 30_000);
  assert.equal(steps.find((x) => x.state.phase.stage === 'GREEN')!.state.phase.group, 'EAST_WEST');
});

test('manual green request: accepted, goes through clearance, expiry returns to automatic', () => {
  const s0 = run(freshState(0), [], 0, 3000).at(-1)!.state;
  const d = applyOperatorCommand(s0, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, 3000, timerCfg);
  assert.equal(d.accepted, true);
  assert.equal(d.state.mode, 'MANUAL');
  assert.equal(d.state.manualExpiresAtMs, 3000 + 300_000);
  const steps = run(d.state, [], 3000, 20_000);
  assert.deepEqual(stages(steps), ['3000:YELLOWNORTH_SOUTH', '8000:ALL_RED', '10000:GREENEAST_WEST']);
  // manual holds EW green even with NS traffic waiting
  const held = run(steps.at(-1)!.state, [entry('x', 'TRUCK', 'NORTH', 20_000)], 20_000, 200_000).at(-1)!.state;
  assert.equal(held.phase.group, 'EAST_WEST');
  // expiry: no direct signal rewrite, scheduler takes over with a legal transition
  const after = run(held, [entry('x', 'TRUCK', 'NORTH', 20_000)], 200_000, 330_000);
  assert.ok(after.some((x) => x.events.some((e) => e.type === 'MANUAL_EXPIRED')));
  assert.equal(after.at(-1)!.state.mode, 'AUTOMATIC');
  assert.equal(after.at(-1)!.state.phase.group, 'NORTH_SOUTH');
});

test('conflicting manual commands: last accepted wins and restarts expiry', () => {
  const s0 = freshState(0);
  const a = applyOperatorCommand(s0, { type: 'MANUAL_GREEN_REQUEST', group: 'NORTH_SOUTH' }, 1000, timerCfg);
  const b = applyOperatorCommand(a.state, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, 2000, timerCfg);
  assert.equal(b.code, 'MANUAL_REPLACED');
  assert.equal(b.state.manualGroup, 'EAST_WEST');
  assert.equal(b.state.manualExpiresAtMs, 2000 + 300_000);
});

test('manual request during EMERGENCY is rejected; RETURN_TO_AUTOMATIC clears intent but emergency continues', () => {
  const em: EngineState = { ...freshState(0), mode: 'EMERGENCY', manualGroup: 'NORTH_SOUTH', manualExpiresAtMs: 99_999 };
  const r = applyOperatorCommand(em, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, 10, timerCfg);
  assert.deepEqual([r.accepted, r.code], [false, 'EMERGENCY_ACTIVE']);
  const back = applyOperatorCommand(em, { type: 'RETURN_TO_AUTOMATIC' }, 10, timerCfg);
  assert.deepEqual([back.accepted, back.code, back.state.mode, back.state.manualGroup], [true, 'EMERGENCY_CONTINUES', 'EMERGENCY', null]);
});

test('DEGRADED inhibits all operator intents and scheduling', () => {
  const g = degrade(freshState(0), 'COMMAND_NACKED').state;
  assert.equal(g.mode, 'DEGRADED');
  assert.equal(applyOperatorCommand(g, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, 5, timerCfg).code, 'JUNCTION_DEGRADED');
  assert.equal(applyOperatorCommand(g, { type: 'RETURN_TO_AUTOMATIC' }, 5, timerCfg).accepted, false);
  // even with an emergency waiting, DEGRADED does not schedule
  const r = run(g, [entry('amb', 'EMERGENCY', 'NORTH', 1)], 0, 20_000, timerCfg, { health: { actualKnown: false, actualMatchesDesired: false } });
  assert.ok(r.every((x) => x.state.mode === 'DEGRADED'));
  assert.equal(r.at(-1)!.state.phase.stage, 'ALL_RED');
  assert.equal(r.at(-1)!.state.phase.target, null);
});

test('degraded while GREEN: fail-safe clears legally GREEN -> YELLOW(5s) -> ALL_RED and holds', () => {
  const green = run(freshState(0), [], 0, 3000).at(-1)!.state;
  const g = degrade(green, 'COMMAND_TIMEOUT').state;
  const steps = run(g, [], 3000, 30_000, confirmCfg, { health: { actualKnown: false, actualMatchesDesired: false } });
  assert.deepEqual(stages(steps), ['3000:YELLOWNORTH_SOUTH', '8000:ALL_RED']);
});

test('recovery: only after reconciliation, controller-confirmed ALL_RED, then back to AUTOMATIC', () => {
  const g = degrade(freshState(0), 'RESTART_RECOVERY').state;
  assert.equal(evaluate(g, ok, [], 100, timerCfg).state.mode, 'DEGRADED', 'needsReconcile blocks recovery');
  const reconciled: EngineState = { ...g, needsReconcile: false, phase: { ...g.phase, confirmedAtMs: null } };
  assert.equal(evaluate(reconciled, ok, [], 100, confirmCfg).state.mode, 'DEGRADED', 'unconfirmed ALL_RED blocks recovery');
  const confirmed: EngineState = { ...reconciled, phase: { ...reconciled.phase, confirmedAtMs: 50 } };
  assert.equal(evaluate(confirmed, { actualKnown: true, actualMatchesDesired: false }, [], 100, confirmCfg).state.mode, 'DEGRADED', 'divergence blocks recovery');
  assert.equal(evaluate(confirmed, { actualKnown: false, actualMatchesDesired: true }, [], 100, confirmCfg).state.mode, 'DEGRADED', 'unknown actual blocks recovery');
  const rec = evaluate(confirmed, ok, [], 100, confirmCfg);
  assert.equal(rec.state.mode, 'AUTOMATIC');
  assert.ok(rec.events.some((e) => e.type === 'RECOVERED'));
});

test('desired signals are derived from the phase only; clients have no raw write path', () => {
  const s = freshState(0);
  // the engine API accepts intents (group), never signal states
  const d = applyOperatorCommand(s, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST' }, 0, timerCfg);
  assert.deepEqual(signalsForPhase(d.state.phase), { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' }, 'accepting an intent does not change signals');
});

test('with controller confirmation required the plan does not advance until ACKed', () => {
  const s = freshState(0, confirmCfg);
  const stuck = run(s, [], 0, 60_000, confirmCfg).at(-1)!.state;
  assert.equal(stuck.phase.stage, 'ALL_RED');
  const proceeds = run(s, [], 0, 10_000, confirmCfg, { autoConfirm: true });
  assert.equal(proceeds.at(-1)!.state.phase.stage, 'GREEN');
});
