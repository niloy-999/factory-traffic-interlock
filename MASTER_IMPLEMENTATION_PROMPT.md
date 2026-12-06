# Master AI Implementation Prompt --- CSI Smart Tech Factory Traffic & Bay Interlock

You are the lead software engineer responsible for completing the CSI
Smart Tech Factory Floor Traffic & Bay Interlock System assessment in
the repository currently open in the development environment.

Your task is to inspect, design, implement, test, document, and prepare
the strongest complete working submission practical. Do not stop after
producing a plan. Do not merely generate code snippets: make changes in
the repository, run commands and tests, inspect failures, fix them, and
verify the final result.

The project README/implementation plan is the project-level
specification. The original assessment requirements remain
authoritative. Where the plan proposes additional engineering choices,
treat them as proposed defaults that must be validated against the
existing repository and documented. Do not silently claim a proposed
feature is implemented.

## 1. Mission and priorities

Build a safety-first, event-driven factory traffic and bay interlock
simulation with:

-   A framework-independent domain engine.
-   REST backend.
-   Persistent database state and audit history.
-   Idempotent telemetry ingestion.
-   Deterministic scheduling.
-   Safe signal state machine.
-   Emergency preemption and manual override arbitration.
-   Simulated PLC/controller with ACK, NACK, OFFLINE and delayed ACK.
-   Desired/actual state separation.
-   Concurrency protection.
-   Crash recovery.
-   Responsive operational dashboard.
-   Automated tests, API docs, README and API collection.

Priority order:

1.  Safety invariants and domain correctness.
2.  Data consistency, idempotency and concurrency.
3.  Desired/actual controller separation and fault handling.
4.  Persistence and crash recovery.
5.  Required backend APIs.
6.  Functional operator dashboard.
7.  Security hardening.
8.  Documentation, deployment and presentation quality.

Do not sacrifice safety correctness to make the UI look complete.

## 2. Non-negotiable assessment requirements

Implement and test these requirements:

1.  NORTH+SOUTH and EAST+WEST must never be GREEN simultaneously.
2.  A conflicting phase change must follow GREEN → YELLOW for at least 5
    seconds → ALL_RED for at least 2 seconds → GREEN.
3.  Direct GREEN → GREEN transitions are forbidden.
4.  Clients send intents/commands such as `MANUAL_GREEN_REQUEST`; they
    never write raw signal states.
5.  Track `desired_state` and `actual_state` separately.
6.  If controller command execution times out or desired/actual diverge,
    enter appropriate DEGRADED/FAIL_SAFE handling.
7.  `POST /api/telemetry/events` handles `VEHICLE_ARRIVED` and
    `VEHICLE_CLEARED`.
8.  Telemetry has event ID, vehicle ID/type, sequence number and
    timestamp; include junction and direction to identify the queue.
9.  Deduplicate event IDs, reject malformed payloads, handle
    out-of-order sequence numbers safely, and never allow negative
    queues.
10. Scheduler considers queue size, vehicle priority, wait time and
    starvation protection. Document its formula.
11. Never block HTTP handlers with `sleep()`.
12. Emergency preemption must use safe YELLOW → ALL_RED → GREEN
    transitions.
13. Support `MANUAL_GREEN_REQUEST` and `RETURN_TO_AUTOMATIC`.
14. Document conflicting manual commands, emergency during manual mode
    and manual expiry.
15. Prevent concurrent events from corrupting state.
16. Provide controller ACK/NACK/OFFLINE/delayed-ACK simulation.
17. Provide filterable immutable audit history.
18. Create/configure junctions dynamically; do not hardcode Junction A.
19. Persist current mode, queues and audit logs.
20. Document and implement crash recovery to the extent feasible.
21. Frontend must show desired vs actual signals, queues, mode and
    controller status.
22. Frontend receives updates without reload using SSE, WebSocket or
    polling.
23. Frontend can simulate telemetry, emergency, manual override and
    controller responses.
24. Include one-click stress test that fires 4--5 rapid events.
25. Include filterable audit history, junction switching/creation,
    loading/disabled states and graceful errors.
26. README contains architecture/concurrency, scheduling/state machine,
    crash recovery, assumptions/issues, implementation status/next
    steps, and AI/tool usage.

## 3. First action: inspect before modifying

Before writing or changing code:

1.  Inspect the current working directory, repository tree, git status
    and recent commits.
2.  Read existing README, package manifests, workspace config,
    TypeScript config, environment examples, Docker config, database
    schema/migrations, API modules, frontend pages and tests.
