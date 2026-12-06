export interface Clock { now(): number }

export class SystemClock implements Clock {
  now(): number { return Date.now(); }
}

/** Deterministic clock for tests: no sleeps, time only moves when told to. */
export class FakeClock implements Clock {
  t: number;
  constructor(start = 1_700_000_000_000) { this.t = start; }
  now(): number { return this.t; }
  advance(ms: number): void { this.t += ms; }
}
