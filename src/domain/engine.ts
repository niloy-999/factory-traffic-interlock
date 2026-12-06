import type { JunctionConfig, JunctionMode, Phase, PhaseGroup, QueueEntry } from './types.ts';
import { groupOf, otherGroup } from './types.ts';
import { advance, beginChange, retarget } from './phase.ts';
import { oldestEmergency } from './queue.ts';
import { chooseGroup, scoreAll } from './scheduler.ts';

/**
 * Pure arbitration engine. Given the persisted junction state, the active queue entries and the current
 * time it decides the next step of the *desired* plan. It performs at most ONE stage change per call.
 *
 * Priority of intents (highest first):
 *   DEGRADED  > EMERGENCY > MANUAL > AUTOMATIC
 * Every intent reaches the signals only through beginChange/advance, so the YELLOW -> ALL_RED -> GREEN
 * clearance can never be bypassed, whoever asked (even ADMIN).
 */
export interface EngineState {
  mode: JunctionMode;
  phase: Phase;
  manualGroup: PhaseGroup | null;
  manualExpiresAtMs: number | null;
  /** True while the controller's real state has not been re-confirmed after a failure/restart. */
  needsReconcile: boolean;
  degradedReason: string | null;
}

export interface EngineHealth {
  actualKnown: boolean;
  actualMatchesDesired: boolean;
}

export type DomainEvent =
  | { type: 'STAGE_CHANGED'; from: Phase; to: Phase; reason: string }
  | { type: 'TARGET_CHANGED'; from: PhaseGroup | null; to: PhaseGroup | null; reason: string }
  | { type: 'MODE_CHANGED'; from: JunctionMode; to: JunctionMode; reason: string }
  | { type: 'MANUAL_EXPIRED'; group: PhaseGroup }
  | { type: 'RECOVERED' };

export interface Evaluation {
  state: EngineState;
  events: DomainEvent[];
  changed: boolean;
}

function clone(s: EngineState): EngineState {
  return { ...s, phase: { ...s.phase } };
}

function setMode(s: EngineState, mode: JunctionMode, reason: string, events: DomainEvent[]) {
  if (s.mode === mode) return;
  events.push({ type: 'MODE_CHANGED', from: s.mode, to: mode, reason });
  s.mode = mode;
}

/** Move the plan one safe step towards `target`. */
function stepToward(s: EngineState, target: PhaseGroup, nowMs: number, cfg: JunctionConfig, enforceMinGreen: boolean, reason: string, events: DomainEvent[]) {
  const p = s.phase;
  if (p.stage === 'GREEN') {
    if (p.group === target) return;
    if (enforceMinGreen && nowMs - p.enteredAtMs < cfg.min_green_ms) return;
    const to = beginChange(p, target, nowMs, cfg);
    events.push({ type: 'STAGE_CHANGED', from: p, to, reason });
    s.phase = to;
    return;
  }
  if (p.target !== target) {
    events.push({ type: 'TARGET_CHANGED', from: p.target, to: target, reason });
    s.phase = retarget(p, target);
  }
  const next = advance(s.phase, nowMs, cfg);
  if (next) {
    events.push({ type: 'STAGE_CHANGED', from: s.phase, to: next, reason });
    s.phase = next;
  }
}