3.  Identify existing stack, scripts, conventions, implemented
    functionality, defects and uncommitted user changes.
4.  Do not overwrite or discard user changes.
5.  Do not recreate a project if one already exists.
6.  Do not blindly replace dependencies or upgrade versions.
7.  Produce a concise repository assessment and an implementation
    checklist based on actual findings.
8.  If the repository has an existing compatible stack, preserve it. The
    proposed default is TypeScript, NestJS, Next.js, PostgreSQL, Prisma
    and pnpm, but repository evidence takes precedence unless there is a
    compelling reason to change.

After inspection, proceed with implementation. Ask the user only when a
genuinely blocking ambiguity or destructive decision cannot be resolved
safely. Otherwise choose a conservative, documented default.

## 4. Architecture requirements

Use a modular monolith unless the existing repository has a good reason
for another design. Do not introduce microservices, Kafka, Kubernetes or
Redis without a concrete need.

Maintain clear layers:

-   Domain: pure state machine, safety rules, scheduler, queue
    semantics, arbitration.
-   Application: use cases and orchestration.
-   Infrastructure: database, repositories, worker, outbox, controller
    adapter, event publishing.
-   Presentation: REST controllers, validation, serialization and
    authentication.
-   Frontend: operator console.

The domain engine must not import NestJS, Prisma, HTTP types, React,
browser APIs or database clients. Use explicit interfaces/ports. Make
time injectable so domain behavior is deterministic in tests.

A background worker should handle persisted transition deadlines,
controller timeouts and durable outbox work. API handlers must not sleep
or wait for a five-second transition.

## 5. Domain and safety model

Represent four directions: NORTH, SOUTH, EAST, WEST. For the
assessment's two-phase model, NORTH/SOUTH are one compatible phase group
and EAST/WEST are the other.

Use explicit types for:

-   Direction.
-   Signal state: RED, YELLOW, GREEN.
-   Phase group/stage.
-   Junction mode: AUTOMATIC, MANUAL, EMERGENCY, DEGRADED.
-   Vehicle type and priority.
-   Telemetry event type.
-   Operator command type.
-   Controller command/ack lifecycle.

Make safety invariants centralized and callable from every state
transition. Do not duplicate or weaken them in services.

The domain state machine must reject: - Conflicting GREEN
combinations. - Direct GREEN-to-GREEN changes. - Skipped YELLOW or
ALL_RED stages. - Advancing before minimum stage deadlines. - Unsafe
client-provided signal state. - Invalid/stale transition completions.

Persist phase stage, transition start/deadline and target phase. The
worker should advance a due stage only after reloading/locking current
state and verifying the transition version/status.

Important: the controller's actual state must not be changed merely
because a command was sent. It changes only through a valid
acknowledgement/feedback path. If actual state is unknown, mark it
unknown/degraded; do not guess.

Do not imply that a software simulation certifies physical safety.
Document that a real industrial deployment needs independent hardware
interlocks, watchdogs, validated PLC logic and applicable safety
certification.

## 6. Scheduling

Implement a deterministic, configurable score using all required
factors:

`score(d) = Wq * queue_count + Wp * highest_vehicle_priority + Wt * min(oldest_wait_seconds, max_wait_seconds) + Ws * starvation_factor`

Proposed initial weights: - Wq = 10 - Wp = 1 - Wt = 0.5 - Ws = 20 - max
wait contribution = 120 seconds - starvation factor =
min(oldest_wait_seconds / 60, 5)

Proposed priority scores: - EMERGENCY = 1000 - TRUCK = 100 - FORKLIFT =
30 - EMPLOYEE_VEHICLE = 10

These numeric values are proposed defaults, not values prescribed by the
assessment. Make them configurable and document them. Emergency
preemption should use a dedicated arbitration path rather than only a
large scheduler score.

Tie-break deterministically by score, oldest wait, then stable
configured phase order. Avoid nondeterministic iteration order. Test all
scoring factors independently and in combination.

## 7. Telemetry, queue and idempotency

Implement strict validation for required fields and junction/direction
association.

Use database uniqueness as the final idempotency guard. An in-memory
cache alone is insufficient.

Recommended sequence scope is per `(junction_id, vehicle_id)` unless an
existing protocol indicates otherwise. Document the decision.

-   Duplicate event ID: no second side effect.
-   Stale sequence: reject/quarantine safely.
-   Sequence gap: record gap; do not fabricate missing events.
-   Arrival for already queued vehicle: safe conflict/no-op, no
    duplicate membership.
