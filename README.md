# Factory Floor Traffic & Bay Interlock System

CSI Smart Tech assessment implementation: a safety-first traffic-signal coordination service for factory-floor junctions
(REST API + worker + persistence + real-time operator console).

> **Simulation / assessment prototype. Not a certified industrial traffic controller.** Do not use it to drive real signals.

## Quick start

Requirements: **Node.js >= 22.18** (native TypeScript execution and `node:sqlite`). No runtime dependencies, nothing to build.

```bash
npm install                      # dev tools only (typescript, @types/node, playwright for E2E)
cp .env.example .env             # optional; all values have defaults. Export them or use `node --env-file=.env`
DEMO_PASSWORD='choose-a-password' npm run db:seed   # migrations + demo users + junctions JCT-A, JCT-B
npm start                        # API + embedded worker + operator console on http://127.0.0.1:3000
```

* Console: <http://127.0.0.1:3000>  - sign in as `admin`, `supervisor`, `operator` or `viewer` with the password you set.
  (If `DEMO_PASSWORD` is omitted the seed generates a random one and prints it once.)
* API docs (Swagger UI, loads from a CDN): <http://127.0.0.1:3000/api/docs> - raw spec at `/api/openapi.json`.
* Postman collection: `postman/factory-traffic.postman_collection.json` (log in first; the token is stored automatically).
* Docker: `docker compose up --build` (locally verified: image build, demo seed, startup, health check, restart recovery, and SQLite volume persistence).
* The current Compose deployment is a single application container (API, embedded worker, and web console) backed by SQLite on a named volume. It is not yet the proposed separated PostgreSQL + API + worker + web topology.

| Command | What it does |
|---|---|
| `npm start` | API + embedded worker (`WORKER_EMBEDDED=false` to disable the embedded worker) |
| `npm run worker` | standalone worker process (several may run; see concurrency) |
| `npm run db:migrate` / `db:seed` | apply migrations / demo data |
| `npm run typecheck` | `tsc` strict, no emit |
| `npm test` | domain + integration + concurrency + fault suites (98 tests) |
| `npm run test:e2e` | Playwright browser E2E (needs `npx playwright install chromium` once) |

### Troubleshooting
* **Do not paste the `# ...` comments** from code blocks into zsh/bash: an interactive zsh passes `#` to the program as an argument (e.g. `npx playwright install chromium # once` fails).
* **E2E needs a browser once:** `npx playwright install chromium`, then `npm run test:e2e`. The first `npm start` after seeding logs a "recovery complete" line - that is expected (see section 3).
* **Port in use:** `PORT=3001 npm start`. **Forgot the demo password:** delete `data/` and re-run `db:seed`.
* Works from folders with spaces in their name (the E2E test previously broke on that; fixed).

## 1. Architecture & concurrency strategy

```
 Operator console (web/, no build)  <--SSE/poll-->  HTTP API (src/http)  --->  App service (src/app/service.ts)
                                                         |                         |  one BEGIN IMMEDIATE tx per operation
                                                         |                         v
   Worker loop (src/worker.ts)  -- outbox / timeouts / ticks -->  App  -->  SQLite (WAL)  <--  other workers / processes
                                                                     |
                                       Domain engine (src/domain, pure)   Controller adapter port (simulated PLC)
```

* **Domain (`src/domain`)** - pure TypeScript, no I/O, time passed in explicitly. Safety invariants, phase machine, scheduler, telemetry semantics, arbitration engine.
* **Application (`src/app`)** - orchestrates one operation inside one database transaction: load state -> call domain -> persist state + audit + outbox atomically.
* **Infra (`src/infra`)** - SQLite access, migrations, clock (system/fake), controller adapter port + simulator.
* **HTTP (`src/http`)** - strict validation, RBAC, rate limits, security headers, SSE, OpenAPI.
* **Details:** [docs/architecture.md](docs/architecture.md), [docs/database.md](docs/database.md), [docs/security.md](docs/security.md).

**Concurrency strategy.** Every state-changing operation runs in `BEGIN IMMEDIATE` (database write lock) so operations on a
junction can never interleave - across threads, processes and workers. On top of that, `junction_state.version` is bumped on
every change and written with `WHERE version = ?` (optimistic guard; a mismatch throws `VERSION_CONFLICT` instead of overwriting).
Idempotency is enforced by unique constraints (`telemetry_events.event_id`, `operator_commands.command_id`). Controller I/O
never happens inside a transaction: commands go through a **durable outbox** claimed with leases (`claimed_by`, `lease_until`),
so two workers can never process the same row, and a crashed worker's rows are re-claimed after the lease expires.
No handler calls `sleep()`; delays (e.g. YELLOW 5 s) are deadlines evaluated by the worker. *Disclosed exception:* SQLite's driver is synchronous, so if a **different process** (e.g. a standalone `npm run worker`) holds the write lock, a request waits for it (`busy_timeout` 8 s plus a short bounded retry in `tx()`), blocking that process's event loop meanwhile. With the default single-process mode there is no such contention; PostgreSQL's async driver removes the issue.
*Note:* SQLite's lock is database-wide (stricter than per-junction). On PostgreSQL the same design maps to `SELECT ... FOR UPDATE` on
the `junction_state` row and `FOR UPDATE SKIP LOCKED` for the outbox - see *Next steps*.