export function evaluate(input: EngineState, health: EngineHealth, entries: readonly QueueEntry[], nowMs: number, cfg: JunctionConfig): Evaluation {
  const s = clone(input);
  const events: DomainEvent[] = [];

  // Manual override expiry: only *requests* a return to automatic; signals move via the normal path below.
  if (s.manualExpiresAtMs !== null && nowMs >= s.manualExpiresAtMs) {
    if (s.manualGroup) events.push({ type: 'MANUAL_EXPIRED', group: s.manualGroup });
    s.manualGroup = null;
    s.manualExpiresAtMs = null;
    if (s.mode === 'MANUAL') setMode(s, 'AUTOMATIC', 'manual override expired', events);
  }

  // ---- DEGRADED: inhibit scheduling, drive (legally) to ALL_RED and hold, wait for controller reconciliation.
  if (s.mode === 'DEGRADED') {
    const p = s.phase;
    if (
      !s.needsReconcile && health.actualKnown && health.actualMatchesDesired &&
      p.stage === 'ALL_RED' && p.confirmedAtMs !== null
    ) {
      s.degradedReason = null;
      s.manualGroup = null;
      s.manualExpiresAtMs = null;
      setMode(s, 'AUTOMATIC', 'controller reconciled at ALL_RED', events);
      events.push({ type: 'RECOVERED' });
      return done(input, s, events);
    }
    if (p.stage === 'GREEN') {
      const to = beginChange(p, null, nowMs, cfg);
      events.push({ type: 'STAGE_CHANGED', from: p, to, reason: 'fail-safe: clearing to ALL_RED' });
      s.phase = to;
    } else {
      // Drop any pending target first (never changes signals), then continue the legal sequence / hold ALL_RED.
      if (p.target !== null) {
        events.push({ type: 'TARGET_CHANGED', from: p.target, to: null, reason: 'fail-safe: no next green while degraded' });
        s.phase = retarget(p, null);
      }
      if (s.phase.stage === 'YELLOW') {
        const next = advance(s.phase, nowMs, cfg, true);
        if (next) {
          events.push({ type: 'STAGE_CHANGED', from: s.phase, to: next, reason: 'fail-safe: clearing to ALL_RED' });
          s.phase = next;
        }
      }
    }
    return done(input, s, events);
  }

  // ---- EMERGENCY preemption (dedicated path, still obeys YELLOW -> ALL_RED -> GREEN)
  const em = oldestEmergency(entries);
  if (em) {
    setMode(s, 'EMERGENCY', `emergency vehicle ${em.vehicleId} from ${em.direction}`, events);
    stepToward(s, groupOf(em.direction), nowMs, cfg, false, `emergency ${em.vehicleId}`, events);
    return done(input, s, events);
  }
  if (s.mode === 'EMERGENCY') {
    setMode(s, s.manualGroup ? 'MANUAL' : 'AUTOMATIC', 'no active emergency vehicles', events);
  }

  // ---- MANUAL
  if (s.mode === 'MANUAL' && s.manualGroup) {
    stepToward(s, s.manualGroup, nowMs, cfg, false, 'manual override', events);
    return done(input, s, events);
  }

  // ---- AUTOMATIC
  autoStep(s, entries, nowMs, cfg, events);
  return done(input, s, events);
}

function autoStep(s: EngineState, entries: readonly QueueEntry[], nowMs: number, cfg: JunctionConfig, events: DomainEvent[]) {
  const scores = scoreAll(entries, nowMs, cfg);
  const p = s.phase;
  if (p.stage === 'GREEN') {
    const cur = p.group!;
    const other = otherGroup(cur);
    if (scores[other].count === 0) return;
    const greenFor = nowMs - p.enteredAtMs;
    const better = scores[other].totalMilli > scores[cur].totalMilli;
    const forced = greenFor >= cfg.max_green_ms;
    if ((better && greenFor >= cfg.min_green_ms) || forced) {
      const to = beginChange(p, other, nowMs, cfg);
      events.push({ type: 'STAGE_CHANGED', from: p, to, reason: forced && !better ? 'max green reached (starvation guard)' : 'higher scheduler score' });
      s.phase = to;
    }
    return;
  }
  // YELLOW / ALL_RED: choose (or keep) the next group, then try to advance.
  let target = p.target;
  if (p.stage === 'ALL_RED' && target === null) {
    target = chooseGroup(scores, cfg) ?? cfg.phase_order[0]!;
    events.push({ type: 'TARGET_CHANGED', from: null, to: target, reason: 'scheduler selection' });
    s.phase = retarget(p, target);
  } else if (p.stage === 'YELLOW' && target === null) {
    target = chooseGroup(scores, cfg) ?? cfg.phase_order[0]!;
    events.push({ type: 'TARGET_CHANGED', from: null, to: target, reason: 'scheduler selection' });
    s.phase = retarget(p, target);
  }
  const next = advance(s.phase, nowMs, cfg);
  if (next) {
    events.push({ type: 'STAGE_CHANGED', from: s.phase, to: next, reason: 'stage minimum elapsed' });
    s.phase = next;
  }
}

