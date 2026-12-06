import test from 'node:test';
import assert from 'node:assert/strict';
import { decideTelemetry } from '../../src/domain/index.ts';
import type { QueueEntry, TelemetryFacts } from '../../src/domain/index.ts';
import { entry } from './helpers.ts';

const arrive = (seq: number, over: Partial<TelemetryFacts> = {}): TelemetryFacts => ({ eventType: 'VEHICLE_ARRIVED', vehicleId: 'V1', vehicleType: 'TRUCK', direction: 'NORTH', sequenceNo: seq, ...over });
const clear = (seq: number, over: Partial<TelemetryFacts> = {}): TelemetryFacts => ({ ...arrive(seq), eventType: 'VEHICLE_CLEARED', ...over });
const active = (): QueueEntry => entry('V1', 'TRUCK', 'NORTH', 0, 1);

test('first arrival is accepted and adds an entry', () => {
  const d = decideTelemetry(arrive(1), 0, undefined);
  assert.deepEqual([d.outcome, d.action, d.watermark, d.gap], ['ACCEPTED', 'ADD', 1, null]);
});

test('arrival for an already-queued vehicle is a no-op (no duplicate membership)', () => {
  const d = decideTelemetry(arrive(2), 1, active());
  assert.deepEqual([d.outcome, d.reason, d.action, d.watermark], ['NO_OP', 'ALREADY_QUEUED', 'NONE', 2]);
});

test('clearance removes the entry', () => {
  const d = decideTelemetry(clear(2), 1, active());
  assert.deepEqual([d.outcome, d.action, d.watermark], ['ACCEPTED', 'REMOVE', 2]);
});

test('clearance for an absent vehicle can never drive a queue negative', () => {
  const d = decideTelemetry(clear(2), 1, undefined);
  assert.deepEqual([d.outcome, d.reason, d.action], ['NO_OP', 'NOT_QUEUED', 'NONE']);
});

test('stale / replayed sequence numbers are rejected without effect', () => {
  for (const seq of [1, 2, 3]) {
    const d = decideTelemetry(arrive(seq), 3, undefined);
    assert.deepEqual([d.outcome, d.reason, d.action, d.watermark], ['STALE', 'STALE_SEQUENCE', 'NONE', 3]);
  }
});

test('a gap is reported but accepted; missing events are never fabricated', () => {
  const d = decideTelemetry(arrive(5), 2, undefined);
  assert.equal(d.outcome, 'ACCEPTED');
  assert.deepEqual(d.gap, { expected: 3, received: 5 });
  assert.equal(d.watermark, 5);
  assert.deepEqual(decideTelemetry(arrive(3), 2, undefined).gap, null);
});

test('out-of-order CLEARED(2) before ARRIVED(1): late arrival is stale, vehicle is not queued forever', () => {
  const first = decideTelemetry(clear(2), 0, undefined);
  assert.equal(first.outcome, 'NO_OP');
  assert.equal(first.watermark, 2, 'watermark advances so the older arrival is invalidated');
  const late = decideTelemetry(arrive(1), first.watermark, undefined);
  assert.equal(late.outcome, 'STALE');
  assert.equal(late.action, 'NONE');
});

test('direction or type mismatch on clearance is rejected and does not advance the watermark', () => {
  const d1 = decideTelemetry(clear(2, { direction: 'EAST' }), 1, active());
  assert.deepEqual([d1.outcome, d1.reason, d1.watermark], ['REJECTED', 'DIRECTION_MISMATCH', 1]);
  const d2 = decideTelemetry(clear(2, { vehicleType: 'FORKLIFT' }), 1, active());
  assert.deepEqual([d2.outcome, d2.reason, d2.watermark], ['REJECTED', 'TYPE_MISMATCH', 1]);
});
