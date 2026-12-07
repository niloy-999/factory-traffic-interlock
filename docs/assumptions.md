# Assumptions, questions and requirement issues

## Decisions where the spec was open
1. **Stack.** Starter proposed NestJS/Prisma/PostgreSQL/Next.js/TanStack/Vitest. Replaced by Node-native TypeScript, `node:sqlite`, `node:http`, a no-build SPA, `node:test` (reason: offline sandbox - only what could be run was built).
2. **Sequence scope.** Per `(junction, vehicle)`. Highest sequence wins; a processed no-op still advances the watermark, so a clearance that overtakes its own arrival also invalidates the late arrival.
3. **HTTP mapping.** 201 accepted; 200 duplicate or business no-op; 409 stale sequence / reused `event_id` with different payload; 422 direction/type mismatch on clearance; 400 malformed.
4. **Wait time** uses the server receive time (client timestamps are validated but not trusted for ordering).
5. **Emergency authorization.** Emergency telemetry requires SUPERVISOR/ADMIN (sensors would use a service credential; there is no API-key mechanism yet).
6. **Initial state** of a new junction is ALL_RED with unknown actual state; the first green goes to the first group in `phase_order`.
7. **DEGRADED never recovers automatically while the controller is unresponsive**; it needs a confirmed ALL_RED.
8. **Manual intent after restart** is dropped (see recovery.md).
9. **Config changes** (except simulator settings) are refused during YELLOW/ALL_RED.
10. **Audit "immutable"** = database triggers reject UPDATE/DELETE; no purge feature.

## Questions I would ask the product owner
* Is a pedestrian/turn phase required? (Model has two conflicting groups only.)
* Should an emergency vehicle ever wait for `min_green`? (Chosen: no.) Maximum emergency hold time?
* What is the physical meaning of "actual state" - polled PLC read-back or ACK-only?
* Required retention for telemetry/audit?
* Should an unresponsive controller fall back to flashing red instead of ALL_RED hold?

## Requirement observations
* "Never block HTTP handlers with sleep()" and "YELLOW >= 5 s" together imply deadline-driven workers; implemented via worker ticks, so stage changes happen with up to ~200 ms latency after a deadline (never earlier).
* With controller confirmation, a lost ACK stalls a transition until timeout -> DEGRADED (deliberate, safe).

## Known limitations
Blocking lock wait: with the synchronous `node:sqlite` driver, a request that must wait for a write lock held by *another process* blocks the event loop for up to `busy_timeout` (8 s) - not a `sleep()` call, but a blocking wait; absent in the default single-process mode.
Single-node SQLite (DB-wide write lock, no HA); in-memory rate limiter; no TLS; no user-management API; no pagination cursors (offset only); SSE polls the DB every 500 ms per connection;
hand-written OpenAPI; `node:sqlite` is experimental in Node 22; browser support tested in Chromium only; clock jumps are not handled; large queues are not paginated in the queue view (SVG shows 5 per approach).