function done(before: EngineState, after: EngineState, events: DomainEvent[]): Evaluation {
  return { state: after, events, changed: events.length > 0 || JSON.stringify(before) !== JSON.stringify(after) };
}

// ------------------------------------------------------------------ operator commands

export type OperatorCommand = { type: 'MANUAL_GREEN_REQUEST'; group: PhaseGroup } | { type: 'RETURN_TO_AUTOMATIC' };

export type CommandReason = 'JUNCTION_DEGRADED' | 'EMERGENCY_ACTIVE';

export interface CommandDecision {
  accepted: boolean;
  /** Machine-readable reason (always set when rejected; informational when accepted). */
  code: string;
  message: string;
  state: EngineState;
}

/**
 * Policy for operator intents (documented in docs/state-machine.md):
 *  - DEGRADED: all manual intents are rejected (controller state must be reconciled first).
 *  - EMERGENCY: MANUAL_GREEN_REQUEST is rejected (emergency supersedes). RETURN_TO_AUTOMATIC is accepted and cancels
 *    the stored manual intent; the emergency itself continues until the vehicle clears.
 *  - Conflicting manual commands are serialized by the junction lock; the last accepted one replaces the previous
 *    (and restarts the expiry timer). The change still goes through the full clearance sequence.
 */
export function applyOperatorCommand(input: EngineState, cmd: OperatorCommand, nowMs: number, cfg: JunctionConfig): CommandDecision {
  const s = clone(input);
  if (s.mode === 'DEGRADED') {
    return { accepted: false, code: 'JUNCTION_DEGRADED', message: 'Junction is DEGRADED; reconcile the controller before issuing manual intents', state: input };
  }
  if (cmd.type === 'MANUAL_GREEN_REQUEST') {
    if (s.mode === 'EMERGENCY') {
      return { accepted: false, code: 'EMERGENCY_ACTIVE', message: 'An emergency vehicle is being served; manual requests are rejected until it clears', state: input };
    }
    const replaced = s.manualGroup !== null && s.manualGroup !== cmd.group;
    s.mode = 'MANUAL';
    s.manualGroup = cmd.group;
    s.manualExpiresAtMs = nowMs + cfg.manual_expiry_ms;
    return { accepted: true, code: replaced ? 'MANUAL_REPLACED' : 'MANUAL_SET', message: replaced ? 'Replaced the previous manual request' : 'Manual request accepted', state: s };
  }
  // RETURN_TO_AUTOMATIC
  if (s.mode === 'EMERGENCY') {
    s.manualGroup = null;
    s.manualExpiresAtMs = null;
    return { accepted: true, code: 'EMERGENCY_CONTINUES', message: 'Manual intent cleared; emergency preemption continues until the vehicle clears', state: s };
  }
  if (s.mode === 'AUTOMATIC') return { accepted: true, code: 'ALREADY_AUTOMATIC', message: 'Already in AUTOMATIC mode', state: s };
  s.mode = 'AUTOMATIC';
  s.manualGroup = null;
  s.manualExpiresAtMs = null;
  return { accepted: true, code: 'RETURNED_TO_AUTOMATIC', message: 'Returning to automatic scheduling (via safe transition)', state: s };
}

/** Enter DEGRADED/FAIL_SAFE. Scheduling and manual intents are inhibited until reconciliation. */
export function degrade(input: EngineState, reason: string): { state: EngineState; events: DomainEvent[] } {
  const s = clone(input);
  const events: DomainEvent[] = [];
  s.needsReconcile = true;
  s.manualGroup = null;
  s.manualExpiresAtMs = null;
  if (s.mode !== 'DEGRADED') {
    events.push({ type: 'MODE_CHANGED', from: s.mode, to: 'DEGRADED', reason });
    s.mode = 'DEGRADED';
    s.degradedReason = reason;
  }
  return { state: s, events };
}