-   Clearance for unknown/not-queued vehicle: safe rejection/no-op, no
    decrement.
-   A valid clearance removes the matching active queue entry
    atomically.
-   Queue counts should derive from active entries or be transactionally
    maintained and reconciled.
-   Client timestamps must not be the sole ordering authority.

Return explicit response status for accepted, duplicate, stale, rejected
and gap-warning outcomes. Use suitable HTTP semantics consistently.

## 8. Concurrency and transactions

Use per-junction serialization backed by PostgreSQL transactions/row
locking. An in-memory mutex alone is not sufficient for multiple
processes.

For state-changing operations:

1.  Begin transaction.
2.  Lock the junction state row (for example, `SELECT ... FOR UPDATE`).
3.  Apply idempotency and sequence checks.
4.  Load/validate domain state.
5.  Run domain decision.
6.  Persist state/queue/transition.
7.  Insert audit record.
8.  Insert durable outbox event where external/worker action is
    required.
9.  Increment version.
10. Commit.

Never hold a database transaction open while waiting for a controller or
timer.

Use unique constraints, optimistic version checks where appropriate,
stable lock ordering and bounded retries for serialization/deadlock
errors. Ensure multiple workers cannot claim the same transition/outbox
item. Use a durable lease/claim strategy or database locking.

Do not claim strict HTTP arrival ordering. Define authoritative
processing order based on transaction/sequence semantics.

Test: - 100 simultaneous unique arrivals. - 100 copies of the same event
ID. - Concurrent arrival and clearance. - Emergency/manual/NACK race. -
Junction A and B in parallel. - Multiple workers competing for one due
transition.

## 9. Controller simulation

Implement a controller adapter behind an interface. Support:

-   ACK.
-   NACK.
-   OFFLINE.
-   ONLINE/recovery.
-   Delayed ACK.
-   Timeout.

Commands require unique IDs, junction ID, target configuration, version,
issued time, deadline, status and correlation ID.

Lifecycle should be explicit, such as PENDING → SENT →
ACKNOWLEDGED/NACKED/TIMED_OUT/OFFLINE/UNKNOWN.

Reject duplicate, stale, unknown or out-of-order ACKs. A delayed ACK
after timeout must not silently restore an obsolete command. An old ACK
must not overwrite a newer command/state version.

Do not retry ambiguous physical commands automatically without safe,
documented idempotency semantics.

NACK, timeout or offline conditions should place the junction in
DEGRADED/FAIL_SAFE handling when actual safety state is uncertain.
Provide a reconciliation/recovery path. Record all outcomes in audit
history.

## 10. Persistence and crash recovery

Persist at least: - Junction configuration. - Mode and phase. - Desired
state. - Last known actual state plus confidence/known flag. - Active
queues. - Per-vehicle sequence watermark. - Transition stage and
deadlines. - Pending controller commands. - Controller status. - Audit
records. - Outbox events.

On restart: 1. Load durable state. 2. Treat actual controller state as
uncertain unless valid feedback proves otherwise. 3. Find
overdue/pending transitions and commands. 4. Enter DEGRADED/recovery
mode where actual state is uncertain. 5. Reconcile controller state. 6.
Resume only through safe transitions; never skip clearance. 7. Record
recovery actions.

Implement and test at least one crash/restart scenario. Document any
simulated-controller limitation honestly.

## 11. Database implementation

Use PostgreSQL and the repository's existing ORM/migration strategy
(Prisma if already selected).

Likely entities include: - junctions - junction_states -
junction_signals - vehicles (if a registry is useful) - vehicle_queues -
telemetry_events - vehicle_sequences - transitions -
controller_commands - controller_acknowledgements - audit_events -
outbox_events - operators/roles/sessions if authentication is
implemented

Do not create tables mechanically if the existing schema supports a
simpler correct design. Add appropriate: - Primary/foreign keys. -
Unique constraints. - Check constraints. - Indexes for queue, audit,
pending transition and outbox queries. - Database-level audit
update/delete restrictions where practical. - Runtime DB role with least
privilege; migration role separate.

Migrations must be versioned and reproducible. Do not use destructive
schema resets against user data.

## 12. API implementation

Provide versioned REST endpoints corresponding to:

