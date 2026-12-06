import type { Direction, JunctionConfig, PhaseGroup, QueueEntry, VehicleType } from './types.ts';
import { groupOf } from './types.ts';

export interface GroupSummary {
  group: PhaseGroup;
  count: number;
  highestPriority: number;
  oldestWaitMs: number;
}

export function groupSummary(entries: readonly QueueEntry[], group: PhaseGroup, nowMs: number, cfg: JunctionConfig): GroupSummary {
  let count = 0;
  let highest = 0;
  let oldest = 0;
  for (const e of entries) {
    if (groupOf(e.direction) !== group) continue;
    count++;
    highest = Math.max(highest, cfg.priority_scores[e.vehicleType]);
    oldest = Math.max(oldest, Math.max(0, nowMs - e.arrivedAtMs));
  }
  return { group, count, highestPriority: highest, oldestWaitMs: oldest };
}

export function directionCounts(entries: readonly QueueEntry[]): Record<Direction, number> {
  const c: Record<Direction, number> = { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 };
  for (const e of entries) c[e.direction]++;
  return c;
}

/** Oldest active emergency vehicle: deterministic (arrival time, then vehicle id, then event id). */
export function oldestEmergency(entries: readonly QueueEntry[]): QueueEntry | null {
  const em = entries.filter((e) => e.vehicleType === 'EMERGENCY');
  if (!em.length) return null;
  em.sort((a, b) => a.arrivedAtMs - b.arrivedAtMs || (a.vehicleId < b.vehicleId ? -1 : a.vehicleId > b.vehicleId ? 1 : 0) || (a.eventId < b.eventId ? -1 : 1));
  return em[0]!;
}

// ---------------------------------------------------------------- telemetry semantics

export type TelemetryType = 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';

export interface TelemetryFacts {
  eventType: TelemetryType;
  vehicleId: string;
  vehicleType: VehicleType;
  direction: Direction;
  sequenceNo: number;
}

export type TelemetryOutcome = 'ACCEPTED' | 'NO_OP' | 'STALE' | 'REJECTED';
export type TelemetryReason = 'ALREADY_QUEUED' | 'NOT_QUEUED' | 'STALE_SEQUENCE' | 'DIRECTION_MISMATCH' | 'TYPE_MISMATCH' | null;

export interface TelemetryDecision {
  outcome: TelemetryOutcome;
  reason: TelemetryReason;
  action: 'ADD' | 'REMOVE' | 'NONE';
  /** New highest accepted sequence for (junction, vehicle). Unchanged for STALE / REJECTED. */
  watermark: number;
  gap: { expected: number; received: number } | null;
}

/**
 * Pure decision for one telemetry event.
 *
 * Sequence semantics (scope = junction + vehicle): "highest sequence wins".
 *  - sequence <= watermark            -> STALE, nothing applied.
 *  - sequence >  watermark            -> processed and the watermark advances, EVEN IF the business result is a no-op.
 *    (A clearance that overtakes its own arrival must also invalidate that late arrival, otherwise the vehicle
 *    would be queued forever.)
 *  - sequence >  watermark + 1        -> a gap is reported; missing events are never fabricated.
 *  - ARRIVED for an already-queued vehicle, CLEARED for a vehicle that is not queued -> NO_OP (queue never goes negative).
 */
export function decideTelemetry(facts: TelemetryFacts, watermark: number, active: QueueEntry | undefined): TelemetryDecision {
  if (facts.sequenceNo <= watermark) {
    return { outcome: 'STALE', reason: 'STALE_SEQUENCE', action: 'NONE', watermark, gap: null };
  }
  const gap = facts.sequenceNo !== watermark + 1 ? { expected: watermark + 1, received: facts.sequenceNo } : null;
  if (facts.eventType === 'VEHICLE_ARRIVED') {
    if (active) return { outcome: 'NO_OP', reason: 'ALREADY_QUEUED', action: 'NONE', watermark: facts.sequenceNo, gap };
    return { outcome: 'ACCEPTED', reason: null, action: 'ADD', watermark: facts.sequenceNo, gap };
  }
  if (!active) return { outcome: 'NO_OP', reason: 'NOT_QUEUED', action: 'NONE', watermark: facts.sequenceNo, gap };
  if (active.direction !== facts.direction) return { outcome: 'REJECTED', reason: 'DIRECTION_MISMATCH', action: 'NONE', watermark, gap: null };
  if (active.vehicleType !== facts.vehicleType) return { outcome: 'REJECTED', reason: 'TYPE_MISMATCH', action: 'NONE', watermark, gap: null };
  return { outcome: 'ACCEPTED', reason: null, action: 'REMOVE', watermark: facts.sequenceNo, gap };
}
