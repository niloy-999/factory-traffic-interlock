# Factory Floor Traffic & Bay Interlock System

> **CSI Smart Tech --- Full-Stack / Backend Developer Intern Assessment
> (V3)**
>
> **Project status:** Planning / implementation in progress. This README
> is a living document. Do not mark a feature as complete until it is
> implemented, tested, and verified.

## 1. Project overview

The Factory Floor Traffic & Bay Interlock System is an industrial
traffic-management simulation for coordinating vehicles through
configurable factory junctions. It models vehicle telemetry, directional
queues, deterministic phase scheduling, emergency preemption, operator
commands, simulated PLC/controller communication, and an operational
dashboard.

The system is designed around four principles:

1.  **Safety first:** conflicting green phases must never be authorized,
    and phase changes must respect the mandatory clearance sequence.
2.  **Desired state is not actual state:** issuing a controller command
    does not prove that the controller executed it.
3.  **Durable, concurrency-safe operations:** duplicate, concurrent,
    delayed, and out-of-order events must not corrupt operational state.
4.  **Clear separation of concerns:** the domain engine must be testable
    without HTTP, a browser, NestJS, Prisma, or a physical controller.

This repository implements a **simulation and assessment prototype**,
not a certified industrial traffic controller. Real-world deployment
would require independent hardware interlocks, controller-side fail-safe
mechanisms, hazard analysis, safety validation, and applicable
industrial certification.

## 2. Assessment requirements

The source assessment specifies the following mandatory behavior.

### 2.1 Architecture

-   REST API transport layer (MQTT is optional).
-   Framework-independent domain engine containing state machine,
    scheduling, and safety invariants.
-   Persistent storage for junction state and audit history.
-   Controller adapter that simulates physical PLC/signal controllers.
-   The domain/UI must not hardcode Junction A; junctions must be
    dynamically configurable.

### 2.2 Non-negotiable safety invariants

1.  **No conflicting greens:** NORTH+SOUTH and EAST+WEST must never be
    GREEN simultaneously.
2.  **Mandatory clearance:** GREEN → YELLOW (5 seconds) → ALL_RED (2
    seconds) → GREEN. Direct GREEN → GREEN transitions are forbidden.
3.  **No direct state writes:** clients submit intents/commands (for
    example, `MANUAL_GREEN_REQUEST`), never raw signal states.
4.  **Desired vs actual:** desired and actual controller states are
    tracked separately. Divergence or a command timeout must put the
    system into `DEGRADED` / `FAIL_SAFE` handling.

### 2.3 Backend scope

-   `POST /api/telemetry/events` handles `VEHICLE_ARRIVED` and
    `VEHICLE_CLEARED`.
-   Telemetry includes `event_id`, `vehicle_id`, `vehicle_type`,
    `sequence_no`, and timestamp. Vehicle priority order:
    `EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE`.
-   Reject malformed payloads, deduplicate by `event_id`, handle
    out-of-order sequence numbers safely, and never allow queues below
    zero.
-   Deterministic scheduling considers queue size, vehicle priority,
    wait time, and starvation protection. Document the scoring formula.
-   Never use blocking `sleep()` calls inside HTTP handlers.
-   Emergency preemption uses a safe `YELLOW → ALL_RED → GREEN`
    transition for the emergency direction.
-   Support `MANUAL_GREEN_REQUEST` and `RETURN_TO_AUTOMATIC` at
    `POST /api/junctions/:id/commands`.
-   Document policy for conflicting operator commands, emergency during
    MANUAL mode, and manual override expiration.
-   Protect concurrent events with a documented strategy such as
    per-junction serialization, database row locking, or optimistic
    locking.
-   Provide controller ACK/NACK/OFFLINE/delayed-ACK simulation,
    filterable immutable audit history, and dynamic junction creation.
-   Persist mode, queues, and audit logs. Document recovery after a
    crash during a transition.

### 2.4 Frontend scope

-   Live intersection view showing desired vs actual signals, queues,
    active mode, and controller status.
-   Real-time updates without page reload using polling, SSE, or
    WebSocket.
-   Operator panel for arrivals, clearances, emergency vehicles, manual
    override, and controller responses.
-   One-click concurrent stress test that fires 4--5 rapid events.
-   Filterable audit/event history.
-   Junction switching and creation.
-   Loading states, disabled/optimistic control states, and graceful
    backend error handling.

### 2.5 Required README sections from the assessment

This README includes the six requested topics:

1.  Architecture & Concurrency Strategy.
2.  Scheduling & State Machine.
3.  Crash Recovery Protocol.
4.  Assumptions / Questions / Requirement Issues.
5.  Implementation Status & Next Steps.
6.  AI / Tool Usage.