-   `POST /api/telemetry/events`
-   `POST /api/junctions`
-   `GET /api/junctions`
-   `GET /api/junctions/:id`
-   `GET /api/junctions/:id/state`
-   `GET /api/junctions/:id/queues`
-   `POST /api/junctions/:id/commands`
-   `POST /api/controller/ack` (or a typed simulation endpoint covering
    ACK/NACK/OFFLINE/delayed ACK)
-   `GET /api/junctions/:id/history`
-   SSE endpoint for live state updates.

Preserve assessment route compatibility where possible. If a global
`/api/v1` prefix is used, document it and ensure the required route is
discoverable.

Do not expose any endpoint that lets clients directly write raw signal
states. Validate DTOs strictly, reject unknown properties, enforce
authentication/authorization, use consistent error responses and
request/correlation IDs, and document all endpoints in Swagger/OpenAPI.

## 13. Security

Implement meaningful security without allowing it to distract from core
correctness.

If authentication is implemented: - Argon2id password hashing. - Secure
HTTP-only SameSite cookies or a well-justified alternative. - Session
expiration/revocation. - CSRF protection for cookie-authenticated
mutations. - Rate limiting for login and sensitive commands. - Explicit
CORS allowlist and secure headers. - Strict DTO validation and body size
limits. - RBAC with explicit permissions. - No wildcard grants. -
Backend authorization on every protected route/use case. - Audit actor
and outcome. - Secret redaction. - Environment-based secrets. - Separate
DB migration/runtime roles.

Suggested roles: ADMIN, SUPERVISOR, OPERATOR, VIEWER. Map roles to
explicit permissions and document the matrix.

Even an ADMIN must not bypass domain safety rules. Frontend visibility
is not authorization.

Do not hardcode real credentials. Provide `.env.example` with
placeholders and a safe demo seed process.

## 14. Frontend implementation

Build a polished, responsive industrial operator console. Use existing
project stack if established; otherwise Next.js + React + TypeScript,
Tailwind and accessible component primitives.

Global shell: - Dark charcoal/slate operations UI. - Sidebar: Overview,
Junctions, Live Monitor, Traffic Simulation, Operator Control,
Controller, Audit & History, Settings. - Top bar: selected junction,
API/SSE/controller status, operator identity and notifications. -
Red/amber/green semantics plus text labels/icons; never color alone.

Pages:

### Overview

-   Total/healthy/degraded junctions.
-   Total queued vehicles.
-   Active emergencies.
-   Pending controller commands.
-   Junction cards.
-   Recent events.
-   API/database/worker/controller/SSE health.

### Live Junction Monitor

-   SVG top-down four-way intersection.
-   NORTH/SOUTH/EAST/WEST signal lamps.
-   Desired and actual signal states independently.
-   Queue count and queue detail.
-   Mode/controller status.
-   Transition stage/deadline.
-   Transition timeline.
-   Clear DEGRADED/FAIL_SAFE banner.

### Traffic Simulation

-   Junction, vehicle ID/type, direction, arrival/clearance and sequence
    inputs.
-   Arrival/clearance actions.
-   Multi-vehicle generation.
-   One-click stress test with 4--5 rapid requests.
-   Per-request result and resulting authoritative state.

### Operator Control

-   Manual NORTH/SOUTH or EAST/WEST green intent.
-   Return to automatic.
-   Emergency simulation.
-   Override expiry.
-   Confirmation dialogs.
-   Explain disabled/rejected controls.
-   Never optimistically claim physical execution.

### Controller

-   Connection/heartbeat.
-   Pending commands.
-   Desired/actual.
-   ACK/NACK/OFFLINE/ONLINE/delayed ACK.
-   Timeout and stale command information.

### Audit

-   Paginated/filterable history.
-   Timestamp, event ID, junction, type, actor, direction, mode, result.
-   Search/date/event/direction/mode filters.
-   Detail drawer with correlation and before/after data.

### Junction management

-   List/create/configure junctions.
-   Transition durations, scheduler weights, manual expiry and
    controller simulation settings.
-   Safe configuration update policy and audit.

Use TanStack Query or existing server-state tooling, SSE with
reconnect/backoff and polling fallback, shared API contracts, form
validation, loading skeletons, error banners, accessible keyboard/focus
behavior and responsive layouts.

UI actual state must come only from backend-confirmed actual-state data.
Do not infer it from desired state.

## 15. Testing requirements

Write tests throughout implementation.

Domain unit tests: - legal/illegal transitions. - minimum 5s YELLOW and
2s ALL_RED. - no conflicting greens. - no direct GREEN-to-GREEN. -
scheduler formula/tie-breaking. - queue semantics. - duplicate/stale/gap
telemetry. - emergency/manual arbitration and expiry. - degraded-mode
inhibition. - desired/actual separation. - stale ACK rejection.

