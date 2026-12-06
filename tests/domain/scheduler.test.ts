import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseGroup, groupSummary, mergeConfig, DEFAULT_CONFIG, scoreAll, scoreGroup, oldestEmergency } from '../../src/domain/index.ts';
import { entry, timerCfg } from './helpers.ts';

const NOW = 1_000_000;
const score = (entries: ReturnType<typeof entry>[], g: 'NORTH_SOUTH' | 'EAST_WEST', cfg = timerCfg) => scoreGroup(groupSummary(entries, g, NOW, cfg), cfg);

test('formula with the documented defaults (milli-points)', () => {
  // 3 vehicles, highest TRUCK(100), oldest wait 30s:
  // 10*3 + 1*100 + 0.5*30 + 20*min(30/60,5)= 30+100+15+10 = 155
  const e = [entry('a', 'TRUCK', 'NORTH', NOW - 30_000), entry('b', 'FORKLIFT', 'SOUTH', NOW - 10_000), entry('c', 'EMPLOYEE_VEHICLE', 'NORTH', NOW - 1000)];
  const s = score(e, 'NORTH_SOUTH');
  assert.equal(s.queueMilli, 30_000);
  assert.equal(s.priorityMilli, 100_000);
  assert.equal(s.waitMilli, 15_000);
  assert.equal(s.starvationMilli, 10_000);
  assert.equal(s.totalMilli, 155_000);
});

test('each factor is independent: queue size', () => {
  const small = score([entry('a', 'EMPLOYEE_VEHICLE', 'NORTH', NOW)], 'NORTH_SOUTH');
  const big = score([entry('a', 'EMPLOYEE_VEHICLE', 'NORTH', NOW), entry('b', 'EMPLOYEE_VEHICLE', 'SOUTH', NOW)], 'NORTH_SOUTH');
  assert.equal(big.totalMilli - small.totalMilli, 10_000);
});

test('each factor is independent: vehicle priority', () => {
  const f = (t: 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE' | 'EMERGENCY') => score([entry('a', t, 'NORTH', NOW)], 'NORTH_SOUTH').totalMilli;
  assert.ok(f('EMERGENCY') > f('TRUCK') && f('TRUCK') > f('FORKLIFT') && f('FORKLIFT') > f('EMPLOYEE_VEHICLE'));
});

test('each factor is independent: wait time is capped at max_wait_sec', () => {
  const at = (s: number) => score([entry('a', 'EMPLOYEE_VEHICLE', 'NORTH', NOW - s * 1000)], 'NORTH_SOUTH');
  assert.ok(at(20).waitMilli > at(10).waitMilli);
  assert.equal(at(120).waitMilli, at(600).waitMilli);
});

test('starvation factor grows with wait and is capped', () => {
  const at = (s: number) => score([entry('a', 'EMPLOYEE_VEHICLE', 'NORTH', NOW - s * 1000)], 'NORTH_SOUTH').starvationMilli;
  assert.equal(at(0), 0);
  assert.equal(at(60), 20_000);
  assert.equal(at(300), 100_000);
  assert.equal(at(3000), 100_000, 'cap = 5 * 20');
});

test('a long-waiting small queue eventually outranks a big fresh queue (starvation protection)', () => {
  const lonely = entry('old', 'EMPLOYEE_VEHICLE', 'EAST', NOW - 300_000);
  const crowd = Array.from({ length: 6 }, (_, i) => entry(`n${i}`, 'EMPLOYEE_VEHICLE', 'NORTH', NOW - 1000));
  const sc = scoreAll([lonely, ...crowd], NOW, timerCfg);
  // EW: 10 + 10 + 60 + 100 = 180 ; NS: 60 + 10 + 0.5 + 0.33 ~ 70
  assert.ok(sc.EAST_WEST.totalMilli > sc.NORTH_SOUTH.totalMilli);
  assert.equal(chooseGroup(sc, timerCfg), 'EAST_WEST');
});

test('tie-break: score, then oldest wait, then configured phase order', () => {
  const none = scoreAll([], NOW, timerCfg);
  assert.equal(chooseGroup(none, timerCfg), null, 'nothing waiting -> no choice');
  const tie = scoreAll([entry('a', 'TRUCK', 'NORTH', NOW), entry('b', 'TRUCK', 'EAST', NOW)], NOW, timerCfg);
  assert.equal(tie.NORTH_SOUTH.totalMilli, tie.EAST_WEST.totalMilli);
  assert.equal(chooseGroup(tie, timerCfg), 'NORTH_SOUTH');
  const flipped = mergeConfig(DEFAULT_CONFIG, { phase_order: ['EAST_WEST', 'NORTH_SOUTH'] });
  assert.equal(chooseGroup(scoreAll([entry('a', 'TRUCK', 'NORTH', NOW), entry('b', 'TRUCK', 'EAST', NOW)], NOW, flipped), flipped), 'EAST_WEST');
  // equal score but different oldest wait: craft with wait weights zero
  const zeroWait = mergeConfig(DEFAULT_CONFIG, { weights: { wait: 0, starvation: 0 } as never });
  const t2 = scoreAll([entry('a', 'TRUCK', 'NORTH', NOW - 1000), entry('b', 'TRUCK', 'EAST', NOW - 9000)], NOW, zeroWait);
  assert.equal(t2.NORTH_SOUTH.totalMilli, t2.EAST_WEST.totalMilli);
  assert.equal(chooseGroup(t2, zeroWait), 'EAST_WEST', 'older wait wins the tie');
});

test('scoring is deterministic regardless of entry order', () => {
  const e = [entry('a', 'TRUCK', 'NORTH', NOW - 5000), entry('b', 'FORKLIFT', 'SOUTH', NOW - 7000), entry('c', 'EMPLOYEE_VEHICLE', 'EAST', NOW - 9000)];
  const a = JSON.stringify(scoreAll(e, NOW, timerCfg));
  const b = JSON.stringify(scoreAll([...e].reverse(), NOW, timerCfg));
  assert.equal(a, b);
});

test('weights are configurable', () => {
  const cfg = mergeConfig(DEFAULT_CONFIG, { weights: { queue: 50 } as never });
  const e = [entry('a', 'EMPLOYEE_VEHICLE', 'NORTH', NOW)];
  assert.equal(score(e, 'NORTH_SOUTH', cfg).queueMilli, 50_000);
});

test('oldest emergency is chosen deterministically', () => {
  const e = [entry('z', 'EMERGENCY', 'EAST', 5000), entry('a', 'EMERGENCY', 'NORTH', 5000), entry('t', 'TRUCK', 'SOUTH', 1)];
  assert.equal(oldestEmergency(e)?.vehicleId, 'a', 'same arrival time -> vehicle id order');
  assert.equal(oldestEmergency([entry('t', 'TRUCK', 'SOUTH', 1)]), null);
  assert.equal(oldestEmergency([entry('z', 'EMERGENCY', 'EAST', 4000), entry('a', 'EMERGENCY', 'NORTH', 5000)])?.vehicleId, 'z');
});
