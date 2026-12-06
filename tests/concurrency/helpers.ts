import { Worker } from 'node:worker_threads';

export interface ThreadOut { results: any[]; sent: [string, number][] }

/** Start one OS thread per job list, release them all at the same instant, collect results. */
export async function runThreads(path: string, jobLists: any[][]): Promise<ThreadOut[]> {
  const barrier = new SharedArrayBuffer(8);
  const flags = new Int32Array(barrier);
  const workers = jobLists.map((jobs, i) => new Worker(new URL('./thread.ts', import.meta.url), {
    workerData: { path, jobs, barrier, workerId: `t${i}` }, execArgv: ['--disable-warning=ExperimentalWarning'],
  }));
  const done = workers.map((w) => new Promise<ThreadOut>((res, rej) => { w.once('message', res); w.once('error', rej); }));
  while (Atomics.load(flags, 0) < workers.length) await new Promise((r) => setTimeout(r, 5));
  Atomics.store(flags, 1, 1);
  Atomics.notify(flags, 1);
  const out = await Promise.all(done);
  await Promise.all(workers.map((w) => w.terminate()));
  return out;
}

export function split<T>(items: T[], n: number): T[][] {
  const out: T[][] = Array.from({ length: n }, () => []);
  items.forEach((x, i) => out[i % n]!.push(x));
  return out;
}