Integration tests: - junction creation. - telemetry and idempotency. -
queue persistence. - manual/emergency commands. - controller responses
and timeout. - audit filters and immutability. - RBAC. - restart
recovery.

Concurrency tests: - 100 simultaneous arrivals. - 100 duplicates of same
event ID. - concurrent arrival/clearance. - emergency/manual/controller
failure race. - two junctions in parallel. - competing workers for same
due work.

Property-based tests: Generate event/command sequences and assert after
every committed operation: - no conflicting greens. - no illegal phase
transition. - no negative/inconsistent queues. - stale ACK never
overwrites newer state. - no raw signal write path.

Fault-injection tests: - controller offline during transition. - NACK. -
delayed ACK after timeout. - stale ACK. - process restart during
YELLOW/ALL_RED. - worker crash after claim. - database outage. -
duplicate outbox delivery.

Frontend E2E: - create second junction. - send arrival/clearance. -
watch live update. - trigger emergency. - NACK/offline and degraded
banner. - filter audit. - run stress test. - recover from SSE/backend
disconnection.

Use injected clocks and deterministic test helpers instead of flaky
sleeps. Run the tests and report exact results. Never state tests passed
unless you ran them.

## 16. Documentation and submission artifacts

Maintain: - README.md with all six assessment-mandated sections. -
`docs/architecture.md` - `docs/database.md` - `docs/state-machine.md` -
`docs/security.md` - `docs/recovery.md` - `docs/testing.md` -
Architecture/state/sequence diagrams where useful. - Swagger/OpenAPI. -
Postman collection with all key scenarios. - Docker Compose. -
`.env.example`. - Demo seed data and setup instructions.

README implementation status must be truthful: Not started, In progress,
Implemented, Verified, Partially implemented or Deferred. Include test
evidence and known limitations. Disclose AI/tool usage accurately.

## 17. Work method and execution discipline

Work incrementally in milestones:

A. Repository inspection and implementation gap report. B.
Architecture/contracts and domain tests. C. State machine and safety
invariants. D. Queue and telemetry semantics. E. Scheduler and
arbitration. F. Database/migrations/repositories. G. Transactional
concurrency. H. Worker, transition deadlines and outbox. I. Controller
simulation and reconciliation. J. REST APIs/OpenAPI. K.
Authentication/RBAC/security. L. Frontend shell and live monitor. M.
Simulation, operator controls, controller UI, audit and junction
management. N. Concurrency/property/fault/E2E tests. O. Crash recovery
verification. P. README/docs/Postman/Docker/CI and clean-clone
verification.

At each milestone: 1. State what you intend to change. 2. Inspect the
relevant files. 3. Make focused changes. 4. Run formatting, lint,
typecheck and relevant tests. 5. Inspect diffs. 6. Fix regressions
before proceeding. 7. Update documentation/status. 8. Commit logical
changes if git workflow and user permission allow; never rewrite history
or discard user changes.

Do not leave a large untested code dump. Prefer small, reviewable
commits and a working state at each stage.

If tool access permits direct repository operations, use it. If a
command fails, diagnose and retry appropriately rather than pretending
success. Never invent paths, test results, API outputs or deployment
status.

## 18. Definition of done

The project is ready for submission only when:

-   The repository installs from a clean clone.
-   Database migrations and seed work.
-   Backend and frontend start using documented commands.
-   All safety invariants have automated tests.
-   Telemetry idempotency and sequence behavior are tested.
-   Concurrent operations are protected by database-backed strategy.
-   Desired and actual states are distinct.
-   Controller ACK/NACK/OFFLINE/delayed ACK are demonstrable.
-   Restart recovery is implemented/tested to the documented extent.
-   Dashboard has all required operational screens and working stress
    test.
-   Audit history is filterable and protected from normal mutation.
-   API docs and collection are included.
-   README contains all mandatory sections.
-   Security controls are tested where implemented.
-   Known limitations and unimplemented features are explicitly
    documented.
-   Final report lists actual commands run, test results, remaining
    issues and repository status.

## 19. Final instruction

Start by inspecting the actual repository and report its current state.
Then continue with the implementation in the milestone order above. Do
not stop at the report or architecture plan. Your goal is a complete,
coherent, tested and reviewer-ready implementation, while preserving
existing user work and being honest about anything that remains
incomplete.