## 3. Proposed technology stack

The following is the proposed implementation stack. Update this section
if the repository already contains a sound, compatible stack; do not
rewrite working infrastructure merely to match this proposal.

  -----------------------------------------------------------------------
  Area                                Proposed choice
  ----------------------------------- -----------------------------------
  Language                            TypeScript with strict compiler
                                      settings

  Runtime                             Node.js

  Backend                             NestJS

  Frontend                            Next.js + React

  Database                            PostgreSQL

  ORM/migrations                      Prisma

  Package manager                     pnpm workspaces

  API documentation                   OpenAPI / Swagger

  Backend unit tests                  Jest (or the repository's existing
                                      compatible runner)

  HTTP integration tests              Supertest

  Frontend E2E                        Playwright

  Styling/components                  Tailwind CSS and accessible
                                      component primitives

  Local infrastructure                Docker Compose

  Live updates                        Server-Sent Events (SSE), with
                                      reconnect and polling fallback

  CI                                  GitHub Actions
  -----------------------------------------------------------------------

Avoid unnecessary distributed infrastructure for this assessment. A
modular monolith with a separate worker process is sufficient unless a
concrete requirement justifies additional services.

## 4. Architecture

### 4.1 Logical layers

``` text
Operator Console (Next.js)
        |
        | REST commands/queries + SSE updates
        v
Presentation / Transport (NestJS controllers, DTO validation)
        |
        v
Application Layer (use cases, orchestration, authorization)
        |
        +--------------------------+
        |                          |
        v                          v
Domain Engine                 Ports / Interfaces
- State machine               - Junction repository
- Safety invariants           - Telemetry repository
- Scheduler                   - Audit repository
- Queue rules                 - Controller adapter
- Arbitration                 - Clock / event publisher
        |                          |
        +-------------+------------+
                      |
                      v
             Infrastructure
             - PostgreSQL / Prisma
             - Per-junction transaction/locking
             - Durable outbox + worker
             - Simulated controller
             - SSE publisher
```

### 4.2 Domain independence

The domain package must not import NestJS, Prisma, HTTP request/response
types, React, browser APIs, or database clients. It should accept
explicit inputs (including a supplied clock/time) and return
deterministic decisions/events.

Use interfaces/ports at the application boundary. Infrastructure
implements those ports.

### 4.3 Suggested monorepo layout

Adapt this to the actual repository, preserving existing conventions
where sensible.

``` text
apps/
  api/                 # NestJS REST API
  worker/              # Durable background processing (or API worker entrypoint)
  web/                 # Next.js operator console
packages/
  domain/              # Framework-independent domain engine
  contracts/           # Shared DTO schemas and API/event contracts
  config/              # Shared lint/TypeScript configuration, if useful
prisma/
  schema.prisma
  migrations/
  seed.ts
docs/
  architecture.md
  database.md
  state-machine.md
  security.md
  recovery.md
  testing.md
postman/
  collection.json
tests/
  integration/
  concurrency/
  fault-injection/
docker-compose.yml
.env.example
README.md
```

## 5. Domain model

### 5.1 Directions and compatible phases

The assessment names four directions and two compatible pairs:

-   `NORTH_SOUTH`: NORTH and SOUTH signals operate together.
-   `EAST_WEST`: EAST and WEST signals operate together.

Proposed signal state type:

``` ts
type SignalState = "RED" | "YELLOW" | "GREEN";
type Direction = "NORTH" | "SOUTH" | "EAST" | "WEST";
type PhaseGroup = "NORTH_SOUTH" | "EAST_WEST" | "ALL_RED";
type JunctionMode = "AUTOMATIC" | "MANUAL" | "EMERGENCY" | "DEGRADED";
```

For the two-phase model, NORTH/SOUTH share one phase and EAST/WEST share
the other. The active phase must never conflict with the other phase.

### 5.2 Signal phase lifecycle

A normal phase change must follow:

``` text
Current phase GREEN
        |
        v
Current phase YELLOW (minimum 5 seconds)
        |
        v
ALL_RED (minimum 2 seconds)
        |
        v
Target phase GREEN
```

No client or application use case may skip a stage. The domain
transition function must reject illegal transitions. Timers are
persisted deadlines processed by a background worker; no blocking sleep
is allowed in request handlers.

A timer expiring is not proof that a physical controller executed the
transition. Actual state must be reconciled from a valid controller
acknowledgement/feedback model.

### 5.3 Vehicle model and queues

Vehicle types and priority order:

1.  `EMERGENCY`
2.  `TRUCK`
3.  `FORKLIFT`
4.  `EMPLOYEE_VEHICLE`

