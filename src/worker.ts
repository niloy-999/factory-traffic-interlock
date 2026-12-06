import type { App } from './app/service.ts';

/**
 * Background worker loop: outbox delivery, controller timeouts, stage deadlines, manual expiry, scheduling.
 * Runs inside the API process by default (WORKER_EMBEDDED=true) or standalone (`npm run worker`). Several instances may
 * run at once: outbox rows are claimed with leases and every state change is serialized by the database write lock.
 */
export class WorkerLoop {
  app: App;
  intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private again = false;
  lastError: string | null = null;
  lastRunAt = 0;

  constructor(app: App, intervalMs = 200) { this.app = app; this.intervalMs = intervalMs; }

  start() {
    this.app.onMutation = () => this.kick();
    this.timer = setInterval(() => void this.pass(), this.intervalMs);
    void this.pass();
  }

  kick() {
    if (this.running) this.again = true;
    else setImmediate(() => void this.pass());
  }

  async pass() {
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      do {
        this.again = false;
        await this.app.runUntilIdle(10);
      } while (this.again);
      this.lastError = null;
    } catch (e) {
      this.lastError = String((e as Error).message ?? e);
      console.error(JSON.stringify({ level: 'error', worker: this.app.workerId, error: this.lastError }));
    } finally {
      this.lastRunAt = Date.now();
      this.running = false;
    }
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