## 2. Scheduling & state machine

Full description with diagrams: [docs/state-machine.md](docs/state-machine.md). Summary:

* Plan stages per junction: `GREEN(group)` -> `YELLOW(group -> target)` (>= **5 s**) -> `ALL_RED(target)` (>= **2 s**) -> `GREEN(target)`.
  `GREEN -> GREEN`, `GREEN -> ALL_RED`, `YELLOW -> GREEN` are impossible by construction *and* rejected by a validator at the persistence boundary.
  Configuration cannot go below 5000 / 2000 ms. Signals are always *derived* from the phase; there is no raw-signal write path in the API.
* With controller confirmation on (default) the minimum dwell is measured **from the controller's ACK**, so the *actual* lamps also respect the minimums.
* **Desired vs actual** are stored separately. Actual changes only through an accepted controller ACK; until then it is shown as UNKNOWN.
* **Modes:** `AUTOMATIC`, `MANUAL`, `EMERGENCY`, `DEGRADED`. Priority: DEGRADED > EMERGENCY > MANUAL > AUTOMATIC.
* **Scheduler score** per axis group (integer milli-point arithmetic, deterministic):
  `score = 10*queue_count + 1*highest_priority + 0.5*min(oldest_wait_s, 120) + 20*min(oldest_wait_s/60, 5)`
  with priorities `EMERGENCY 1000 / TRUCK 100 / FORKLIFT 30 / EMPLOYEE_VEHICLE 10`. Ties: higher score, then older wait, then configured phase order.
  Switch when the other axis scores higher *and* min green (10 s) elapsed; forced after max green (60 s) if anyone waits. All weights are configurable.
* **Telemetry:** per `(junction, vehicle)` "highest sequence wins"; stale (`seq <= watermark`) -> 409, gaps are reported not fabricated,
  duplicate `event_id` returns the original result with no side effect, arrival of a queued vehicle / clearance of an absent vehicle is a no-op (queues can never go negative).
* **Policies (requirement 14):** conflicting manual requests are serialized, last accepted wins and restarts the expiry; manual requests during an emergency are rejected (`EMERGENCY_ACTIVE`);
  `RETURN_TO_AUTOMATIC` during an emergency clears the manual intent but the emergency continues; manual overrides expire (default 5 min) and hand back to the scheduler through the normal safe transition.

## 3. Crash recovery protocol

Full description: [docs/recovery.md](docs/recovery.md). On every process start, *before serving traffic*, `App.recover()` runs per junction:

1. Persisted **desired** state, queues, sequences, audit and commands are trusted (they were committed atomically).
2. **Actual** controller state is treated as **unknown**. In-flight commands (`PENDING`/`SENT`) become `UNKNOWN` and are **never blindly re-sent**.
3. The junction enters `DEGRADED (RESTART_RECOVERY)`: scheduling and manual intents are inhibited; the plan clears *legally* to ALL_RED (YELLOW first, dwell measured from the persisted stage time).
4. A reconcile command is issued (if the controller is ONLINE). Once the controller ACKs the matching state **at confirmed ALL_RED**, DEGRADED clears and the scheduler resumes with the persisted queues.
5. Timeout, NACK, divergence and OFFLINE use the same degrade/reconcile path. Tested: crash during YELLOW, controller offline across restart, healthy idle restart, worker crash after claim, duplicate outbox delivery, database outage.

## 4. Assumptions, questions and requirement issues

See [docs/assumptions.md](docs/assumptions.md). Highlights: the starter proposed NestJS/Prisma/PostgreSQL/Next.js - replaced (reason below);
"actual state" can only come from a simulated controller; `RETURN_TO_AUTOMATIC` / `MANUAL` semantics during emergencies are my documented choices; vehicle wait time uses the server receive time, not the client timestamp.

## 5. Implementation status & next steps

Legend: **Verified** = implemented and exercised by tests I ran; **Implemented** = built, covered only by indirect/manual checks; **Deferred** = not done.

