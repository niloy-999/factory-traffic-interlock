import type { Direction, JunctionConfig, Phase, Signals, SignalState } from './types.ts';
import { DIRECTIONS, directionsOf, groupOf } from './types.ts';

export class SafetyViolation extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SafetyViolation';
    this.code = code;
  }
}

/** Derive the desired per-direction signals for a phase. This is the ONLY way signals are produced. */
export function signalsForPhase(phase: Phase): Signals {
  const s: Signals = { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' };
  if (phase.stage === 'ALL_RED' || phase.group === null) return s;
  const v: SignalState = phase.stage === 'GREEN' ? 'GREEN' : 'YELLOW';
  for (const d of directionsOf(phase.group)) s[d] = v;
  return s;
}

/**
 * Central safety invariant check. Returns the list of violations (empty == safe).
 *  1. NORTH+SOUTH and EAST+WEST must never both be non-RED (so never both GREEN, and never GREEN vs YELLOW).
 *  2. Paired directions must always show the same state.
 */
export function signalViolations(signals: Signals): string[] {
  const v: string[] = [];
  const ns = [signals.NORTH, signals.SOUTH];
  const ew = [signals.EAST, signals.WEST];
  if (signals.NORTH !== signals.SOUTH) v.push('NORTH and SOUTH must show the same state');
  if (signals.EAST !== signals.WEST) v.push('EAST and WEST must show the same state');
  const nsActive = ns.some((x) => x !== 'RED');
  const ewActive = ew.some((x) => x !== 'RED');
  if (nsActive && ewActive) v.push('conflicting phases are both non-RED');
  if (ns.includes('GREEN') && ew.includes('GREEN')) v.push('NORTH_SOUTH and EAST_WEST are both GREEN');
  for (const d of DIRECTIONS) if (!['RED', 'YELLOW', 'GREEN'].includes(signals[d])) v.push(`invalid signal for ${d}`);
  return v;
}

export function assertSignalsSafe(signals: Signals): void {
  const v = signalViolations(signals);
  if (v.length) throw new SafetyViolation('UNSAFE_SIGNALS', v.join('; '));
}

export function assertPhaseSafe(phase: Phase): void {
  if (phase.stage === 'GREEN' && (phase.group === null || phase.target !== null)) throw new SafetyViolation('BAD_GREEN', 'GREEN requires a group and no target');
  if (phase.stage === 'YELLOW' && phase.group === null) throw new SafetyViolation('BAD_YELLOW', 'YELLOW requires an outgoing group');
  if (phase.stage === 'YELLOW' && phase.target !== null && phase.target === phase.group) throw new SafetyViolation('BAD_YELLOW', 'YELLOW target must differ from outgoing group');
  if (phase.stage === 'ALL_RED' && phase.group !== null) throw new SafetyViolation('BAD_ALL_RED', 'ALL_RED has no group');
  assertSignalsSafe(signalsForPhase(phase));
}

/** Minimum dwell time for the stage a phase is currently in. GREEN has no hard minimum here (min-green is scheduling policy). */
export function stageMinMs(stage: Phase['stage'], cfg: JunctionConfig): number {
  return stage === 'YELLOW' ? cfg.yellow_ms : stage === 'ALL_RED' ? cfg.all_red_ms : 0;
}

/**
 * Has the current YELLOW / ALL_RED stage lasted its mandatory minimum?
 * With controller confirmation required the clock starts at the controller's ACK, so the *actual*
 * stage lasts at least the minimum even if the controller was slow to execute.
 * `timerOnly` is used by fail-safe handling, where confirmation can no longer be expected.
 */
export function stageElapsed(phase: Phase, nowMs: number, cfg: JunctionConfig, timerOnly = false): boolean {
  const min = stageMinMs(phase.stage, cfg);
  const base = cfg.require_controller_confirmation && !timerOnly ? phase.confirmedAtMs : phase.enteredAtMs;
  if (base === null) return false;
  return nowMs - base >= min;
}

/** Validate a proposed phase transition. Throws SafetyViolation if it is illegal or premature. */
export function assertLegalTransition(from: Phase, to: Phase, nowMs: number, cfg: JunctionConfig, timerOnly = false): void {
  assertPhaseSafe(to);
  if (from.stage === 'GREEN' && to.stage === 'GREEN') {
    throw new SafetyViolation('GREEN_TO_GREEN', 'direct GREEN -> GREEN transitions are forbidden');
  }
  if (from.stage === 'GREEN' && to.stage === 'YELLOW') {
    if (to.group !== from.group) throw new SafetyViolation('BAD_YELLOW', 'YELLOW must be on the group that was GREEN');
    return;
  }
  if (from.stage === 'GREEN' && to.stage === 'ALL_RED') throw new SafetyViolation('SKIPPED_YELLOW', 'GREEN -> ALL_RED skips YELLOW');
  if (from.stage === 'YELLOW' && to.stage === 'GREEN') throw new SafetyViolation('SKIPPED_ALL_RED', 'YELLOW -> GREEN skips ALL_RED');
  if (from.stage === 'YELLOW' && to.stage === 'ALL_RED') {
    if (!stageElapsed(from, nowMs, cfg, timerOnly)) throw new SafetyViolation('YELLOW_TOO_SHORT', `YELLOW must last at least ${cfg.yellow_ms}ms`);
    if (to.target !== from.target) throw new SafetyViolation('TARGET_CHANGED', 'target may only be changed while staying in a stage');
    return;
  }
  if (from.stage === 'ALL_RED' && to.stage === 'GREEN') {
    if (from.target === null || to.group !== from.target) throw new SafetyViolation('NO_TARGET', 'GREEN must be the group targeted during ALL_RED');
    if (!stageElapsed(from, nowMs, cfg, timerOnly)) throw new SafetyViolation('ALL_RED_TOO_SHORT', `ALL_RED must last at least ${cfg.all_red_ms}ms`);
    return;
  }
  if (from.stage === 'ALL_RED' && to.stage === 'YELLOW') throw new SafetyViolation('ILLEGAL', 'ALL_RED -> YELLOW is not a legal transition');
  if (from.stage === to.stage) throw new SafetyViolation('NOT_A_TRANSITION', `${from.stage} -> ${to.stage} is not a stage change`);
  throw new SafetyViolation('ILLEGAL', `${from.stage} -> ${to.stage} is not legal`);
}

/**
 * Validate that `to` is a legal successor of the persisted phase `from`, allowing for a retarget that happened in the
 * same operation. Retargeting changes only the *next* green group and never any signal, so it is always safe; what
 * must hold is the stage order, the minimum dwell times, and that GREEN is the group that was targeted.
 */
export function assertLegalStageChange(from: Phase, to: Phase, nowMs: number, cfg: JunctionConfig, timerOnly = false): void {
  const normalised: Phase = {
    ...from,
    target: from.stage === 'GREEN' ? null : to.stage === 'ALL_RED' ? to.target : to.stage === 'GREEN' ? to.group : from.target,
  };
  assertLegalTransition(normalised, to, nowMs, cfg, timerOnly);
}

export { groupOf };
export type { Direction };
