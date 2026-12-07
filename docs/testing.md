# Testing

Runner: `node:test` (zero dependencies). Types: `tsc --strict`. Browser: Playwright (dev dependency).

| Suite | Path | Tests | What it proves |
|---|---|---|---|
| Domain | `tests/domain` | 46 | transitions, min 5 s / 2 s (exact boundaries), no conflicting greens, no GREEN->GREEN, scheduler formula/ties/starvation, telemetry semantics, emergency/manual arbitration + expiry, degraded inhibition, recovery conditions, ACK-based dwell, **seeded property tests** |
| Integration | `tests/integration` | 25 | junction creation, timelines (desired and actual dwell measured from audit/ACK timestamps), telemetry outcomes, manual/emergency flows, audit filters + immutability, DB constraints, config rules, REST status codes, RBAC, validation, headers, CORS, rate limit, SSE, OpenAPI |
| Concurrency | `tests/concurrency` | 7 | **real parallelism**: 8 `worker_threads`, each with its own SQLite connection, released by an atomic barrier: 100 simultaneous arrivals; 100 copies of one event id; arrival/clearance races; emergency/manual/controller-failure race (12 trials); two junctions in parallel; 6 competing workers on one outbox; same-instant manual commands |
| Fault injection | `tests/fault` | 20 | NACK, timeout, stale/late/duplicate/unknown ACK, delayed ACK (before/after timeout), divergence, unsafe report, OFFLINE during GREEN, emergency while OFFLINE, duplicate outbox delivery, worker crash after claim, no blind re-send, rollback on DB error, DB outage, **restart during YELLOW**, restart with controller offline |
| E2E | `tests/e2e` | 1 scenario | login failure; live monitor; arrival -> YELLOW -> GREEN without reload; idempotent duplicate; manual with confirmation dialog; controller OFFLINE -> DEGRADED banner -> recovery; audit filter + drawer; second junction; emergency; stress test; offline/online recovery of SSE; viewer is read-only; **zero console errors** |

**Property tests** (hand-rolled seeded PRNG - `fast-check` was not installable offline): 200 + 200 seeds of 400 random operations each (telemetry incl. stale/gap/mismatch, manual commands, returns, injected faults, random ACK health) assert after every step: no conflicting signals, every stage change is a legal successor of the persisted phase, stage order, at most one stage change per evaluation, queue counts consistent and non-negative; plus 100 seeds on telemetry watermarks. "No raw signal write path" is asserted in the HTTP suite (OpenAPI and routes).

**Determinism.** Time is injected; domain/integration/fault tests never sleep. Concurrency and E2E use real time but assert only invariants and eventual states with generous timeouts.

**Mutation sanity check (manual, one-off):** shortening the YELLOW minimum to 1 s failed 6 tests; allowing GREEN->GREEN failed 1 test.

Run: `npm test` (98 tests), `npm run test:e2e`, individual: `npm run test:domain|test:integration|test:concurrency|test:fault`.

**Known gaps:** no coverage tooling, no load/soak test, E2E is a single long scenario (not split per feature), Postman collection not executed.