Each active queue entry should retain vehicle ID, type, direction,
arrival time, accepted sequence number, and source event reference.
Define whether one vehicle may have only one active queue entry per
junction; recommended default is one active entry per vehicle per
junction.

Arrival creates an active queue entry only if valid and not already
queued. Clearance removes a matching active entry. An unknown or
repeated clearance must not decrement a count or make a queue negative.

### 5.4 Operational modes and arbitration

Proposed arbitration policy:

-   `DEGRADED`: inhibits ordinary scheduling and unsafe commands while
    state/controller reconciliation is required.
-   `EMERGENCY`: supersedes MANUAL and AUTOMATIC intents; the emergency
    movement still follows mandatory clearance.
-   `MANUAL`: authorized operator intent takes precedence over automatic
    scheduling, but never bypasses safety transitions.
-   `AUTOMATIC`: deterministic scheduler chooses the next phase.

Conflicting operator commands are serialized per junction. The accepted
command order is determined by the durable processing order, not assumed
HTTP arrival order. A later accepted manual intent may replace an
earlier pending manual intent if no unsafe transition has been bypassed.
Record accepted and rejected commands with reasons.

Manual override expiry must be configurable per junction. Proposed
demonstration default: five minutes. Expiration requests a safe return
to automatic mode; it must not directly rewrite signals.

Emergency requests should be tracked until the relevant vehicle clears.
If multiple emergency vehicles are active, use a deterministic policy
(for example, oldest accepted emergency request first, with stable
tie-breaking). Document any limitations of representing multiple
emergency vehicles within the two-phase model.

## 6. Scheduling algorithm

The assessment requires queue size, vehicle priority, wait time, and
starvation protection, but does not prescribe numeric weights. The
following is a proposed, configurable scoring model and must be
documented as an implementation choice.

For each eligible phase group `d`:

``` text
score(d) =
    Wq * queue_count(d)
  + Wp * highest_vehicle_priority(d)
  + Wt * min(oldest_wait_seconds(d), max_wait_seconds)
  + Ws * starvation_factor(d)
```

Proposed initial values (tune through tests, not arbitrary UI changes):

  Parameter                                          Initial value
  --------------------------- ------------------------------------
  Queue weight `Wq`                                             10
  Priority weight `Wp`                                           1
  Wait weight `Wt`                                             0.5
  Starvation weight `Ws`                                        20
  Maximum wait contribution                            120 seconds
  Starvation factor             `min(oldest_wait_seconds / 60, 5)`

Proposed vehicle priority scores: EMERGENCY 1000, TRUCK 100, FORKLIFT
30, EMPLOYEE_VEHICLE 10. Emergency traffic should normally use a
dedicated preemption path, not merely rely on a large ordinary score.

Tie-breaking must be deterministic: highest score, then oldest wait,
then a stable configured phase order. Use integer/fixed-point arithmetic
or carefully specified decimal handling if floating-point comparisons
could produce unstable ties. Inject the clock into domain logic for
reproducible tests.

## 7. Persistence and database design

Use PostgreSQL transactions and database constraints as the
authoritative concurrency boundary. The exact schema should be
normalized enough to preserve history and avoid duplicated mutable
truth.

### 7.1 Proposed entities/tables

  -----------------------------------------------------------------------
  Table                               Purpose / important data
  ----------------------------------- -----------------------------------
  `junctions`                         ID, unique name/code, status,
                                      configuration

  `junction_states`                   Junction ID, mode, phase,
                                      transition data, version

  `junction_signals`                  Per-direction desired state, actual
                                      state, confidence/status, updated
                                      time

  `vehicles`                          Vehicle identity and type (if a
                                      registry is useful)

  `vehicle_queues`                    Active vehicle queue membership,
                                      direction, arrival time, sequence

  `telemetry_events`                  Unique event ID, junction, vehicle,
                                      event type, sequence, timestamp,
                                      payload/result

  `vehicle_sequences`                 Highest accepted sequence per
                                      vehicle and relevant scope

  `transitions`                       From/to phase, stage,
                                      start/deadline, target phase,
                                      status

  `controller_commands`               Unique command ID, target, status,
                                      version, timeout, retry metadata

  `controller_acknowledgements`       Command ID, ACK/NACK/OFFLINE
                                      result, received time, details

  `audit_events`                      Append-only actor/system event
                                      history and before/after metadata

  `outbox_events`                     Durable messages awaiting
                                      dispatch/processing

  `operators`                         Operator account, password hash,
                                      status

  `roles` / `operator_roles`          Role assignments

  `sessions`                          Revocable authenticated sessions,
                                      if database-backed sessions are
                                      selected
  -----------------------------------------------------------------------

Do not create unnecessary tables if a well-justified simpler model is
more appropriate. Explain the final schema in `docs/database.md`.

