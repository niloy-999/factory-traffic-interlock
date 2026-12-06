import type { JunctionConfig, PhaseGroup, QueueEntry } from './types.ts';
import { PHASE_GROUPS } from './types.ts';
import { groupSummary } from './queue.ts';
import type { GroupSummary } from './queue.ts';

/**
 * score(g) = Wq * queue_count + Wp * highest_priority + Wt * min(oldest_wait_s, max_wait_s) + Ws * starvation
 *            starvation = min(oldest_wait_s / starvation_ref_s, starvation_cap)
 *
 * All arithmetic is done in integer "milli-points" (floor division) so two equal inputs always give
 * bit-identical scores and ties are resolved deterministically.
 */
export interface ScoreBreakdown {
  group: PhaseGroup;
  count: number;
  queueMilli: number;
  priorityMilli: number;
  waitMilli: number;
  starvationMilli: number;
  totalMilli: number;
  oldestWaitMs: number;
}

const M = 1000;

export function scoreGroup(s: GroupSummary, cfg: JunctionConfig): ScoreBreakdown {
  const w = cfg.weights;
  const wq = Math.round(w.queue * M);
  const wp = Math.round(w.priority * M);
  const wt = Math.round(w.wait * M);
  const ws = Math.round(w.starvation * M);
  const maxWaitMs = Math.round(w.max_wait_sec * 1000);
  const refMs = Math.max(1, Math.round(w.starvation_ref_sec * 1000));
  const capMilli = Math.round(w.starvation_cap * M);

  const queueMilli = wq * s.count;
  const priorityMilli = wp * s.highestPriority;
  const waitMilli = Math.floor((wt * Math.min(s.oldestWaitMs, maxWaitMs)) / 1000);
  const starvationFactorMilli = Math.min(Math.floor((s.oldestWaitMs * M) / refMs), capMilli);
  const starvationMilli = Math.floor((ws * starvationFactorMilli) / M);
  return {
    group: s.group,
    count: s.count,
    queueMilli,
    priorityMilli,
    waitMilli,
    starvationMilli,
    totalMilli: queueMilli + priorityMilli + waitMilli + starvationMilli,
    oldestWaitMs: s.oldestWaitMs,
  };
}

export function scoreAll(entries: readonly QueueEntry[], nowMs: number, cfg: JunctionConfig): Record<PhaseGroup, ScoreBreakdown> {
  const out = {} as Record<PhaseGroup, ScoreBreakdown>;
  for (const g of PHASE_GROUPS) out[g] = scoreGroup(groupSummary(entries, g, nowMs, cfg), cfg);
  return out;
}

/** Highest score, then oldest wait, then the configured phase order. Only groups with waiting vehicles are eligible. */
export function compareScores(a: ScoreBreakdown, b: ScoreBreakdown, cfg: JunctionConfig): number {
  if (a.totalMilli !== b.totalMilli) return b.totalMilli - a.totalMilli;
  if (a.oldestWaitMs !== b.oldestWaitMs) return b.oldestWaitMs - a.oldestWaitMs;
  return cfg.phase_order.indexOf(a.group) - cfg.phase_order.indexOf(b.group);
}

/** Best group among those with waiting traffic; null when nobody is waiting. */
export function chooseGroup(scores: Record<PhaseGroup, ScoreBreakdown>, cfg: JunctionConfig): PhaseGroup | null {
  const eligible = (PHASE_GROUPS as readonly PhaseGroup[]).map((g) => scores[g]).filter((s) => s.count > 0);
  if (!eligible.length) return null;
  eligible.sort((a, b) => compareScores(a, b, cfg));
  return eligible[0]!.group;
}
