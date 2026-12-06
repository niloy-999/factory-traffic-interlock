import { App } from './app/service.ts';
import { loadConfig } from './config.ts';
import { SystemClock } from './infra/clock.ts';
import { migrate, openDb } from './infra/db.ts';
import { WorkerLoop } from './worker.ts';

// Standalone worker: run with WORKER_EMBEDDED=false on the API process. Does NOT run crash recovery (the API process does).
const cfg = loadConfig();
const db = openDb(cfg.dbPath);
migrate(db);
const app = new App(db, new SystemClock());
const worker = new WorkerLoop(app);
worker.start();
console.log(JSON.stringify({ level: 'info', msg: 'worker started', worker: app.workerId, db: cfg.dbPath }));
process.on('SIGINT', () => { worker.stop(); db.close(); process.exit(0); });
process.on('SIGTERM', () => { worker.stop(); db.close(); process.exit(0); });
