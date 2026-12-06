import { DEFAULT_CONFIG, evaluate, initialPhase, mergeConfig, signalsForPhase, signalViolations } from '../../src/domain/index.ts';
import type { EngineState, JunctionConfig, QueueEntry, VehicleType, Direction, DomainEvent } from '../../src/domain/index.ts';

export const timerCfg: JunctionConfig = mergeConfig(DEFAULT_CONFIG, { require_controller_confirmation: false });
export const confirmCfg: JunctionConfig = DEFAULT_CONFIG;

export function freshState(now: number, cfg: JunctionConfig = timerCfg): EngineState {
  return { mode: 'AUTOMATIC', phase: initialPhase(now, cfg), manualGroup: null, manualExpiresAtMs: null, needsReconcile: false, degradedReason: null };
}

export function entry(vehicleId: string, vehicleType: VehicleType, direction: Direction, arrivedAtMs: number, seq = 1): QueueEntry {
  return { vehicleId, vehicleType, direction, arrivedAtMs, sequenceNo: seq, eventId: `e-${vehicleId}-${seq}` };
}

export interface Step { t: number; state: EngineState; events: DomainEvent[] }

/** Advance simulated time in `stepMs` increments, evaluating at each step; optionally auto-confirm stages like a healthy controller. */
export function run(
  state: EngineState, entries: QueueEntry[], from: number, to: number, cfg: JunctionConfig = timerCfg,
  opts: { stepMs?: number; autoConfirm?: boolean; health?: { actualKnown: boolean; actualMatchesDesired: boolean } } = {},
): Step[] {
  const stepMs = opts.stepMs ?? 250;
  const out: Step[] = [];
  let s = state;
  for (let t = from; t <= to; t += stepMs) {
    const r = evaluate(s, opts.health ?? { actualKnown: true, actualMatchesDesired: true }, entries, t, cfg);
    s = r.state;
    if (opts.autoConfirm && s.phase.confirmedAtMs === null) s = { ...s, phase: { ...s.phase, confirmedAtMs: s.phase.enteredAtMs } };
    for (const v of signalViolations(signalsForPhase(s.phase))) throw new Error(`UNSAFE at t=${t}: ${v}`);
    out.push({ t, state: s, events: r.events });
  }
  return out;
}

export const stages = (steps: Step[]) => steps.filter((x) => x.events.some((e) => e.type === 'STAGE_CHANGED')).map((x) => `${x.t}:${x.state.phase.stage}${x.state.phase.group ?? ''}`);