### 7.2 Database constraints and indexes

At minimum:

-   Unique `junctions.code` (or equivalent stable identifier).
-   Unique `telemetry_events.event_id` within the intended idempotency
    scope.
-   Positive sequence numbers.
-   Valid enum/check constraints for event types, modes and statuses.
-   Unique active queue membership for `(junction_id, vehicle_id)` if
    one active queue entry is the chosen rule.
-   Foreign keys for junction, vehicle, command and actor references.
-   Indexes for queue lookup by junction/direction/arrival time.
-   Indexes for audit filtering by junction/time/event
    type/direction/mode.
-   Indexes for pending transitions, controller timeouts and unprocessed
    outbox events.
-   Queue mutations performed transactionally; never rely on a
    separately maintained count that can drift from queue entries unless
    it is safely reconciled.

A database constraint/trigger may provide defense-in-depth for
conflicting persisted GREEN states, but it cannot prove physical signal
safety. Domain validation and controller/hardware interlocks remain
essential.

### 7.3 Transaction boundaries

A telemetry event transaction should atomically:

1.  Acquire the junction's concurrency lock.
2.  Insert/deduplicate the event using a unique constraint.
3.  Validate vehicle sequence/order.
4.  Apply queue changes.
5.  Update the vehicle sequence watermark.
6.  Re-evaluate scheduling intent if needed.
7.  Append audit information.
8.  Insert any durable outbox event.
9.  Increment junction version.
10. Commit.

A duplicate event must return an explicit duplicate/idempotent result
without repeating side effects.

## 8. Concurrency strategy

Use **per-junction serialization backed by PostgreSQL**, not only an
in-memory mutex.

Recommended implementation:

-   Start a database transaction for each state-changing junction
    operation.
-   Lock the relevant `junction_states` row with `SELECT ... FOR UPDATE`
    (or the equivalent Prisma-supported raw query).
-   Process all state changes for that junction inside the transaction.
-   Use unique constraints for event and command idempotency.
-   Use a version column for optimistic consistency where appropriate.
-   Keep transactions short; never wait for a controller or timer while
    holding a database transaction.
-   Use a durable outbox for commands/events that must be delivered
    after commit.
-   Use stable lock ordering if more than one row must be locked.
-   Ensure multiple worker/API instances cannot process the same due
    transition or outbox item concurrently (row claiming/locking,
    leases, or equivalent).
-   Handle transaction retry for serialization/deadlock errors with
    bounded retries and jitter where appropriate.

Junction A and Junction B should be independently processable. An
in-memory actor/queue may improve local ordering, but database locking
remains necessary for multi-process correctness.

Do not claim strict ordering by HTTP arrival time. Define authoritative
processing order through durable transaction/sequence semantics.

## 9. Telemetry semantics and idempotency

Required event types:

``` ts
type TelemetryEventType = "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";
```

Required fields from the assessment:

-   `event_id`
-   `vehicle_id`
-   `vehicle_type`
-   `sequence_no`
-   `timestamp`

The implementation also needs junction and direction information to
associate a vehicle with a queue. Validate these explicitly.

Sequence semantics must be documented. Recommended scope: per
`(junction_id, vehicle_id)` unless the source device protocol clearly
defines another scope.

-   Exact duplicate `event_id`: return the prior result or an explicit
    duplicate response; no repeated side effect.
-   Stale/out-of-order sequence: reject or safely quarantine; never
    apply an event that would corrupt queue membership.
-   Sequence gap: record a gap warning; do not fabricate missing events.
    Whether to accept the event depends on whether the resulting
    operation is independently safe.
-   Arrival for already-active vehicle: return a conflict/idempotent
    business result; do not duplicate queue membership.
-   Clearance for absent vehicle: return a safe no-op/rejection; never
    decrement below zero.
-   Validate timestamps, but do not trust client timestamps as the sole
    ordering authority.

## 10. Controller adapter and desired/actual state

The controller adapter simulates a PLC boundary. It must not be treated
as a database shortcut.

Controller command lifecycle:

``` text
PENDING -> SENT -> ACKNOWLEDGED
                 -> NACKED
                 -> TIMED_OUT
                 -> OFFLINE / UNKNOWN
```

Every command should carry a unique command ID, junction ID, target
configuration, state/command version, issue time, deadline, and
correlation ID.

Rules:

-   Sending a command updates desired state/command tracking, not actual
    state.
-   Actual state changes only after a valid, matching, non-stale
    acknowledgement/feedback event according to the simulation protocol.
-   An ACK for an older command must not overwrite a newer state.
-   NACK, timeout, or controller offline must be visible and must
    trigger DEGRADED/FAIL_SAFE handling when the actual state is
    uncertain or the safety-critical command failed.
