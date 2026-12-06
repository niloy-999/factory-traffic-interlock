/**
 * Core domain types. This package is framework-independent: it must never import
 * HTTP, database, UI or Node-specific modules. Time is always passed in explicitly.
 */
export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const PHASE_GROUPS = ['NORTH_SOUTH', 'EAST_WEST'] as const;
export type PhaseGroup = (typeof PHASE_GROUPS)[number];

export type SignalState = 'RED' | 'YELLOW' | 'GREEN';
export type Stage = 'GREEN' | 'YELLOW' | 'ALL_RED';
export type JunctionMode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';

/** Ordered highest priority first. */
export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export type Signals = Record<Direction, SignalState>;

/**
 * The *desired* phase plan of a junction.
 *  - GREEN:   `group` is green, the other group red. `target` is null.
 *  - YELLOW:  `group` (outgoing) is yellow, the other group red. `target` is the next green group (or null = fail-safe hold).
 *  - ALL_RED: everything red. `group` is null. `target` is the next green group (or null = undecided / fail-safe hold).
 */
export interface Phase {
  stage: Stage;
  group: PhaseGroup | null;
  target: PhaseGroup | null;
  enteredAtMs: number;
  /** When the controller confirmed (ACKed) the command that established this stage. */
  confirmedAtMs: number | null;
}

export interface QueueEntry {
  vehicleId: string;
  vehicleType: VehicleType;
  direction: Direction;
  arrivedAtMs: number;
  sequenceNo: number;
  eventId: string;
}

export interface SchedulerWeights {
  queue: number;
  priority: number;
  wait: number;
  starvation: number;
  max_wait_sec: number;
  starvation_ref_sec: number;
  starvation_cap: number;
}

export interface JunctionConfig {
  yellow_ms: number;
  all_red_ms: number;
  min_green_ms: number;
  max_green_ms: number;
  manual_expiry_ms: number;
  ack_timeout_ms: number;
  /** If true, minimum YELLOW / ALL_RED are measured from the controller's confirmation of that stage. */
  require_controller_confirmation: boolean;
  weights: SchedulerWeights;
  priority_scores: Record<VehicleType, number>;
  phase_order: PhaseGroup[];
  controller_sim: ControllerSimConfig;
}

export interface ControllerSimConfig {
  /** AUTO_ACK: simulator ACKs after ack_delay_ms. AUTO_NACK: always NACK. MANUAL: wait for operator. SILENT: never replies. */
  behavior: 'AUTO_ACK' | 'AUTO_NACK' | 'MANUAL' | 'SILENT';
  ack_delay_ms: number;
}

/** Mandated by the assessment: configuration may never go below these. */
export const MIN_YELLOW_MS = 5000;
export const MIN_ALL_RED_MS = 2000;

export const DEFAULT_CONFIG: JunctionConfig = {
  yellow_ms: MIN_YELLOW_MS,
  all_red_ms: MIN_ALL_RED_MS,
  min_green_ms: 10_000,
  max_green_ms: 60_000,
  manual_expiry_ms: 300_000,
  ack_timeout_ms: 3_000,
  require_controller_confirmation: true,
  weights: { queue: 10, priority: 1, wait: 0.5, starvation: 20, max_wait_sec: 120, starvation_ref_sec: 60, starvation_cap: 5 },
  priority_scores: { EMERGENCY: 1000, TRUCK: 100, FORKLIFT: 30, EMPLOYEE_VEHICLE: 10 },
  phase_order: ['NORTH_SOUTH', 'EAST_WEST'],
  controller_sim: { behavior: 'AUTO_ACK', ack_delay_ms: 200 },
};

export function validateConfig(cfg: JunctionConfig): string[] {
  const errs: string[] = [];
  const posInt = (k: string, v: unknown, min: number, max = 86_400_000) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) errs.push(`${k} must be an integer in [${min}, ${max}]`);
  };
  posInt('yellow_ms', cfg.yellow_ms, MIN_YELLOW_MS);
  posInt('all_red_ms', cfg.all_red_ms, MIN_ALL_RED_MS);
  posInt('min_green_ms', cfg.min_green_ms, 0);
  posInt('max_green_ms', cfg.max_green_ms, 1000);
  posInt('manual_expiry_ms', cfg.manual_expiry_ms, 1000);
  posInt('ack_timeout_ms', cfg.ack_timeout_ms, 100, 600_000);
  if (cfg.min_green_ms > cfg.max_green_ms) errs.push('min_green_ms must be <= max_green_ms');
  const w = cfg.weights;
  for (const k of ['queue', 'priority', 'wait', 'starvation'] as const) {
    if (typeof w[k] !== 'number' || !Number.isFinite(w[k]) || w[k] < 0 || w[k] > 100_000) errs.push(`weights.${k} must be a number in [0, 100000]`);
  }
  for (const k of ['max_wait_sec', 'starvation_ref_sec', 'starvation_cap'] as const) {
    if (typeof w[k] !== 'number' || !Number.isFinite(w[k]) || w[k] <= 0 || w[k] > 86_400) errs.push(`weights.${k} must be a number in (0, 86400]`);
  }
  for (const t of VEHICLE_TYPES) {
    const v = cfg.priority_scores[t];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) errs.push(`priority_scores.${t} must be a non-negative number`);
  }
  const order = cfg.phase_order;
  if (!Array.isArray(order) || order.length !== 2 || new Set(order).size !== 2 || !order.every((g) => (PHASE_GROUPS as readonly string[]).includes(g))) {
    errs.push('phase_order must contain NORTH_SOUTH and EAST_WEST exactly once');
  }
  if (!['AUTO_ACK', 'AUTO_NACK', 'MANUAL', 'SILENT'].includes(cfg.controller_sim?.behavior)) errs.push('controller_sim.behavior invalid');
  posInt('controller_sim.ack_delay_ms', cfg.controller_sim?.ack_delay_ms, 0, 600_000);
  return errs;
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

export function mergeConfig(base: JunctionConfig, patch: DeepPartial<JunctionConfig>): JunctionConfig {
  return {
    ...base,
    ...(patch as object),
    weights: { ...base.weights, ...(patch.weights ?? {}) },
    priority_scores: { ...base.priority_scores, ...(patch.priority_scores ?? {}) },
    controller_sim: { ...base.controller_sim, ...(patch.controller_sim ?? {}) },
    phase_order: (patch.phase_order as PhaseGroup[] | undefined) ?? base.phase_order,
  } as JunctionConfig;
}

export function groupOf(direction: Direction): PhaseGroup {
  return direction === 'NORTH' || direction === 'SOUTH' ? 'NORTH_SOUTH' : 'EAST_WEST';
}

export function otherGroup(group: PhaseGroup): PhaseGroup {
  return group === 'NORTH_SOUTH' ? 'EAST_WEST' : 'NORTH_SOUTH';
}

export function directionsOf(group: PhaseGroup): [Direction, Direction] {
  return group === 'NORTH_SOUTH' ? ['NORTH', 'SOUTH'] : ['EAST', 'WEST'];
}