| Area | Status | Evidence |
|---|---|---|
| Safety invariants, phase machine, min 5 s / 2 s | **Verified** | `tests/domain/safety.test.ts`, property tests (400 seeded random runs); mutation-checked |
| Scheduler formula, ties, starvation | **Verified** | `tests/domain/scheduler.test.ts`, `engine.test.ts` |
| Telemetry idempotency / sequence / validation | **Verified** | domain + integration + HTTP + concurrency tests |
| Manual / emergency arbitration, expiry | **Verified** | `engine.test.ts`, `junction.test.ts`, concurrency race |
| Desired vs actual, ACK/NACK/OFFLINE/delayed/stale/late ACK | **Verified** | `tests/fault/controller.test.ts` |
| Persistence, audit immutability, DB constraints | **Verified** | `junction.test.ts` (triggers + CHECKs) |
| Crash recovery (restart during YELLOW etc.) | **Verified** (to the documented extent) | `tests/fault/recovery.test.ts` |
| Concurrency (100 simultaneous, duplicates, races, competing workers) | **Verified** | `tests/concurrency` - real worker threads, separate connections |
| REST API, OpenAPI | **Verified** / **Implemented** (OpenAPI is hand-written, endpoint coverage is tested, schemas are not machine-checked against responses) | `tests/integration/http.test.ts` |
| AuthN/RBAC/rate limit/headers/CORS | **Verified** | `http.test.ts` |
| Operator console (all 8 screens, SSE, stress test) | **Verified** (one scripted Chromium run) | `tests/e2e/console.test.ts`, `docs/screenshots/` |
| Docker / docker-compose | **Verified locally** - image build, seeded startup, HTTP health check, restart recovery, persistent named volume, and SQLite integrity check | Isolated `fti-smoke` Compose run |
| GitHub Actions CI | **Verified** - latest run `47776893869` passed typecheck, unit/integration tests, and Playwright E2E | GitHub Actions |
| Postman collection | **Implemented, not run** (no Newman); requests mirror endpoints exercised by tests/curl | `postman/` |
| `npm install` from a clean checkout | **Verified** in GitHub Actions using `actions/checkout` and `npm install` | GitHub Actions |
| PostgreSQL / NestJS / Prisma / Next.js / Vitest | **Deferred** (deliberate, see below) | - |
| Cross-browser / mobile / formal a11y audit | **Deferred** (semantic HTML, focus styles, text+icon+colour signals, skip link, reduced motion only) | - |

**Test evidence** (Node v22.23.5, run in the authoring sandbox): `tsc` strict: clean. `npm test`: **98 tests, 98 pass, 0 fail** (domain 46, integration 25, concurrency 7, fault 20);
concurrency suite repeated 5x and integration+fault 2x without a failure. `npm run test:e2e`: 1 scripted browser scenario, pass, zero console errors.
Two mutation checks (shortened YELLOW minimum; allowed GREEN->GREEN) were caught by 6 and 1 failing tests respectively.

**Why the stack differs from the proposal.** The repository was empty and the authoring sandbox had no network, so NestJS/Prisma/PostgreSQL/Next.js could not even be installed, let alone tested.
Rather than hand over unexecuted code, I built on Node's native TypeScript + `node:sqlite` + `node:http` so every claim above was actually run.
The architecture (pure domain, ports, transactional service, outbox, migrations) keeps a PostgreSQL swap local to `src/infra` and `src/app/service.ts`.
`node:sqlite` is flagged *experimental* in Node 22 (a warning is suppressed in the npm scripts).

**Known limitations** - see [docs/assumptions.md](docs/assumptions.md). Main ones: single-node SQLite; in-process rate limiter; tokens kept in `sessionStorage`;
scrypt instead of Argon2id; no TLS (terminate it at a proxy); the stress test's NACK only bites when a command is pending (use controller behaviour `MANUAL` to see the full effect);
Swagger UI is loaded from a CDN; audit immutability is trigger-based (a DB superuser can drop triggers).

**Next steps.** PostgreSQL adapter + `docker-compose` profile; row-level locking per junction; external identity provider; WebSocket/SSE fan-out with Redis for multi-node; contract tests generated from the OpenAPI; load test; Playwright matrix; real PLC adapter behind the existing port.

## 6. AI / tool usage

This implementation (code, tests, docs) was produced by **Claude (Anthropic)** in a chat session with a sandboxed shell, working from the supplied `MASTER_IMPLEMENTATION_PROMPT.md`
(kept in `docs/assessment/`). Tools used: Node 22, `tsc`, `node:test`, Playwright + Chromium (for the E2E run and screenshots), git.
No external services or code generators. The author must review the code, re-run the tests locally, and take responsibility for what is submitted;
The status table distinguishes locally verified behaviour from deferred work and checks not yet performed.
