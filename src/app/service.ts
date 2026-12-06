import { randomUUID } from 'node:crypto';
import type { DB } from '../infra/db.ts';
import { isUniqueViolation, tx } from '../infra/db.ts';
import type { Clock } from '../infra/clock.ts';
import type { ControllerAdapter, ControllerCommand } from '../infra/adapter.ts';
import { SimulatedControllerAdapter } from '../infra/adapter.ts';
import {
  DEFAULT_CONFIG, applyOperatorCommand, assertLegalStageChange, assertPhaseSafe, assertSignalsSafe, decideTelemetry, degrade, directionCounts, evaluate,
  groupOf, initialPhase, mergeConfig, oldestEmergency, scoreAll, signalsForPhase, signalViolations, stageMinMs, validateConfig,
} from '../domain/index.ts';
import type {
  Direction, DomainEvent, EngineState, JunctionConfig, JunctionMode, PhaseGroup, QueueEntry, Signals, TelemetryType, VehicleType,
} from '../domain/index.ts';
import { AppError, badRequest, conflict, notFound } from './errors.ts';

export interface Meta { actor: string; correlationId: string }

interface JunctionRow { id: string; code: string; name: string; cfg: JunctionConfig; createdAt: number }

export interface FullState {
  version: number;
  engine: EngineState;
  desired: Signals;
  actual: Signals;
  actualKnown: boolean;
  controllerStatus: 'ONLINE' | 'OFFLINE';
  lastCmdSeq: number;
  updatedAt: number;
}