-   Do not automatically retry a command if doing so could create
    ambiguous physical execution. Define safe retry/idempotency
    semantics.
-   Recovery requires controller reconciliation; do not assume the
    desired state was executed during a process crash.

The simulation should support ACK, NACK, OFFLINE, ONLINE/recovery, and
delayed ACK as requested.

## 11. Crash recovery

Persist:

-   Junction mode and phase/stage.
-   Desired signal states.
-   Last known actual signal states plus confidence/known status.
-   Active vehicle queues.
-   Accepted telemetry sequence watermarks.
-   Transition start and deadline.
-   Pending controller commands and command versions.
-   Controller connectivity/status.
-   Audit history.
-   Outbox state.

On restart:

1.  Load persisted junction and worker state.
2.  Treat controller actual state as uncertain until reconciled if
    feedback cannot be trusted across restart.
3.  Identify transitions that were pending or whose deadlines elapsed.
4.  Identify commands left pending/sent/unknown.
5.  Prevent normal scheduling while a safety-critical controller state
    is uncertain.
6.  Reconcile controller state through the adapter/status protocol.
7.  Resume only through a valid safe transition; never skip YELLOW or
    ALL_RED.
8.  Record recovery decisions in the audit log.

A worker must claim due transitions atomically so multiple worker
instances cannot execute the same transition twice.

## 12. API design

Base path: `/api/v1` (or `/api` if preserving the exact assessment route
is important; document any prefix mapping).

Required endpoints:

  ------------------------------------------------------------------------------
  Method                  Endpoint                    Purpose
  ----------------------- --------------------------- --------------------------
  POST                    `/telemetry/events`         Ingest arrival/clearance
                                                      telemetry

  POST                    `/junctions`                Create/configure junction

  GET                     `/junctions`                List junctions

  GET                     `/junctions/:id`            Junction details

  GET                     `/junctions/:id/state`      Current mode and
                                                      desired/actual state

  GET                     `/junctions/:id/queues`     Directional queues

  POST                    `/junctions/:id/commands`   Manual/automatic intent
                                                      commands

  POST                    `/controller/ack`           Simulate controller
                                                      acknowledgement/response

  GET                     `/junctions/:id/history`    Filterable immutable audit
                                                      history

  GET                     `/junctions/:id/stream`     SSE updates (additional)
  ------------------------------------------------------------------------------

Controller simulation may use one typed endpoint for
ACK/NACK/OFFLINE/delayed ACK or separate convenience endpoints, provided
all required behaviors are testable.

No public API may accept raw signal-state writes from clients. API
payloads represent intents, telemetry, or controller simulation events.

Document request/response schemas, validation errors, authentication,
status codes, idempotency behavior and examples in OpenAPI/Swagger and
the API collection.

## 13. Security plan

Security is an implementation goal, but it must not be confused with the
assessment's explicit safety invariants.

### 13.1 Authentication and authorization

Proposed roles:

-   `ADMIN`: manage junctions/operators/configuration and all permitted
    operational actions.
-   `SUPERVISOR`: supervise operations and authorize emergency-related
    actions as defined.
-   `OPERATOR`: telemetry simulation and permitted operational commands.
-   `VIEWER`: read-only monitoring and history.

Use explicit permissions, not wildcard grants. Enforce authorization in
the backend on every protected operation. Hiding a frontend button is
not authorization.

Use Argon2id password hashing and secure, HTTP-only, SameSite cookies if
session authentication is implemented. Use CSRF protection for
cookie-authenticated state-changing requests. Seed only a clearly
documented development/demo account; require environment-provided
credentials and avoid hardcoded production passwords.

### 13.2 API and application security

-   Strict DTO/schema validation and reject unknown fields.
-   Request body size limits.
-   Rate limiting for login, telemetry and operator commands.
-   Explicit CORS allowlist.
-   Security headers.
-   CSRF protection where applicable.
-   Parameterized database access.
-   Prevent mass assignment.
-   Validate junction ownership/scope on every request.
-   Redact secrets, credentials and sensitive data from logs.
-   Use generic external error messages; do not leak stack traces.
-   Validate controller command IDs, versions, status transitions and
    correlation.
-   Protect against replay and stale ACKs.
-   Use TLS in deployed environments.
-   Keep secrets out of source control and provide `.env.example` only.

### 13.3 Database and audit security

-   Separate migration and runtime database roles.
-   Grant runtime role only required privileges.
-   Avoid superuser runtime credentials.
-   Restrict audit UPDATE/DELETE through database permissions and/or
    triggers.
-   Insert audit records transactionally with the operation they
    describe.
