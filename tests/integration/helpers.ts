import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '../../src/app/service.ts';
import { migrate, openDb } from '../../src/infra/db.ts';
import { FakeClock } from '../../src/infra/clock.ts';
import type { Clock } from '../../src/infra/clock.ts';
import { SimulatedControllerAdapter } from '../../src/infra/adapter.ts';
import type { ControllerAdapter } from '../../src/infra/adapter.ts';

export const META = { actor: 'tester', correlationId: 'test-corr' };

export interface Ctx { app: App; clock: FakeClock; adapter: SimulatedControllerAdapter; id: string; path: string }

export function tmpDbPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'ftis-')), 'test.db');
}

export function makeApp(path = tmpDbPath(), clock: Clock = new FakeClock(), adapter: ControllerAdapter = new SimulatedControllerAdapter(), opts: { workerId?: string } = {}) {
  const db = openDb(path);
  migrate(db);
  const app = new App(db, clock, { adapter, ...opts });
  return { app, clock: clock as FakeClock, adapter: adapter as SimulatedControllerAdapter, path };
}

export async function makeJunction(code = 'JCT-T', config: Record<string, unknown> = {}, path?: string): Promise<Ctx> {
  const { app, clock, adapter, path: p } = makeApp(path);
  const created = app.createJunction({ code, name: `Test ${code}`, config: { controller_sim: { behavior: 'AUTO_ACK', ack_delay_ms: 0 }, ...config } }, META);
  return { app, clock, adapter, id: created.junction.id, path: p };
}

/** Advance simulated time in small steps, running the worker after every step (deterministic: no real sleeping). */
export async function advance(ctx: { app: App; clock: FakeClock }, ms: number, step = 250): Promise<void> {
  await ctx.app.runUntilIdle();
  for (let t = 0; t < ms; t += step) {
    ctx.clock.advance(Math.min(step, ms - t));
    await ctx.app.runUntilIdle();
  }
}

let seqCounter = 0;
export function ev(ctx: Ctx, over: Partial<Parameters<App['ingestTelemetry']>[0]> = {}) {
  seqCounter++;
  return ctx.app.ingestTelemetry({
    event_id: `ev-${seqCounter}-${Math.random().toString(36).slice(2, 8)}`, junction_id: ctx.id, vehicle_id: `V${seqCounter}`, vehicle_type: 'TRUCK', event_type: 'VEHICLE_ARRIVED',
    direction: 'NORTH', sequence_no: 1, timestamp: new Date(ctx.clock.now()).toISOString(), ...over,
  }, META);
}

export const audit = (ctx: Ctx, type?: string) => ctx.app.history(ctx.id, { type, limit: 500, offset: 0 }).items;

/** Bring a fresh junction to a settled GREEN NORTH_SOUTH. */
export async function toGreen(ctx: Ctx) {
  await advance(ctx, 2500);
  const s = ctx.app.stateView(ctx.id);
  if (s.phase.stage !== 'GREEN') throw new Error(`expected GREEN, got ${s.phase.stage}`);
  return s;
}
