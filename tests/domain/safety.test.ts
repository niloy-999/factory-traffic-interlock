import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SafetyViolation, advance, assertLegalTransition, assertSignalsSafe, beginChange, initialPhase, mergeConfig, DEFAULT_CONFIG,
  signalViolations, signalsForPhase, validateConfig, MIN_YELLOW_MS, MIN_ALL_RED_MS,
} from '../../src/domain/index.ts';
import type { Phase } from '../../src/domain/index.ts';
import { timerCfg, confirmCfg } from './helpers.ts';

const green = (g: 'NORTH_SOUTH' | 'EAST_WEST', at = 0): Phase => ({ stage: 'GREEN', group: g, target: null, enteredAtMs: at, confirmedAtMs: at });
const yellow = (g: 'NORTH_SOUTH' | 'EAST_WEST', t: 'NORTH_SOUTH' | 'EAST_WEST' | null, at = 0): Phase => ({ stage: 'YELLOW', group: g, target: t, enteredAtMs: at, confirmedAtMs: at });
const allRed = (t: 'NORTH_SOUTH' | 'EAST_WEST' | null, at = 0): Phase => ({ stage: 'ALL_RED', group: null, target: t, enteredAtMs: at, confirmedAtMs: at });

test('signals are derived from the phase and are never conflicting', () => {
  assert.deepEqual(signalsForPhase(green('NORTH_SOUTH')), { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' });
  assert.deepEqual(signalsForPhase(yellow('EAST_WEST', 'NORTH_SOUTH')), { NORTH: 'RED', SOUTH: 'RED', EAST: 'YELLOW', WEST: 'YELLOW' });
  assert.deepEqual(signalsForPhase(allRed(null)), { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
});

test('conflicting GREEN combinations are detected', () => {
  assert.ok(signalViolations({ NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'GREEN' }).length > 0);
  assert.ok(signalViolations({ NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'YELLOW', WEST: 'YELLOW' }).length > 0);
  assert.ok(signalViolations({ NORTH: 'GREEN', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' }).length > 0, 'paired directions must match');
  assert.deepEqual(signalViolations({ NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' }), []);
  assert.throws(() => assertSignalsSafe({ NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'GREEN' }), SafetyViolation);
});

test('direct GREEN -> GREEN is forbidden (same and different group)', () => {
  assert.throws(() => assertLegalTransition(green('NORTH_SOUTH'), green('EAST_WEST'), 100_000, timerCfg), /GREEN -> GREEN|forbidden/);
  assert.throws(() => assertLegalTransition(green('NORTH_SOUTH'), green('NORTH_SOUTH'), 100_000, timerCfg), (e: SafetyViolation) => e.code === 'GREEN_TO_GREEN');
});

test('skipping YELLOW or ALL_RED is forbidden', () => {
  assert.throws(() => assertLegalTransition(green('NORTH_SOUTH'), allRed('EAST_WEST', 1), 1, timerCfg), (e: SafetyViolation) => e.code === 'SKIPPED_YELLOW');
  assert.throws(() => assertLegalTransition(yellow('NORTH_SOUTH', 'EAST_WEST'), green('EAST_WEST', 9000), 9000, timerCfg), (e: SafetyViolation) => e.code === 'SKIPPED_ALL_RED');
  assert.throws(() => assertLegalTransition(allRed('EAST_WEST'), yellow('EAST_WEST', null, 5000), 5000, timerCfg), (e: SafetyViolation) => e.code === 'ILLEGAL');
});

test('YELLOW must last exactly >= 5000 ms', () => {
  const y = yellow('NORTH_SOUTH', 'EAST_WEST', 1000);
  assert.equal(advance(y, 1000 + MIN_YELLOW_MS - 1, timerCfg), null);
  const next = advance(y, 1000 + MIN_YELLOW_MS, timerCfg);
  assert.equal(next?.stage, 'ALL_RED');
  assert.equal(next?.target, 'EAST_WEST');
  assert.throws(() => assertLegalTransition(y, allRed('EAST_WEST', 5999), 5999, timerCfg), (e: SafetyViolation) => e.code === 'YELLOW_TOO_SHORT');
});

test('ALL_RED must last exactly >= 2000 ms and needs a target', () => {
  const a = allRed('EAST_WEST', 0);
  assert.equal(advance(a, MIN_ALL_RED_MS - 1, timerCfg), null);
  assert.equal(advance(a, MIN_ALL_RED_MS, timerCfg)?.stage, 'GREEN');
  assert.equal(advance(allRed(null, 0), 60_000, timerCfg), null, 'no target -> cannot go green');
  assert.throws(() => assertLegalTransition(a, green('EAST_WEST', 1999), 1999, timerCfg), (e: SafetyViolation) => e.code === 'ALL_RED_TOO_SHORT');
  assert.throws(() => assertLegalTransition(a, green('NORTH_SOUTH', 5000), 5000, timerCfg), (e: SafetyViolation) => e.code === 'NO_TARGET');
});

test('beginChange only starts YELLOW on the outgoing group', () => {
  const y = beginChange(green('NORTH_SOUTH', 0), 'EAST_WEST', 20_000, timerCfg);
  assert.deepEqual([y.stage, y.group, y.target], ['YELLOW', 'NORTH_SOUTH', 'EAST_WEST']);
});

test('with controller confirmation, durations are measured from the ACK, not from the command', () => {
  const y: Phase = { stage: 'YELLOW', group: 'NORTH_SOUTH', target: 'EAST_WEST', enteredAtMs: 0, confirmedAtMs: null };
  assert.equal(advance(y, 60_000, confirmCfg), null, 'unconfirmed stage may never advance');
  const confirmed = { ...y, confirmedAtMs: 1500 };
  assert.equal(advance(confirmed, 1500 + 4999, confirmCfg), null);
  assert.equal(advance(confirmed, 1500 + 5000, confirmCfg)?.stage, 'ALL_RED');
  // fail-safe (timerOnly) path ignores confirmation but still honours the minimum
  assert.equal(advance(y, 4999, confirmCfg, true), null);
  assert.equal(advance(y, 5000, confirmCfg, true)?.stage, 'ALL_RED');
});

test('initial junction phase is ALL_RED with no target', () => {
  const p = initialPhase(5, confirmCfg);
  assert.deepEqual([p.stage, p.group, p.target, p.confirmedAtMs], ['ALL_RED', null, null, null]);
});

test('configuration can never go below the mandated minimum durations', () => {
  assert.deepEqual(validateConfig(DEFAULT_CONFIG), []);
  assert.ok(validateConfig(mergeConfig(DEFAULT_CONFIG, { yellow_ms: 4999 })).some((e) => e.includes('yellow_ms')));
  assert.ok(validateConfig(mergeConfig(DEFAULT_CONFIG, { all_red_ms: 1999 })).some((e) => e.includes('all_red_ms')));
  assert.ok(validateConfig(mergeConfig(DEFAULT_CONFIG, { min_green_ms: 90_000 })).length > 0);
  assert.ok(validateConfig(mergeConfig(DEFAULT_CONFIG, { weights: { queue: -1 } as never })).length > 0);
});