-   Record actor/system identity, action, junction, timestamp,
    correlation ID, outcome and relevant before/after data.
-   Do not log passwords, cookies, session tokens or secrets.

### 13.4 Safety is independent of authorization

Even an ADMIN cannot bypass the domain safety rules. Authorization
answers who may request an operation; the domain engine decides whether
that operation is valid and safe to progress.

## 14. Frontend and UX plan

Build a responsive industrial operator console, not a generic CRUD admin
template.

### 14.1 Visual language

-   Dark charcoal/slate foundation suitable for an operations console.
-   Green, amber and red reserved for operational states.
-   Text labels and icons in addition to colors.
-   Monospaced typography for IDs, timestamps and telemetry.
-   Dense but readable information hierarchy.
-   Keyboard accessibility, visible focus, contrast and reduced-motion
    support.

### 14.2 Global shell

**Sidebar navigation:**

-   Overview
-   Junctions
-   Live Monitor
-   Traffic Simulation
-   Operator Control
-   Controller
-   Audit & History
-   Settings

**Top bar:**

-   Application identity.
-   Selected junction.
-   API/backend connectivity.
-   SSE connectivity.
-   Controller connectivity.
-   Authenticated operator and role.
-   Notifications/user menu.

### 14.3 Overview dashboard

Show:

-   Total junctions.
-   Healthy and degraded junctions.
-   Total queued vehicles.
-   Active emergency requests.
-   Pending controller commands.
-   Junction status cards.
-   Recent operational events.
-   API/database/worker/controller/SSE health.

### 14.4 Live Junction Monitor

This is the primary screen.

-   SVG top-down four-way intersection with NORTH/SOUTH/EAST/WEST roads.
-   Signal lamp for each direction.
-   Desired state and actual state displayed independently.
-   Queue count and queue details by direction.
-   Active mode and controller status.
-   Current transition stage and remaining time/deadline.
-   Transition timeline.
-   Clear DEGRADED/FAIL_SAFE banner when appropriate.

Only backend-confirmed state should be represented as actual. The UI
must not optimistically show a controller command as executed.

### 14.5 Traffic Simulation

Provide forms for junction, vehicle ID/type, direction, event type and
sequence number. Include arrival, clearance, multi-vehicle generation
and random traffic simulation where safe and deterministic.

Provide a one-click concurrent stress test that submits 4--5 rapid
events (for example, truck arrival, emergency arrival, manual request,
another arrival, and controller NACK). Show each request's result,
correlation/event ID, and resulting authoritative junction state.

### 14.6 Operator Control

-   Request NORTH/SOUTH green.
-   Request EAST/WEST green.
-   Return to automatic.
-   Trigger emergency simulation.
-   Show manual override expiry.
-   Confirmation dialogs for consequential commands.
-   Disable conflicting controls while a command is pending or mode
    prohibits the action.
-   Explain why a command is unavailable/rejected.

The UI requests intents only; it never writes signal states.

### 14.7 Controller Simulation

-   Connection/heartbeat status.
-   Pending command list.
-   Desired vs actual state.
-   ACK, NACK, OFFLINE, ONLINE and delayed ACK simulation.
-   Command detail and timeout.
-   Clear warning when actual state is unknown or divergent.

### 14.8 Audit and Event History

Filterable, paginated table with timestamp, event ID, junction, type,
actor, direction, mode and outcome. Provide search, date range, event
type, direction and mode filters. A detail drawer should show
correlation ID, command linkage, reason, and relevant before/after
metadata.

### 14.9 Junction Management

List, create and configure junctions. Configuration should include
transition durations, scheduler weights, manual override expiry and
controller simulation settings. Configuration changes must be validated
and audited. Do not allow unsafe reconfiguration during an active
transition without a defined safe policy.

### 14.10 Frontend data and error handling

-   TanStack Query (or existing compatible server-state library) for API
    state.
-   SSE for live updates.
-   Reconnect with backoff and polling fallback.
-   Local React state for forms, dialogs and filters.
-   Shared typed API client/contracts.
-   Loading skeletons and explicit pending states.
-   Persistent backend-offline/degraded banners.
-   Field-level validation and accessible notifications.
-   Invalidate/refetch authoritative state after commands and SSE
    updates.

## 15. Testing strategy

Tests must be developed alongside implementation, not postponed until
the end.

### 15.1 Domain unit tests

-   All legal/illegal state transitions.
-   Conflicting green prevention.
-   Exact minimum YELLOW and ALL_RED durations.
-   No direct GREEN-to-GREEN transition.
-   Scheduler scoring and deterministic tie-breaks.
-   Queue arrival/clearance semantics.
-   Duplicate and stale telemetry.
-   Emergency/manual/automatic arbitration.
-   Manual expiry.
-   Degraded-mode inhibition.
-   Desired/actual separation.
-   Stale ACK rejection.

