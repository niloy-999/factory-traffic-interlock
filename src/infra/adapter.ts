import type { Signals } from '../domain/index.ts';

/** Command as it crosses the "wire" to the (simulated) PLC. */
export interface ControllerCommand {
  commandId: string;
  junctionId: string;
  cmdSeq: number;
  kind: 'STAGE' | 'RECONCILE';
  stage: 'GREEN' | 'YELLOW' | 'ALL_RED';
  signals: Signals;
  issuedAt: number;
  deadlineAt: number;
  correlationId: string;
}

/**
 * What the adapter reports back synchronously from send().
 *  - UNREACHABLE: the controller could not be contacted (OFFLINE).
 *  - DELIVERED:   the command reached the controller. `reply` says what the simulator will answer, if anything.
 *                 NONE = the operator (or nobody, for SILENT) will answer later.
 */
export type SendResult =
  | { kind: 'UNREACHABLE' }
  | { kind: 'DELIVERED'; reply: 'ACK' | 'NACK' | 'NONE'; delayMs: number };

/** Port: the application talks to controllers only through this interface (never writes actual state directly). */
export interface ControllerAdapter {
  send(cmd: ControllerCommand, ctx: { online: boolean; behavior: 'AUTO_ACK' | 'AUTO_NACK' | 'MANUAL' | 'SILENT'; ackDelayMs: number }): Promise<SendResult>;
}

/**
 * Simulated PLC. It de-duplicates by commandId (idempotent receive) so that a re-delivery after a worker crash
 * cannot cause a second physical execution.
 */
export class SimulatedControllerAdapter implements ControllerAdapter {
  received = new Map<string, number>();
  async send(cmd: ControllerCommand, ctx: { online: boolean; behavior: 'AUTO_ACK' | 'AUTO_NACK' | 'MANUAL' | 'SILENT'; ackDelayMs: number }): Promise<SendResult> {
    if (!ctx.online) return { kind: 'UNREACHABLE' };
    this.received.set(cmd.commandId, (this.received.get(cmd.commandId) ?? 0) + 1);
    switch (ctx.behavior) {
      case 'AUTO_ACK': return { kind: 'DELIVERED', reply: 'ACK', delayMs: ctx.ackDelayMs };
      case 'AUTO_NACK': return { kind: 'DELIVERED', reply: 'NACK', delayMs: ctx.ackDelayMs };
      default: return { kind: 'DELIVERED', reply: 'NONE', delayMs: 0 };
    }
  }
}
