import { App } from './app/service.ts';
import { Auth } from './app/auth.ts';
import { loadConfig } from './config.ts';
import { SystemClock } from './infra/clock.ts';
import { migrate, openDb } from './infra/db.ts';
import { createHttpServer } from './http/server.ts';
import { WorkerLoop } from './worker.ts';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
migrate(db);
const clock = new SystemClock();
const app = new App(db, clock);
const auth = new Auth(db, clock, cfg.sessionTtlMs);

// Crash recovery BEFORE serving traffic: actual controller state is treated as unknown until reconciled.
const report = app.recover();
if (report.length) console.log(JSON.stringify({ level: 'info', msg: 'recovery complete', junctions: report }));

const worker = new WorkerLoop(app);
if (cfg.embeddedWorker) worker.start();

const server = createHttpServer(app, auth, { corsOrigins: cfg.corsOrigins, rateLimit: cfg.rateLimit, log: (l) => { if (l.level === 'error' || process.env.LOG_REQUESTS === 'true') console.log(JSON.stringify(l)); } });
server.listen(cfg.port, cfg.host, () => console.log(JSON.stringify({ level: 'info', msg: 'listening', url: `http://${cfg.host}:${cfg.port}`, docs: `http://${cfg.host}:${cfg.port}/api/docs`, worker: cfg.embeddedWorker ? 'embedded' : 'external' })));

const shutdown = () => { worker.stop(); server.close(); server.closeAllConnections?.(); setTimeout(() => { db.close(); process.exit(0); }, 100); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