Inject time/clock dependencies so tests do not depend on arbitrary
sleeps.

### 15.2 API and database integration tests

-   Junction creation and configuration.
-   Valid/invalid telemetry.
-   Duplicate event ID.
-   Out-of-order sequence.
-   Queue never negative.
-   Manual command and return to automatic.
-   Emergency preemption.
-   ACK/NACK/OFFLINE/delayed ACK.
-   Timeout.
-   Filterable audit history.
-   Unauthorized access.
-   Database constraint enforcement.
-   State persistence across restart.

### 15.3 Concurrency tests

-   100 simultaneous unique arrivals to one junction: all valid unique
    events applied once, queue count correct.
-   100 simultaneous copies of one event ID: exactly one logical effect.
-   Concurrent arrivals and clearances for the same vehicle: invariant
    preserved according to sequence semantics.
-   Simultaneous emergency/manual/controller failure: deterministic
    arbitration, no illegal phase.
-   Junction A and B operations in parallel: no cross-junction state
    contamination.
-   Multiple workers attempting the same due transition/outbox item:
    only one successful claim/effect.

### 15.4 Property-based tests

Generate command/event sequences and assert after every accepted
operation:

-   No conflicting greens.
-   No illegal phase transition.
-   Queue membership/count consistency.
-   No negative queue.
-   Stale ACK cannot overwrite newer command state.
-   No client command can write raw signal state.

### 15.5 Fault-injection tests

-   Controller goes offline during transition.
-   NACK during a safety-critical command.
-   Delayed ACK arrives after timeout.
-   Old ACK arrives after a newer command.
-   API process crashes during YELLOW or ALL_RED.
-   Worker crashes after claiming work.
-   Database temporarily unavailable.
-   Outbox event delivered more than once.
-   Restart with unknown actual controller state.

### 15.6 Frontend E2E tests

-   Create Junction B.
-   Submit arrival and clearance.
-   Observe live queue update.
-   Trigger emergency.
-   Observe transition stages.
-   Simulate NACK/offline.
-   Verify degraded banner and disabled controls.
-   Filter audit history.
-   Run concurrent stress test.
-   Recover from SSE/backend disconnection.

Do not claim test coverage or passing results unless they were measured
in the current repository/CI run.

## 16. Development workflow and quality gates

Recommended implementation order:

1.  Inspect the existing repository and assessment; record current state
    before changing files.
2.  Confirm architecture, assumptions, API contracts and safety
    semantics.
3.  Initialize/align monorepo and development tooling.
4.  Implement domain types, state machine and invariant tests.
5.  Implement queue and telemetry semantics.
6.  Implement deterministic scheduler and arbitration.
7.  Implement database schema, migrations and repositories.
8.  Implement per-junction transactional concurrency.
9.  Implement durable transitions, worker and outbox.
10. Implement controller adapter and reconciliation.
11. Implement REST endpoints and OpenAPI.
12. Implement authentication, RBAC and security controls.
13. Implement frontend shell and live monitor.
14. Implement simulation, operator controls, controller UI, audit and
    junction management.
15. Implement concurrency, property-based, fault-injection and E2E
    tests.
16. Implement crash recovery and verify restart scenarios.
17. Complete docs, Postman collection, Docker setup and CI.
18. Perform a clean-clone verification and final security/safety review.

### Quality gates for every milestone

-   Type-check passes.
-   Lint/format checks pass.
-   Relevant unit tests pass.
-   Integration tests pass where applicable.
-   No new unsafe state transition.
-   Database migrations are reproducible.
-   No secrets committed.
-   README status matches actual implementation.
-   Changes are committed in small, logical commits.

## 17. Local development and deployment

The target should be a reproducible Docker Compose environment with
PostgreSQL, API, worker and web application.

Provide:

-   `.env.example` with placeholders.
-   Database migration command.
-   Seed command for development/demo data.
-   Development command.
-   Production-like Compose command.
-   Test commands.
-   Swagger URL.
-   Dashboard URL.
-   Demo credentials sourced from environment or documented safe seed
    procedure.

Example commands (update to match the actual scripts):