type Row = Record<string, any>;
const j = JSON.stringify;
const eq = (a: unknown, b: unknown) => j(a) === j(b);
const ALL_RED: Signals = { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' };
const ACTIVE_CMD = "('PENDING','SENT')";

export interface TelemetryInput {
  event_id: string; junction_id: string; vehicle_id: string; vehicle_type: VehicleType; event_type: TelemetryType;
  direction: Direction; sequence_no: number; timestamp: string;
}
export type OperatorCommandInput =
  | { type: 'MANUAL_GREEN_REQUEST'; group: PhaseGroup; command_id?: string }
  | { type: 'RETURN_TO_AUTOMATIC'; command_id?: string }
  | { type: 'RECONCILE_CONTROLLER'; command_id?: string };

export interface HistoryFilter {
  type?: string; direction?: string; mode?: string; outcome?: string; actor?: string; q?: string; from?: number; to?: number; limit: number; offset: number;
}

export interface AppOptions { adapter?: ControllerAdapter; workerId?: string; leaseMs?: number; maxOutboxAttempts?: number }

export class App {
  db: DB;
  clock: Clock;
  adapter: ControllerAdapter;
  workerId: string;
  leaseMs: number;
  maxAttempts: number;
  /** Optional hook (set by the embedded worker) so that HTTP mutations wake the worker immediately. */
  onMutation: (() => void) | null = null;

  constructor(db: DB, clock: Clock, opts: AppOptions = {}) {
    this.db = db;
    this.clock = clock;
    this.adapter = opts.adapter ?? new SimulatedControllerAdapter();
    this.workerId = opts.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.maxAttempts = opts.maxOutboxAttempts ?? 5;
  }

  // ------------------------------------------------------------------ loading helpers

  junctionRow(idOrCode: string): JunctionRow {
    const r = this.db.prepare('SELECT * FROM junctions WHERE id = ? OR code = ?').get(idOrCode, idOrCode) as Row | undefined;
    if (!r) throw notFound(`Junction '${idOrCode}'`);
    return { id: r.id, code: r.code, name: r.name, cfg: JSON.parse(r.config_json), createdAt: r.created_at };
  }

  readState(id: string): FullState {
    const r = this.db.prepare('SELECT * FROM junction_state WHERE junction_id = ?').get(id) as Row | undefined;
    if (!r) throw notFound('Junction state');
    return {
      version: r.version,
      engine: {
        mode: r.mode,
        phase: { stage: r.stage, group: r.phase_group, target: r.target_group, enteredAtMs: r.stage_entered_at, confirmedAtMs: r.stage_confirmed_at },
        manualGroup: r.manual_group,
        manualExpiresAtMs: r.manual_expires_at,
        needsReconcile: !!r.needs_reconcile,
        degradedReason: r.degraded_reason,
      },
      desired: JSON.parse(r.desired_json),
      actual: JSON.parse(r.actual_json),
      actualKnown: !!r.actual_known,
      controllerStatus: r.controller_status,
      lastCmdSeq: r.last_cmd_seq,
      updatedAt: r.updated_at,
    };
  }

  queueEntries(junctionId: string): QueueEntry[] {
    const rows = this.db.prepare('SELECT * FROM vehicle_queue WHERE junction_id = ? ORDER BY arrived_at, vehicle_id').all(junctionId) as Row[];
    return rows.map((r) => ({ vehicleId: r.vehicle_id, vehicleType: r.vehicle_type, direction: r.direction, arrivedAtMs: r.arrived_at, sequenceNo: r.sequence_no, eventId: r.event_id }));
  }

  /** Persist state with all central safety checks and the optimistic version guard. */
  writeState(jr: JunctionRow, prev: FullState, next: FullState, now: number): void {
    assertPhaseSafe(next.engine.phase);
    assertSignalsSafe(next.desired);
    if (!eq(next.desired, signalsForPhase(next.engine.phase))) {
      throw new AppError(500, 'SAFETY_VIOLATION', 'desired signals do not match the phase plan');
    }
    if (prev.engine.phase.stage !== next.engine.phase.stage) {
      const timerOnly = prev.engine.mode === 'DEGRADED' || next.engine.mode === 'DEGRADED';
      assertLegalStageChange(prev.engine.phase, next.engine.phase, now, jr.cfg, timerOnly);
    }
    const p = next.engine.phase;
    const res = this.db.prepare(
      `UPDATE junction_state SET version = version + 1, mode = ?, stage = ?, phase_group = ?, target_group = ?, stage_entered_at = ?, stage_confirmed_at = ?,
         manual_group = ?, manual_expires_at = ?, needs_reconcile = ?, degraded_reason = ?, desired_json = ?, actual_json = ?, actual_known = ?,
         controller_status = ?, last_cmd_seq = ?, updated_at = ? WHERE junction_id = ? AND version = ?`,
    ).run(
      next.engine.mode, p.stage, p.group, p.target, p.enteredAtMs, p.confirmedAtMs, next.engine.manualGroup, next.engine.manualExpiresAtMs,
      next.engine.needsReconcile ? 1 : 0, next.engine.degradedReason, j(next.desired), j(next.actual), next.actualKnown ? 1 : 0,
      next.controllerStatus, next.lastCmdSeq, now, jr.id, prev.version,
    );
    if (res.changes !== 1) throw conflict('VERSION_CONFLICT', 'junction state changed concurrently');
    next.version = prev.version + 1;
    next.updatedAt = now;
  }

  // ------------------------------------------------------------------ operation context (lives inside one transaction)

  private begin(idOrCode: string, meta: Meta): Op {
    const jr = this.junctionRow(idOrCode);
    return new Op(this, jr, this.readState(jr.id), this.clock.now(), meta);
  }

  private done(): void {
    this.onMutation?.();
  }

  // ------------------------------------------------------------------ junction management

  createJunction(input: { code: string; name: string; config?: Record<string, unknown> }, meta: Meta) {
    const out = tx(this.db, () => {
      const now = this.clock.now();
      const cfg = mergeConfig(DEFAULT_CONFIG, (input.config ?? {}) as never);
      const errs = validateConfig(cfg);
      if (errs.length) throw badRequest('invalid junction configuration', errs);
      const id = `jct_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      try {
        this.db.prepare('INSERT INTO junctions (id, code, name, config_json, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(id, input.code, input.name, j(cfg), now, now);
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict('JUNCTION_CODE_EXISTS', `junction code '${input.code}' already exists`);
        throw e;
      }
      const phase = initialPhase(now, cfg);
      this.db.prepare(
        `INSERT INTO junction_state (junction_id, version, mode, stage, phase_group, target_group, stage_entered_at, stage_confirmed_at, desired_json, actual_json, actual_known, controller_status, last_cmd_seq, updated_at)
         VALUES (?,1,'AUTOMATIC','ALL_RED',NULL,NULL,?,?,?,?,0,'ONLINE',0,?)`,
      ).run(id, phase.enteredAtMs, phase.confirmedAtMs, j(ALL_RED), j(ALL_RED), now);
      const op = this.begin(id, meta);
      op.audit('JUNCTION_CREATED', 'APPLIED', { after: { code: input.code, name: input.name, config: cfg } });
      op.issue('STAGE', 'initial ALL_RED');
      op.commit(true);
      return this.stateView(id);
    });
    this.done();
    return out;
  }

  updateConfig(idOrCode: string, patch: Record<string, unknown>, meta: Meta) {
    const out = tx(this.db, () => {
      const op = this.begin(idOrCode, meta);
      const merged = mergeConfig(op.j.cfg, patch as never);
      const errs = validateConfig(merged);
      if (errs.length) throw badRequest('invalid junction configuration', errs);
      const keys = Object.keys(patch);
      const onlySim = keys.every((k) => k === 'controller_sim');
      if (!onlySim && op.st.engine.phase.stage !== 'GREEN' && op.st.engine.mode !== 'DEGRADED') {
        throw conflict('TRANSITION_IN_PROGRESS', `configuration cannot change while the junction is in ${op.st.engine.phase.stage}; wait for GREEN`);
      }
      this.db.prepare('UPDATE junctions SET config_json = ?, updated_at = ? WHERE id = ?').run(j(merged), op.now, op.j.id);
      op.audit('CONFIG_UPDATED', 'APPLIED', { before: op.j.cfg, after: merged, reason: `changed: ${keys.join(', ')}` });
      op.j.cfg = merged;
      op.commit(true);
      return this.stateView(op.j.id);
    });
    this.done();
    return out;
  }

  listJunctions() {
    const rows = this.db.prepare('SELECT id FROM junctions ORDER BY created_at, code').all() as Row[];
    return rows.map((r) => {
      const jr = this.junctionRow(r.id);
      const st = this.readState(jr.id);
      const q = this.queueEntries(jr.id);
      return {
        id: jr.id, code: jr.code, name: jr.name, mode: st.engine.mode, stage: st.engine.phase.stage, group: st.engine.phase.group,
        controller_status: st.controllerStatus, actual_known: st.actualKnown, queued: q.length, emergencies: q.filter((e) => e.vehicleType === 'EMERGENCY').length,
        degraded_reason: st.engine.degradedReason, version: st.version,
      };
    });
  }

  getJunction(idOrCode: string) {
    const jr = this.junctionRow(idOrCode);
    return { id: jr.id, code: jr.code, name: jr.name, config: jr.cfg, created_at: new Date(jr.createdAt).toISOString() };
  }

  // ------------------------------------------------------------------ views

  stateView(idOrCode: string) {
    const jr = this.junctionRow(idOrCode);
    const st = this.readState(jr.id);
    const p = st.engine.phase;
    const base = jr.cfg.require_controller_confirmation ? p.confirmedAtMs : p.enteredAtMs;
    const min = stageMinMs(p.stage, jr.cfg);
    const q = this.queueEntries(jr.id);
    const em = oldestEmergency(q);
    const timeline = (this.db.prepare("SELECT ts, reason, before_json, after_json FROM audit_events WHERE junction_id = ? AND type = 'STAGE_CHANGED' ORDER BY id DESC LIMIT 12").all(jr.id) as Row[]).map((r) => ({
      at: new Date(r.ts).toISOString(), reason: r.reason, from: JSON.parse(r.before_json ?? 'null'), to: JSON.parse(r.after_json ?? 'null'),
    }));
    return {
      junction: { id: jr.id, code: jr.code, name: jr.name },
      version: st.version,
      mode: st.engine.mode,
      phase: {
        stage: p.stage, group: p.group, target: p.target,
        entered_at: new Date(p.enteredAtMs).toISOString(),
        confirmed_at: p.confirmedAtMs === null ? null : new Date(p.confirmedAtMs).toISOString(),
        minimum_ms: min,
        minimum_ends_at: min > 0 && base !== null ? new Date(base + min).toISOString() : null,
        awaiting_controller_confirmation: jr.cfg.require_controller_confirmation && p.confirmedAtMs === null,
      },
      desired_state: st.desired,
      actual_state: st.actualKnown ? st.actual : null,
      last_known_actual_state: st.actual,
      actual_known: st.actualKnown,
      diverged: st.actualKnown && !eq(st.actual, st.desired),
      controller: { status: st.controllerStatus, behavior: jr.cfg.controller_sim.behavior, ack_delay_ms: jr.cfg.controller_sim.ack_delay_ms },
      manual: st.engine.manualGroup ? { group: st.engine.manualGroup, expires_at: new Date(st.engine.manualExpiresAtMs!).toISOString() } : null,
      degraded: { active: st.engine.mode === 'DEGRADED', reason: st.engine.degradedReason, needs_reconcile: st.engine.needsReconcile },
      emergency: em ? { vehicle_id: em.vehicleId, direction: em.direction, group: groupOf(em.direction) } : null,
      queue_counts: directionCounts(q),
      last_command_seq: st.lastCmdSeq,
      timeline,
      server_time: new Date(this.clock.now()).toISOString(),
    };
  }

  queuesView(idOrCode: string) {
    const jr = this.junctionRow(idOrCode);
    const now = this.clock.now();
    const q = this.queueEntries(jr.id);
    const scores = scoreAll(q, now, jr.cfg);
    const by: Record<Direction, unknown[]> = { NORTH: [], SOUTH: [], EAST: [], WEST: [] };
    for (const e of q) {
      by[e.direction].push({ vehicle_id: e.vehicleId, vehicle_type: e.vehicleType, arrived_at: new Date(e.arrivedAtMs).toISOString(), wait_ms: Math.max(0, now - e.arrivedAtMs), sequence_no: e.sequenceNo, event_id: e.eventId });
    }
    return {
      junction_id: jr.id,
      counts: directionCounts(q),
      total: q.length,
      queues: by,
      scores: Object.fromEntries(Object.values(scores).map((s) => [s.group, {
        count: s.count, total: s.totalMilli / 1000, queue: s.queueMilli / 1000, priority: s.priorityMilli / 1000, wait: s.waitMilli / 1000, starvation: s.starvationMilli / 1000, oldest_wait_ms: s.oldestWaitMs,
      }])),
    };
  }

  controllerView(idOrCode: string) {
    const jr = this.junctionRow(idOrCode);
    const st = this.readState(jr.id);
    const cmd = (r: Row) => ({
      command_id: r.command_id, cmd_seq: r.cmd_seq, kind: r.kind, stage: r.stage, target: JSON.parse(r.target_json), status: r.status,
      issued_at: new Date(r.issued_at).toISOString(), sent_at: r.sent_at ? new Date(r.sent_at).toISOString() : null, deadline_at: new Date(r.deadline_at).toISOString(),
      resolved_at: r.resolved_at ? new Date(r.resolved_at).toISOString() : null, correlation_id: r.correlation_id, detail: r.detail,
      is_latest: r.cmd_seq === st.lastCmdSeq,
    });
    const commands = (this.db.prepare('SELECT * FROM controller_commands WHERE junction_id = ? ORDER BY cmd_seq DESC LIMIT 30').all(jr.id) as Row[]).map(cmd);
    const acks = (this.db.prepare('SELECT * FROM controller_acks WHERE junction_id = ? ORDER BY id DESC LIMIT 30').all(jr.id) as Row[]).map((r) => ({
      id: r.id, command_id: r.command_id, result: r.result, source: r.source, received_at: new Date(r.received_at).toISOString(), accepted: !!r.accepted, reason: r.reason,
      reported: r.reported_json ? JSON.parse(r.reported_json) : null,
    }));
    const scheduled = (this.db.prepare("SELECT id, kind, payload_json, available_at, attempts FROM outbox_events WHERE junction_id = ? AND processed_at IS NULL ORDER BY id").all(jr.id) as Row[]).map((r) => ({
      id: r.id, kind: r.kind, payload: JSON.parse(r.payload_json), available_at: new Date(r.available_at).toISOString(), attempts: r.attempts,
    }));
    return {
      junction_id: jr.id, status: st.controllerStatus, behavior: jr.cfg.controller_sim.behavior, ack_delay_ms: jr.cfg.controller_sim.ack_delay_ms,
      ack_timeout_ms: jr.cfg.ack_timeout_ms, desired_state: st.desired, actual_state: st.actualKnown ? st.actual : null, actual_known: st.actualKnown,
      diverged: st.actualKnown && !eq(st.actual, st.desired), pending_commands: commands.filter((c) => c.status === 'PENDING' || c.status === 'SENT'),
      commands, acks, scheduled_work: scheduled,
    };
  }

  history(idOrCode: string, f: HistoryFilter) {
    const jr = this.junctionRow(idOrCode);
    const where: string[] = ['junction_id = ?'];
    const args: (string | number)[] = [jr.id];
    const add = (cond: string, v: string | number | undefined) => { if (v !== undefined && v !== '') { where.push(cond); args.push(v); } };
    add('type = ?', f.type); add('direction = ?', f.direction); add('mode = ?', f.mode); add('outcome = ?', f.outcome); add('actor = ?', f.actor);
    add('ts >= ?', f.from); add('ts <= ?', f.to);
    if (f.q) {
      where.push("(type LIKE ? ESCAPE '\\' OR actor LIKE ? ESCAPE '\\' OR reason LIKE ? ESCAPE '\\' OR event_id LIKE ? ESCAPE '\\' OR command_id LIKE ? ESCAPE '\\' OR correlation_id LIKE ? ESCAPE '\\' OR after_json LIKE ? ESCAPE '\\')");
      const like = `%${f.q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
      for (let i = 0; i < 7; i++) args.push(like);
    }
    const w = where.join(' AND ');
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE ${w}`).get(...args) as Row).n as number;
    const rows = this.db.prepare(`SELECT * FROM audit_events WHERE ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, f.limit, f.offset) as Row[];
    return {
      total, limit: f.limit, offset: f.offset,
      items: rows.map((r) => ({
        id: r.id, event_id: r.event_id, junction_id: r.junction_id, timestamp: new Date(r.ts).toISOString(), type: r.type, actor: r.actor, direction: r.direction, mode: r.mode,
        outcome: r.outcome, correlation_id: r.correlation_id, command_id: r.command_id, reason: r.reason,
        before: r.before_json ? JSON.parse(r.before_json) : null, after: r.after_json ? JSON.parse(r.after_json) : null,
      })),
    };
  }

  overview() {
    const list = this.listJunctions();
    const pending = (this.db.prepare(`SELECT COUNT(*) AS n FROM controller_commands WHERE status IN ${ACTIVE_CMD}`).get() as Row).n as number;
    const outbox = (this.db.prepare('SELECT COUNT(*) AS n FROM outbox_events WHERE processed_at IS NULL').get() as Row).n as number;
    const recent = (this.db.prepare('SELECT a.id, a.event_id, a.ts, a.type, a.outcome, a.actor, a.reason, j.code AS junction_code FROM audit_events a LEFT JOIN junctions j ON j.id = a.junction_id ORDER BY a.id DESC LIMIT 15').all() as Row[]).map((r) => ({
      id: r.id, event_id: r.event_id, timestamp: new Date(r.ts).toISOString(), type: r.type, outcome: r.outcome, actor: r.actor, reason: r.reason, junction_code: r.junction_code,
    }));
    return {
      totals: {
        junctions: list.length, healthy: list.filter((x) => x.mode !== 'DEGRADED').length, degraded: list.filter((x) => x.mode === 'DEGRADED').length,
        queued_vehicles: list.reduce((a, x) => a + x.queued, 0), active_emergencies: list.reduce((a, x) => a + x.emergencies, 0), pending_controller_commands: pending,
        controllers_offline: list.filter((x) => x.controller_status === 'OFFLINE').length, outbox_backlog: outbox,
      },
      junctions: list,
      recent_events: recent,
      health: { database: 'UP', worker: 'UP', api: 'UP' },
      server_time: new Date(this.clock.now()).toISOString(),
    };
  }

  /** Cheap change-detector used by the SSE endpoint. */
  changeToken(idOrCode?: string): string {
    if (idOrCode) {
      const jr = this.junctionRow(idOrCode);
      const v = (this.db.prepare('SELECT version FROM junction_state WHERE junction_id = ?').get(jr.id) as Row).version;
      const a = (this.db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM audit_events WHERE junction_id = ?').get(jr.id) as Row).m;
      return `${v}.${a}`;
    }
    const v = (this.db.prepare('SELECT COALESCE(SUM(version),0) AS s FROM junction_state').get() as Row).s;
    const a = (this.db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM audit_events').get() as Row).m;
    return `${v}.${a}`;
  }

  // ------------------------------------------------------------------ telemetry

  ingestTelemetry(input: TelemetryInput, meta: Meta) {
    const attempt = () => tx(this.db, () => {
      const jr = this.junctionRow(input.junction_id);
      const existing = this.db.prepare('SELECT * FROM telemetry_events WHERE event_id = ?').get(input.event_id) as Row | undefined;
      if (existing) {
        const same = existing.junction_id === jr.id && existing.vehicle_id === input.vehicle_id && existing.vehicle_type === input.vehicle_type &&
          existing.event_type === input.event_type && existing.direction === input.direction && existing.sequence_no === input.sequence_no;
        if (!same) throw conflict('EVENT_ID_CONFLICT', `event_id '${input.event_id}' was already used with a different payload`);
        return {
          duplicate: true, event_id: input.event_id, junction_id: jr.id, outcome: existing.outcome as string, reason: existing.reason as string | null,
          gap: existing.gap_json ? JSON.parse(existing.gap_json) : null,
          junction_version: this.readState(jr.id).version, mode: this.readState(jr.id).engine.mode, queue_counts: directionCounts(this.queueEntries(jr.id)),
        };
      }
      const op = new Op(this, jr, this.readState(jr.id), this.clock.now(), meta);
      const wmRow = this.db.prepare('SELECT last_seq FROM vehicle_sequences WHERE junction_id = ? AND vehicle_id = ?').get(jr.id, input.vehicle_id) as Row | undefined;
      const wm = (wmRow?.last_seq as number | undefined) ?? 0;
      const aRow = this.db.prepare('SELECT * FROM vehicle_queue WHERE junction_id = ? AND vehicle_id = ?').get(jr.id, input.vehicle_id) as Row | undefined;
      const active: QueueEntry | undefined = aRow && { vehicleId: aRow.vehicle_id, vehicleType: aRow.vehicle_type, direction: aRow.direction, arrivedAtMs: aRow.arrived_at, sequenceNo: aRow.sequence_no, eventId: aRow.event_id };
      const d = decideTelemetry({ eventType: input.event_type, vehicleId: input.vehicle_id, vehicleType: input.vehicle_type, direction: input.direction, sequenceNo: input.sequence_no }, wm, active);

      this.db.prepare(
        `INSERT INTO telemetry_events (event_id, junction_id, vehicle_id, vehicle_type, event_type, direction, sequence_no, client_timestamp, received_at, outcome, reason, gap_json)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(input.event_id, jr.id, input.vehicle_id, input.vehicle_type, input.event_type, input.direction, input.sequence_no, input.timestamp, op.now, d.outcome, d.reason, d.gap ? j(d.gap) : null);
      if (d.watermark !== wm) {
        this.db.prepare('INSERT INTO vehicle_sequences (junction_id, vehicle_id, last_seq, updated_at) VALUES (?,?,?,?) ON CONFLICT(junction_id, vehicle_id) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at')
          .run(jr.id, input.vehicle_id, d.watermark, op.now);
      }
      if (d.action === 'ADD') {
        this.db.prepare('INSERT INTO vehicle_queue (junction_id, vehicle_id, vehicle_type, direction, arrived_at, sequence_no, event_id) VALUES (?,?,?,?,?,?,?)')
          .run(jr.id, input.vehicle_id, input.vehicle_type, input.direction, op.now, input.sequence_no, input.event_id);
        op.invalidateQueue();
      } else if (d.action === 'REMOVE') {
        this.db.prepare('DELETE FROM vehicle_queue WHERE junction_id = ? AND vehicle_id = ?').run(jr.id, input.vehicle_id);
        op.invalidateQueue();
      }
      op.audit(input.event_type === 'VEHICLE_ARRIVED' ? 'TELEMETRY_ARRIVED' : 'TELEMETRY_CLEARED', d.outcome, {
        direction: input.direction, reason: d.reason ?? (d.gap ? `sequence gap: expected ${d.gap.expected}, got ${d.gap.received}` : null),
        after: { telemetry_event_id: input.event_id, vehicle_id: input.vehicle_id, vehicle_type: input.vehicle_type, sequence_no: input.sequence_no, client_timestamp: input.timestamp, gap: d.gap, action: d.action },
      });
      op.settle();
      op.commit(true);
      return {
        duplicate: false, event_id: input.event_id, junction_id: jr.id, outcome: d.outcome as string, reason: d.reason as string | null, gap: d.gap,
        junction_version: op.st.version, mode: op.st.engine.mode, queue_counts: directionCounts(op.queue()),
      };
    });
    let out;
    try {
      out = attempt();
    } catch (e) {
      // Unique constraint is the last line of defence (e.g. another process committed the same event_id first).
      if (isUniqueViolation(e) && /telemetry_events\.event_id|PRIMARY KEY/.test(String((e as Error).message))) out = attempt();
      else throw e;
    }
    if (!out.duplicate) this.done();
    return out;
  }

  // ------------------------------------------------------------------ operator commands

  submitCommand(idOrCode: string, input: OperatorCommandInput, meta: Meta) {
    const out = tx(this.db, () => {
      const op = this.begin(idOrCode, meta);
      if (input.command_id) {
        const ex = this.db.prepare('SELECT * FROM operator_commands WHERE command_id = ?').get(input.command_id) as Row | undefined;
        if (ex) {
          if (ex.junction_id !== op.j.id || ex.type !== input.type) throw conflict('COMMAND_ID_CONFLICT', 'command_id already used for a different command');
          return { duplicate: true, command_id: ex.command_id as string, accepted: ex.status === 'ACCEPTED', code: ex.code as string, message: ex.message as string, state: this.stateView(op.j.id) };
        }
      }
      const id = input.command_id ?? randomUUID();
      const before = { mode: op.st.engine.mode, manual_group: op.st.engine.manualGroup };
      let accepted: boolean; let code: string; let message: string;
      if (input.type === 'RECONCILE_CONTROLLER') {
        if (op.st.controllerStatus === 'OFFLINE') {
          accepted = false; code = 'CONTROLLER_OFFLINE'; message = 'Controller is OFFLINE; wait for ONLINE before reconciling';
        } else {
          accepted = true; code = 'RECONCILE_ISSUED'; message = 'Reconciliation command issued to the controller (desired state is unchanged)';
          op.issue('RECONCILE', 'operator requested reconciliation');
          op.changed = true;
        }
      } else {
        const cmd = input.type === 'MANUAL_GREEN_REQUEST' ? { type: input.type, group: input.group } as const : { type: input.type } as const;
        const dec = applyOperatorCommand(op.st.engine, cmd, op.now, op.j.cfg);
        accepted = dec.accepted; code = dec.code; message = dec.message;
        if (dec.accepted) { op.st.engine = dec.state; op.changed = true; }
      }
      this.db.prepare('INSERT INTO operator_commands (command_id, junction_id, type, params_json, status, code, message, actor, created_at, correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, op.j.id, input.type, j({ ...input, command_id: undefined }), accepted ? 'ACCEPTED' : 'REJECTED', code, message, meta.actor, op.now, meta.correlationId);
      op.audit(accepted ? 'COMMAND_ACCEPTED' : 'COMMAND_REJECTED', accepted ? 'ACCEPTED' : 'REJECTED', {
        commandId: id, reason: `${code}: ${message}`, before, after: { type: input.type, group: (input as { group?: string }).group ?? null, mode: op.st.engine.mode },
      });
      if (accepted) op.settle();
      op.commit(accepted);
      return { duplicate: false, command_id: id, accepted, code, message, state: this.stateView(op.j.id) };
    });
    this.done();
    return out;
  }

  // ------------------------------------------------------------------ controller simulation / feedback

  controllerEvent(
    input: { junction_id: string; result: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE'; command_id?: string; reported_signals?: Signals; delay_ms?: number },
    meta: Meta,
  ) {
    const out = tx(this.db, () => {
      const op = this.begin(input.junction_id, meta);
      const ackRow = (cmdId: string | null, accepted: boolean, reason: string | null, reported: Signals | null) =>
        this.db.prepare('INSERT INTO controller_acks (junction_id, command_id, result, source, received_at, accepted, reason, reported_json, correlation_id) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(op.j.id, cmdId, input.result, meta.actor, op.now, accepted ? 1 : 0, reason, reported ? j(reported) : null, meta.correlationId);

      if (input.result === 'OFFLINE') {
        if (op.st.controllerStatus === 'OFFLINE') { ackRow(null, false, 'ALREADY_OFFLINE', null); op.audit('CONTROLLER_OFFLINE', 'REJECTED', { reason: 'ALREADY_OFFLINE' }); return { accepted: false, code: 'ALREADY_OFFLINE', scheduled: false, state: this.stateView(op.j.id) }; }
        op.st.controllerStatus = 'OFFLINE';
        op.st.actualKnown = false;
        this.db.prepare(`UPDATE controller_commands SET status = 'OFFLINE', resolved_at = ?, detail = 'controller went offline' WHERE junction_id = ? AND status IN ${ACTIVE_CMD}`).run(op.now, op.j.id);
        ackRow(null, true, null, null);
        op.audit('CONTROLLER_OFFLINE', 'APPLIED', { reason: 'controller reported OFFLINE' });
        op.degrade('CONTROLLER_OFFLINE');
        op.settle();
        op.commit(true);
        return { accepted: true, code: 'CONTROLLER_OFFLINE', scheduled: false, state: this.stateView(op.j.id) };
      }
      if (input.result === 'ONLINE') {
        if (op.st.controllerStatus === 'ONLINE') { ackRow(null, false, 'ALREADY_ONLINE', null); op.audit('CONTROLLER_ONLINE', 'REJECTED', { reason: 'ALREADY_ONLINE' }); return { accepted: false, code: 'ALREADY_ONLINE', scheduled: false, state: this.stateView(op.j.id) }; }
        op.st.controllerStatus = 'ONLINE';
        ackRow(null, true, null, null);
        op.audit('CONTROLLER_ONLINE', 'APPLIED', { reason: 'controller back online; reconciliation required before leaving DEGRADED' });
        op.issue('RECONCILE', 'controller online: reconcile desired vs actual');
        op.commit(true);
        return { accepted: true, code: 'CONTROLLER_ONLINE', scheduled: false, state: this.stateView(op.j.id) };
      }
      // ACK / NACK
      const cmd = (input.command_id
        ? this.db.prepare('SELECT * FROM controller_commands WHERE command_id = ?').get(input.command_id)
        : this.db.prepare(`SELECT * FROM controller_commands WHERE junction_id = ? AND status IN ${ACTIVE_CMD} ORDER BY cmd_seq DESC LIMIT 1`).get(op.j.id)) as Row | undefined;
      if (!cmd || cmd.junction_id !== op.j.id) {
        ackRow(input.command_id ?? null, false, 'UNKNOWN_COMMAND', null);
        op.audit('CONTROLLER_ACK', 'REJECTED', { reason: 'UNKNOWN_COMMAND', commandId: input.command_id ?? null });
        return { accepted: false, code: 'UNKNOWN_COMMAND', scheduled: false, state: this.stateView(op.j.id) };
      }
      if (op.st.controllerStatus === 'OFFLINE') {
        ackRow(cmd.command_id, false, 'CONTROLLER_OFFLINE', null);
        op.audit('CONTROLLER_ACK', 'REJECTED', { reason: 'CONTROLLER_OFFLINE', commandId: cmd.command_id });
        return { accepted: false, code: 'CONTROLLER_OFFLINE', scheduled: false, state: this.stateView(op.j.id) };
      }
      if (input.delay_ms && input.delay_ms > 0) {
        const at = op.now + input.delay_ms;
        this.db.prepare("INSERT INTO outbox_events (junction_id, kind, payload_json, created_at, available_at) VALUES (?, 'SIM_ACK', ?, ?, ?)")
          .run(op.j.id, j({ command_id: cmd.command_id, result: input.result, reported: input.reported_signals ?? null, actor: meta.actor, correlation_id: meta.correlationId }), op.now, at);
        op.audit('CONTROLLER_ACK', 'SCHEDULED', { commandId: cmd.command_id, reason: `delayed ${input.result} in ${input.delay_ms}ms` });
        return { accepted: true, code: 'SCHEDULED', scheduled: true, state: this.stateView(op.j.id) };
      }
      const r = op.applyControllerResult(cmd, input.result, input.reported_signals ?? null, meta.actor);
      op.commit(r.accepted);
      return { accepted: r.accepted, code: r.code, scheduled: false, state: this.stateView(op.j.id) };
    });
    this.done();
    return out;
  }

  // ------------------------------------------------------------------ worker: outbox, timeouts, ticks

  /** Claim one due outbox row (atomic across connections/processes) and process it. Returns false when nothing was due. */
  async processOutboxOnce(workerId = this.workerId): Promise<boolean> {
    const row = tx(this.db, (): Row | null => {
      const now = this.clock.now();
      const r = this.db.prepare(
        'SELECT * FROM outbox_events WHERE processed_at IS NULL AND available_at <= ? AND (claimed_by IS NULL OR lease_until <= ?) ORDER BY id LIMIT 1',
      ).get(now, now) as Row | undefined;
      if (!r) return null;
      const res = this.db.prepare('UPDATE outbox_events SET claimed_by = ?, lease_until = ?, attempts = attempts + 1 WHERE id = ? AND (claimed_by IS NULL OR lease_until <= ?)')
        .run(workerId, now + this.leaseMs, r.id, now);
      return res.changes === 1 ? { ...r, attempts: r.attempts + 1 } : null;
    });
    if (!row) return false;
    try {
      if (row.kind === 'CONTROLLER_SEND') await this.handleSend(row, workerId);
      else this.handleSimAck(row, workerId);
    } catch (e) {
      tx(this.db, () => {
        if (row.attempts >= this.maxAttempts) this.db.prepare("UPDATE outbox_events SET processed_at = ?, outcome = ? WHERE id = ?").run(this.clock.now(), `FAILED: ${String((e as Error).message).slice(0, 200)}`, row.id);
        else this.db.prepare('UPDATE outbox_events SET claimed_by = NULL, lease_until = NULL WHERE id = ? AND claimed_by = ?').run(row.id, workerId);
      });
    }
    this.onMutation?.();
    return true;
  }

  private finishOutbox(id: number, workerId: string, outcome: string) {
    this.db.prepare('UPDATE outbox_events SET processed_at = ?, outcome = ? WHERE id = ? AND claimed_by = ?').run(this.clock.now(), outcome, id, workerId);
  }

  private async handleSend(row: Row, workerId: string) {
    const payload = JSON.parse(row.payload_json) as { command_id: string };
    // Step A (short tx): decide whether this command may still be sent.
    const prep = tx(this.db, () => {
      const c = this.db.prepare('SELECT * FROM controller_commands WHERE command_id = ?').get(payload.command_id) as Row | undefined;
      if (!c || c.status !== 'PENDING') { this.finishOutbox(row.id, workerId, `SKIPPED_${c?.status ?? 'MISSING'}`); return null; }
      const jr = this.junctionRow(c.junction_id);
      const st = this.readState(jr.id);
      const target = JSON.parse(c.target_json) as { signals: Signals };
      const cmd: ControllerCommand = { commandId: c.command_id, junctionId: jr.id, cmdSeq: c.cmd_seq, kind: c.kind, stage: c.stage, signals: target.signals, issuedAt: c.issued_at, deadlineAt: c.deadline_at, correlationId: c.correlation_id };
      return { cmd, ctx: { online: st.controllerStatus === 'ONLINE', behavior: jr.cfg.controller_sim.behavior, ackDelayMs: jr.cfg.controller_sim.ack_delay_ms } };
    });
    if (!prep) return;
    // Step B: talk to the controller WITHOUT holding any database transaction.
    const result = await this.adapter.send(prep.cmd, prep.ctx);
    // Step C (short tx): record the outcome.
    tx(this.db, () => {
      const c = this.db.prepare('SELECT * FROM controller_commands WHERE command_id = ?').get(payload.command_id) as Row | undefined;
      if (!c || c.status !== 'PENDING') { this.finishOutbox(row.id, workerId, `SKIPPED_${c?.status ?? 'MISSING'}`); return; }
      const op = this.begin(c.junction_id, { actor: 'system:worker', correlationId: c.correlation_id });
      if (result.kind === 'UNREACHABLE') {
        this.db.prepare("UPDATE controller_commands SET status = 'OFFLINE', resolved_at = ?, detail = 'controller unreachable' WHERE command_id = ?").run(op.now, c.command_id);
        op.st.controllerStatus = 'OFFLINE';
        op.st.actualKnown = false;
        op.audit('COMMAND_OFFLINE', 'FAILED', { commandId: c.command_id, reason: 'controller unreachable' });
        op.degrade('CONTROLLER_OFFLINE');
        op.settle();
        op.commit(true);
        this.finishOutbox(row.id, workerId, 'OFFLINE');
        return;
      }
      this.db.prepare("UPDATE controller_commands SET status = 'SENT', sent_at = ? WHERE command_id = ?").run(op.now, c.command_id);
      op.audit('COMMAND_SENT', 'APPLIED', { commandId: c.command_id, reason: `delivered to controller (${prep.ctx.behavior})` });
      if (result.reply !== 'NONE') {
        if (result.delayMs <= 0) {
          const fresh = this.db.prepare('SELECT * FROM controller_commands WHERE command_id = ?').get(c.command_id) as Row;
          op.applyControllerResult(fresh, result.reply, null, 'simulator');
        } else {
          this.db.prepare("INSERT INTO outbox_events (junction_id, kind, payload_json, created_at, available_at) VALUES (?, 'SIM_ACK', ?, ?, ?)")
            .run(c.junction_id, j({ command_id: c.command_id, result: result.reply, reported: null, actor: 'simulator', correlation_id: c.correlation_id }), op.now, op.now + result.delayMs);
        }
      }
      op.commit(true);
      this.finishOutbox(row.id, workerId, 'SENT');
    });
  }

  private handleSimAck(row: Row, workerId: string) {
    const p = JSON.parse(row.payload_json) as { command_id: string; result: 'ACK' | 'NACK'; reported: Signals | null; actor: string; correlation_id: string };
    tx(this.db, () => {
      const c = this.db.prepare('SELECT * FROM controller_commands WHERE command_id = ?').get(p.command_id) as Row | undefined;
      if (!c) { this.finishOutbox(row.id, workerId, 'UNKNOWN_COMMAND'); return; }
      const op = this.begin(c.junction_id, { actor: p.actor, correlationId: p.correlation_id });
      let outcome: string;
      let accepted = false;
      if (op.st.controllerStatus === 'OFFLINE') {
        this.db.prepare('INSERT INTO controller_acks (junction_id, command_id, result, source, received_at, accepted, reason, reported_json, correlation_id) VALUES (?,?,?,?,?,0,?,?,?)')
          .run(op.j.id, c.command_id, p.result, p.actor, op.now, 'CONTROLLER_OFFLINE', p.reported ? j(p.reported) : null, p.correlation_id);
        op.audit('CONTROLLER_ACK', 'REJECTED', { commandId: c.command_id, reason: 'CONTROLLER_OFFLINE (delayed reply lost)' });
        outcome = 'CONTROLLER_OFFLINE';
      } else {
        const r = op.applyControllerResult(c, p.result, p.reported, p.actor);
        outcome = r.code;
        accepted = r.accepted;
      }
      op.commit(accepted);
      this.finishOutbox(row.id, workerId, outcome);
    });
  }

  /** Mark commands whose deadline passed as TIMED_OUT and move the junction into DEGRADED/FAIL_SAFE. */
  processTimeouts(): number {
    const now = this.clock.now();
    const due = this.db.prepare(`SELECT command_id, junction_id FROM controller_commands WHERE status IN ${ACTIVE_CMD} AND deadline_at <= ?`).all(now) as Row[];
    let n = 0;
    for (const d of due) {
      n += tx(this.db, () => {
        const c = this.db.prepare('SELECT * FROM controller_commands WHERE command_id = ?').get(d.command_id) as Row;
        if (c.status !== 'PENDING' && c.status !== 'SENT') return 0;
        const op = this.begin(c.junction_id, { actor: 'system:worker', correlationId: c.correlation_id });
        if (c.deadline_at > op.now) return 0;
        this.db.prepare("UPDATE controller_commands SET status = 'TIMED_OUT', resolved_at = ?, detail = 'no acknowledgement before deadline' WHERE command_id = ?").run(op.now, c.command_id);
        op.st.actualKnown = false;
        op.audit('COMMAND_TIMEOUT', 'FAILED', { commandId: c.command_id, reason: `no ACK within ${op.j.cfg.ack_timeout_ms}ms` });
        op.degrade('COMMAND_TIMEOUT');
        op.settle();
        op.commit(true);
        return 1;
      });
    }
    if (n) this.onMutation?.();
    return n;
  }

  /** Re-evaluate every junction (stage deadlines, manual expiry, scheduler). Writes only when something changes. */
  tickJunctions(): number {
    const ids = (this.db.prepare('SELECT id FROM junctions').all() as Row[]).map((r) => r.id as string);
    let n = 0;
    for (const id of ids) {
      n += tx(this.db, () => {
        const op = this.begin(id, { actor: 'system:scheduler', correlationId: `tick-${randomUUID().slice(0, 8)}` });
        op.settle();
        if (!op.changed) return 0;
        op.commit(true);
        return 1;
      });
    }
    if (n) this.onMutation?.();
    return n;
  }

  /** One full worker pass. Returns the amount of work done. */
  async runOnce(): Promise<number> {
    let work = 0;
    while (await this.processOutboxOnce()) work++;
    work += this.processTimeouts();
    work += this.tickJunctions();
    return work;
  }

  /** Test helper / graceful drain: run passes until nothing more happens at the current clock time. */
  async runUntilIdle(maxPasses = 30): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxPasses; i++) {
      const w = await this.runOnce();
      total += w;
      if (!w) break;
    }
    return total;
  }

  // ------------------------------------------------------------------ crash recovery

  /**
   * Run once at process start (before serving traffic). The persisted state is trusted for *desired* values only:
   * actual controller state is treated as UNKNOWN, in-flight commands become UNKNOWN (never retried blindly), and
   * every junction enters DEGRADED so scheduling is inhibited until a reconciliation ACK confirms the controller.
   */
  recover() {
    const ids = (this.db.prepare('SELECT id FROM junctions').all() as Row[]).map((r) => r.id as string);
    const report: { junction_id: string; code: string; stage_at_crash: string; commands_marked_unknown: number; reconcile_issued: boolean }[] = [];
    for (const id of ids) {
      report.push(tx(this.db, () => {
        const op = this.begin(id, { actor: 'system:recovery', correlationId: `recovery-${randomUUID().slice(0, 8)}` });
        const stageAtCrash = op.st.engine.phase.stage;
        const res = this.db.prepare(`UPDATE controller_commands SET status = 'UNKNOWN', resolved_at = ?, detail = 'process restarted before acknowledgement' WHERE junction_id = ? AND status IN ${ACTIVE_CMD}`).run(op.now, id);
        const unknown = Number(res.changes);
        op.st.actualKnown = false;
        const seqBefore = op.st.lastCmdSeq;
        op.audit('RECOVERY_STARTED', 'APPLIED', {
          reason: `restart: stage=${stageAtCrash}, mode=${op.st.engine.mode}, ${unknown} in-flight command(s) marked UNKNOWN; actual controller state treated as unknown`,
          before: { mode: op.st.engine.mode, stage: stageAtCrash, group: op.st.engine.phase.group, target: op.st.engine.phase.target, stage_entered_at: op.st.engine.phase.enteredAtMs },
        });
        op.degrade('RESTART_RECOVERY');
        op.settle();
        let issued = false;
        if (op.st.lastCmdSeq === seqBefore && op.st.controllerStatus === 'ONLINE') { op.issue('RECONCILE', 'restart recovery: reconcile controller'); issued = true; }
        op.commit(true);
        return { junction_id: id, code: op.j.code, stage_at_crash: stageAtCrash, commands_marked_unknown: unknown, reconcile_issued: issued || op.st.lastCmdSeq !== seqBefore };
      }));
    }
    return report;
  }
}

// ======================================================================================================
// Op: the working context of ONE operation on ONE junction, always used inside tx().
// ======================================================================================================
interface AuditExtra { direction?: Direction | null; reason?: string | null; commandId?: string | null; before?: unknown; after?: unknown }

class Op {
  app: App;
  j: JunctionRow;
  prev: FullState;
  st: FullState;
  now: number;
  meta: Meta;
  changed = false;
  private q: QueueEntry[] | null = null;

  constructor(app: App, jr: JunctionRow, st: FullState, now: number, meta: Meta) {
    this.app = app;
    this.j = jr;
    this.prev = st;
    this.st = { ...st, engine: { ...st.engine, phase: { ...st.engine.phase } } };
    this.now = now;
    this.meta = meta;
  }

  queue(): QueueEntry[] { return (this.q ??= this.app.queueEntries(this.j.id)); }
  invalidateQueue() { this.q = null; }

  audit(type: string, outcome: string, x: AuditExtra = {}) {
    this.app.db.prepare(
      `INSERT INTO audit_events (event_id, junction_id, ts, type, actor, direction, mode, outcome, correlation_id, command_id, reason, before_json, after_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      randomUUID(), this.j.id, this.now, type, this.meta.actor, x.direction ?? null, this.st.engine.mode, outcome, this.meta.correlationId, x.commandId ?? null, x.reason ?? null,
      x.before === undefined ? null : j(x.before), x.after === undefined ? null : j(x.after),
    );
  }

  private auditDomain(ev: DomainEvent) {
    switch (ev.type) {
      case 'STAGE_CHANGED':
        return this.audit('STAGE_CHANGED', 'APPLIED', { reason: ev.reason, before: { stage: ev.from.stage, group: ev.from.group, target: ev.from.target }, after: { stage: ev.to.stage, group: ev.to.group, target: ev.to.target } });
      case 'TARGET_CHANGED':
        return this.audit('TARGET_CHANGED', 'APPLIED', { reason: ev.reason, before: { target: ev.from }, after: { target: ev.to } });
      case 'MODE_CHANGED':
        return this.audit('MODE_CHANGED', 'APPLIED', { reason: ev.reason, before: { mode: ev.from }, after: { mode: ev.to } });
      case 'MANUAL_EXPIRED':
        return this.audit('MANUAL_EXPIRED', 'APPLIED', { reason: 'manual override expired; returning to automatic through a safe transition', before: { group: ev.group } });
      case 'RECOVERED':
        return this.audit('RECOVERED', 'APPLIED', { reason: 'controller reconciled; DEGRADED cleared' });
    }
  }

  /** Enter DEGRADED/FAIL_SAFE (no-op when already degraded apart from re-arming reconciliation). */
  degrade(reason: string) {
    const r = degrade(this.st.engine, reason);
    this.st.engine = r.state;
    this.changed = true;
    for (const ev of r.events) this.auditDomain(ev);
  }

  /** Issue a controller command for the *current desired* state. Supersedes unresolved older commands. */
  issue(kind: 'STAGE' | 'RECONCILE', reason: string) {
    const db = this.app.db;
    this.st.desired = signalsForPhase(this.st.engine.phase);
    const seq = this.st.lastCmdSeq + 1;
    const id = randomUUID();
    db.prepare(`UPDATE controller_commands SET status = 'SUPERSEDED', resolved_at = ?, detail = 'superseded by a newer command' WHERE junction_id = ? AND status IN ${ACTIVE_CMD}`).run(this.now, this.j.id);
    db.prepare(
      `INSERT INTO controller_commands (command_id, junction_id, cmd_seq, kind, stage, target_json, status, issued_at, deadline_at, correlation_id)
       VALUES (?,?,?,?,?,?, 'PENDING', ?,?,?)`,
    ).run(id, this.j.id, seq, kind, this.st.engine.phase.stage, j({ signals: this.st.desired, stage: this.st.engine.phase.stage, group: this.st.engine.phase.group, target: this.st.engine.phase.target }), this.now, this.now + this.j.cfg.ack_timeout_ms, this.meta.correlationId);
    db.prepare("INSERT INTO outbox_events (junction_id, kind, payload_json, created_at, available_at) VALUES (?, 'CONTROLLER_SEND', ?, ?, ?)").run(this.j.id, j({ command_id: id }), this.now, this.now);
    this.st.lastCmdSeq = seq;
    this.changed = true;
    this.audit('COMMAND_ISSUED', 'PENDING', { commandId: id, reason: `${kind} #${seq}: ${reason}`, after: { desired: this.st.desired, stage: this.st.engine.phase.stage } });
  }

  /** Run the domain engine. At most ONE stage change per operation; every stage change issues a controller command. */
  settle() {
    for (let i = 0; i < 4; i++) {
      const health = { actualKnown: this.st.actualKnown, actualMatchesDesired: eq(this.st.actual, this.st.desired) };
      const r = evaluate(this.st.engine, health, this.queue(), this.now, this.j.cfg);
      if (!r.changed) return;
      this.st.engine = r.state;
      this.changed = true;
      for (const ev of r.events) this.auditDomain(ev);
      const stage = r.events.find((e): e is Extract<DomainEvent, { type: 'STAGE_CHANGED' }> => e.type === 'STAGE_CHANGED');
      if (stage) {
        this.issue('STAGE', stage.reason);
        return;
      }
    }
  }

  commit(force = false) {
    if (!force && !this.changed) return;
    this.app.writeState(this.j, this.prev, this.st, this.now);
  }

  /**
   * Apply an ACK/NACK to a command. ACK/NACK is the ONLY path that may change the *actual* state.
   * Stale, late, duplicate or inapplicable responses are recorded and rejected without touching state.
   */
  applyControllerResult(cmd: Row, result: 'ACK' | 'NACK', reported: Signals | null, source: string): { accepted: boolean; code: string } {
    const db = this.app.db;
    const ackRow = (accepted: boolean, reason: string | null) =>
      db.prepare('INSERT INTO controller_acks (junction_id, command_id, result, source, received_at, accepted, reason, reported_json, correlation_id) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(this.j.id, cmd.command_id, result, source, this.now, accepted ? 1 : 0, reason, reported ? j(reported) : null, this.meta.correlationId);
    const reject = (code: string) => {
      ackRow(false, code);
      this.audit('CONTROLLER_ACK', 'REJECTED', { commandId: cmd.command_id, reason: `${result} rejected: ${code}`, after: { command_seq: cmd.cmd_seq, latest_seq: this.st.lastCmdSeq, status: cmd.status } });
      return { accepted: false, code };
    };
    if (cmd.status === 'ACKNOWLEDGED') return reject('DUPLICATE_ACK');
    if (cmd.status === 'NACKED') return reject('ALREADY_NACKED');
    if (cmd.status === 'SUPERSEDED') return reject('STALE_ACK');
    if (cmd.status === 'TIMED_OUT') return reject('LATE_ACK_AFTER_TIMEOUT');
    if (cmd.status === 'OFFLINE' || cmd.status === 'UNKNOWN') return reject('COMMAND_NOT_ACTIVE');
    if (cmd.cmd_seq !== this.st.lastCmdSeq) return reject('STALE_ACK');

    const db2 = this.app.db;
    if (result === 'NACK') {
      db2.prepare("UPDATE controller_commands SET status = 'NACKED', resolved_at = ?, detail = 'controller refused the command' WHERE command_id = ?").run(this.now, cmd.command_id);
      ackRow(true, null);
      this.st.actualKnown = false;
      this.audit('CONTROLLER_ACK', 'NACKED', { commandId: cmd.command_id, reason: 'controller NACK: actual state now unknown' });
      this.degrade('COMMAND_NACKED');
      this.settle();
      return { accepted: true, code: 'NACKED' };
    }
    const target = JSON.parse(cmd.target_json) as { signals: Signals };
    const rep = reported ?? target.signals;
    db2.prepare("UPDATE controller_commands SET status = 'ACKNOWLEDGED', resolved_at = ?, detail = ? WHERE command_id = ?").run(this.now, reported ? 'acknowledged with reported signals' : null, cmd.command_id);
    ackRow(true, null);
    this.st.actual = rep;
    this.st.actualKnown = true;
    this.changed = true;
    const unsafe = signalViolations(rep);
    if (unsafe.length || !eq(rep, this.st.desired)) {
      this.audit('CONTROLLER_ACK', 'DIVERGED', { commandId: cmd.command_id, reason: unsafe.length ? `controller reports UNSAFE state: ${unsafe.join('; ')}` : 'reported state differs from desired', before: { desired: this.st.desired }, after: { actual: rep } });
      this.degrade(unsafe.length ? 'CONTROLLER_REPORTED_UNSAFE_STATE' : 'ACTUAL_DIVERGED');
    } else {
      this.audit('CONTROLLER_ACK', 'ACKNOWLEDGED', { commandId: cmd.command_id, reason: 'actual state confirmed', after: { actual: rep } });
      if (cmd.stage === this.st.engine.phase.stage && this.st.engine.phase.confirmedAtMs === null) {
        this.st.engine = { ...this.st.engine, phase: { ...this.st.engine.phase, confirmedAtMs: this.now } };
      }
      if (this.st.engine.needsReconcile) this.st.engine = { ...this.st.engine, needsReconcile: false };
    }
    this.settle();
    return { accepted: true, code: 'ACKNOWLEDGED' };
  }
}
