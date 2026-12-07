# Architecture

## Layers and dependency rule
`domain` <- `app` <- `http`; `infra` implements ports used by `app`. The domain imports nothing but itself (checked by reading `src/domain/*.ts`; no `node:*` imports).

| Layer | Files | Responsibility |
|---|---|---|
| Domain | `src/domain/*` | types, safety invariants, phase machine, scheduler, telemetry semantics, arbitration (`evaluate`, `applyOperatorCommand`, `degrade`) |
| Application | `src/app/service.ts`, `auth.ts` | transactions, persistence mapping, audit, outbox, controller protocol, recovery |
| Infra | `src/infra/*` | SQLite + migrations, clock abstraction, controller adapter port and simulator |
| HTTP | `src/http/*` | routing, validation, RBAC, rate limit, SSE, OpenAPI, static console |
| Worker | `src/worker.ts` | loop: outbox -> timeouts -> junction ticks |
| Console | `web/*` | no-build SPA |

## One operation = one transaction
```mermaid
sequenceDiagram
  participant C as Client
  participant H as HTTP
  participant A as App (tx: BEGIN IMMEDIATE)
  participant D as Domain
  participant DB as SQLite
  C->>H: POST /api/telemetry/events
  H->>H: auth, RBAC, strict validation
  H->>A: ingestTelemetry()
  A->>DB: BEGIN IMMEDIATE (write lock)
  A->>DB: dedupe by event_id, load state/queue
  A->>D: decideTelemetry(), evaluate()
  D-->>A: decision + next plan + events
  A->>DB: telemetry row, queue, audit, state(version+1), controller_command + outbox
  A->>DB: COMMIT
  A-->>H: result
  H-->>C: 201 / 200 / 409 / 422
  Note over A,DB: the controller is contacted later by the worker, never inside this transaction
```

## Command / ACK path (desired vs actual)
```mermaid
sequenceDiagram
  participant W as Worker
  participant DB as SQLite
  participant P as Simulated PLC
  W->>DB: claim outbox row (lease)  [tx]
  W->>P: send(command)  [no tx held]
  P-->>W: DELIVERED / UNREACHABLE (+ scheduled ACK/NACK)
  W->>DB: command SENT, or OFFLINE -> DEGRADED  [tx]
  P-->>DB: (via SIM_ACK outbox row or POST /api/controller/ack) ACK
  DB->>DB: accept only if command is the latest and still PENDING/SENT -> actual := reported, confirmed_at := now
```
Stale, duplicate, late-after-timeout and unknown ACKs are recorded in `controller_acks` (accepted=0, reason) and audited, and change nothing.

## Worker
`runOnce()`: drain due outbox rows -> mark overdue commands `TIMED_OUT` (-> DEGRADED) -> `tickJunctions()` (stage deadlines, manual expiry, scheduler).
It runs embedded (`WORKER_EMBEDDED=true`) or standalone; any number may run concurrently (leases + write lock). Mutations wake the embedded worker immediately.

## Real-time updates
`GET /api/stream` (and per-junction) is Server-Sent Events. The server compares a cheap change token (sum of junction versions + max audit id) every 500 ms and pushes `update`;
the client then **refetches** authoritative state (it never trusts the event body). Because the token is read from the database, it works with an external worker process.
The client reconnects with exponential backoff (1 s -> 15 s) and polls every 3 s while SSE is down.

## Time
All deadlines use an injected `Clock`. Tests use `FakeClock` and call `runUntilIdle()` - no sleeps. Wall-clock jumps are not handled specially (see assumptions).