``` bash
pnpm install
docker compose up -d postgres
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Production-like local run:

``` bash
docker compose up --build
```

## 18. Assumptions, questions and requirement issues

Record decisions explicitly. Initial assumptions to validate:

1.  NORTH/SOUTH are one compatible signal group and EAST/WEST are the
    other, as implied by the assessment's no-conflicting-greens rule.
2.  The two-phase intersection model is the required scope; turning
    movements and pedestrian phases are out of scope unless added as an
    extension.
3.  Telemetry needs junction ID and direction in addition to the fields
    listed in the assessment.
4.  Sequence number scope is per junction and vehicle unless a device
    protocol specifies otherwise.
5.  A sequence gap can be recorded and handled safely; missing events
    are never fabricated.
6.  Emergency traffic uses a dedicated arbitration path but still obeys
    clearance.
7.  Emergency direction maps to its compatible phase group; document how
    a single approach maps into the paired group.
8.  Controller ACK semantics are simulated and do not prove real
    hardware execution.
9.  On restart, actual controller state may be unknown and must be
    reconciled.
10. Proposed scheduler weights and manual override expiry are
    implementation choices, not assessment-prescribed values.
11. A software-only fail-safe cannot guarantee physical safety if the
    controller/hardware is faulty.
12. Define what happens if an emergency arrives while the controller is
    offline or while a transition command is uncertain; default to
    degraded/inhibited operation and document the limitation rather than
    assuming the desired phase is safe.

Add any discovered ambiguity, trade-off or incomplete requirement here
during implementation.

## 19. Implementation status and next steps

**Important:** This section is a template until implementation is
verified. Update every item honestly.

  Area                                  Status        Evidence / notes
  ------------------------------------- ------------- ------------------
  Architecture and domain boundaries    Not started   
  State machine and safety invariants   Not started   
  Scheduler                             Not started   
  Queue and telemetry ingestion         Not started   
  PostgreSQL persistence                Not started   
  Concurrency strategy                  Not started   
  Emergency/manual arbitration          Not started   
  Controller simulation                 Not started   
  Durable worker/outbox                 Not started   
  Crash recovery                        Not started   
  REST API / OpenAPI                    Not started   
  Authentication / RBAC                 Not started   
  Operator dashboard                    Not started   
  Concurrent stress test                Not started   
  Audit history                         Not started   
  Automated tests                       Not started   
  Docker / CI                           Not started   
  Postman collection                    Not started   

Suggested status vocabulary: `Not started`, `In progress`,
`Implemented`, `Verified`, `Partially implemented`, `Deferred`.

### Known limitations

-   List only limitations that actually remain at submission time.
-   Distinguish implemented simulation behavior from real industrial
    hardware behavior.
-   Record tests not run, known defects, and deferred features.
-   Do not describe a feature as production-ready solely because its
    happy path works.

## 20. AI / Tool Usage

Disclose AI and development tools accurately. Example wording to adapt
to actual usage:

> ChatGPT was used as an engineering assistance tool for architecture
> planning, identifying safety/concurrency edge cases, implementation
> discussion, test-case design, and documentation assistance. The
> developer reviewed, integrated, and tested the resulting
> implementation. Other tools used: \[list actual tools and their
> purpose\].

Do not claim code was independently authored or fully verified if
AI-generated suggestions or code were used. Record any additional AI
coding tools, IDE assistants, test-generation tools, or external
references actually used.

## 21. API collection and demo scenarios

The repository should include a Postman collection (or equivalent API
collection) covering:

1.  Health check and authentication.
2.  Create Junction A.
3.  Create Junction B.
4.  Read junction state.
5.  Vehicle arrival.
6.  Vehicle clearance.
7.  Duplicate telemetry.
8.  Stale/out-of-order telemetry.
9.  Manual green request.
10. Return to automatic.
11. Emergency arrival and clearance.
12. Controller ACK.
13. Controller NACK.
14. Controller OFFLINE/ONLINE.
15. Delayed ACK and stale ACK.
16. Filter audit history.
17. Concurrent stress scenario.
18. Restart/recovery verification.

## 22. Final submission checklist

-   [ ] Public repository or reviewer access granted.
-   [ ] Clean clone can be installed and run using documented
    instructions.
-   [ ] No secrets or personal credentials committed.
-   [ ] All six assessment README topics are present.
-   [ ] Architecture and concurrency strategy documented.
-   [ ] Scheduling formula and state machine documented.
-   [ ] Crash recovery protocol documented and tested to the implemented
    extent.
-   [ ] Assumptions and unresolved issues documented.
-   [ ] Implementation status accurately reflects the code.
-   [ ] AI/tool usage accurately disclosed.
-   [ ] API documentation available.
-   [ ] API collection included.
-   [ ] Tests and their actual results documented.
-   [ ] Dashboard demonstrates live state, controls, failure handling
    and stress testing.
-   [ ] Limitations of simulated hardware and software-only safety are
    explicit.

------------------------------------------------------------------------

**Assessment reference:** CSI Smart Tech, *Industrial IoT Technical
Assessment: Factory Floor Traffic & Bay Interlock System (V3)*,
three-page assessment supplied with the task.
