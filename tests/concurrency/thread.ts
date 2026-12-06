// Worker-thread body: own DB connection, waits on a barrier, then fires its jobs as fast as it can.
import { parentPort, workerData } from 'node:worker_threads';
import { App } from '../../src/app/service.ts';
import { migrate, openDb } from '../../src/infra/db.ts';
import { SystemClock } from '../../src/infra/clock.ts';
import { SimulatedControllerAdapter } from '../../src/infra/adapter.ts';

const { path, jobs, barrier, workerId } = workerData as { path: string; jobs: any[]; barrier: SharedArrayBuffer; workerId: string };
const db = openDb(path);
migrate(db);
const adapter = new SimulatedControllerAdapter();
const app = new App(db, new SystemClock(), { workerId, adapter });
const META = { actor: `thread:${workerId}`, correlationId: `c-${workerId}` };

const flags = new Int32Array(barrier);
Atomics.add(flags, 0, 1);
Atomics.notify(flags, 0);
Atomics.wait(flags, 1, 0);

const results: any[] = [];
for (const job of jobs) {
  try {
    if (job.kind === 'telemetry') results.push(app.ingestTelemetry(job.input, META));
    else if (job.kind === 'command') results.push(app.submitCommand(job.junction, job.input, META));
    else if (job.kind === 'ctrl') results.push(app.controllerEvent(job.input, META));
    else if (job.kind === 'create') results.push({ id: app.createJunction(job.input, META).junction.id });
    else if (job.kind === 'drain') { let n = 0; while (await app.processOutboxOnce(workerId)) n++; results.push({ processed: n }); }
  } catch (e) {
    results.push({ error: (e as Error).message, code: (e as { code?: string }).code });
  }
}
parentPort!.postMessage({ results, sent: [...adapter.received.entries()] });
