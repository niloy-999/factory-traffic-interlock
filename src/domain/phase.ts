import type { JunctionConfig, Phase, PhaseGroup } from './types.ts';
import { assertLegalTransition, stageElapsed } from './safety.ts';

/** A freshly created junction starts in ALL_RED with no target; the first green is chosen after the minimum ALL_RED. */
export function initialPhase(nowMs: number, cfg: JunctionConfig): Phase {
  return { stage: 'ALL_RED', group: null, target: null, enteredAtMs: nowMs, confirmedAtMs: cfg.require_controller_confirmation ? null : nowMs };
}

function entered(stage: Phase['stage'], group: PhaseGroup | null, target: PhaseGroup | null, nowMs: number, cfg: JunctionConfig): Phase {
  return { stage, group, target, enteredAtMs: nowMs, confirmedAtMs: cfg.require_controller_confirmation ? null : nowMs };
}

/** Start the mandatory clearance sequence: GREEN(g) -> YELLOW(g, target). */
export function beginChange(from: Phase, target: PhaseGroup | null, nowMs: number, cfg: JunctionConfig): Phase {
  const to = entered('YELLOW', from.group, target, nowMs, cfg);
  assertLegalTransition(from, to, nowMs, cfg);
  return to;
}

/** YELLOW -> ALL_RED or ALL_RED -> GREEN once the stage minimum has elapsed. Returns null if not yet due. */
export function advance(from: Phase, nowMs: number, cfg: JunctionConfig, timerOnly = false): Phase | null {
  if (from.stage === 'YELLOW') {
    if (!stageElapsed(from, nowMs, cfg, timerOnly)) return null;
    const to = entered('ALL_RED', null, from.target, nowMs, cfg);
    assertLegalTransition(from, to, nowMs, cfg, timerOnly);
    return to;
  }
  if (from.stage === 'ALL_RED') {
    if (from.target === null || !stageElapsed(from, nowMs, cfg, timerOnly)) return null;
    const to = entered('GREEN', from.target, null, nowMs, cfg);
    assertLegalTransition(from, to, nowMs, cfg, timerOnly);
    return to;
  }
  return null;
}

/** Change the *next* green group while in YELLOW/ALL_RED. Never alters signals, so it is always safe. */
export function retarget(from: Phase, target: PhaseGroup | null): Phase {
  if (from.stage === 'GREEN') throw new Error('cannot retarget a GREEN phase');
  if (from.stage === 'YELLOW' && target !== null && target === from.group) {
    // Returning to the outgoing group still goes via ALL_RED (no YELLOW -> GREEN shortcut).
    return { ...from, target };
  }
  return { ...from, target };
}
