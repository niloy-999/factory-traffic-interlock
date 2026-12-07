# Crash recovery

## What is persisted (and therefore trusted after a crash)
Junction mode, stage, group/target and their entry times, manual intent + expiry, desired signals, queues, sequence watermarks, commands (with status), ACK log, audit, outbox. All of it is written in the same transaction as the decision that produced it.

## What is NOT trusted
The **actual** state of the controller and the outcome of any command that was `PENDING`/`SENT` at the time of the crash.

## Procedure (`App.recover()`, called by `src/main.ts` before listening)
```mermaid
flowchart TD
  A[process start] --> B[migrate]
  B --> C{for each junction, in a tx}
  C --> D[commands PENDING/SENT -> UNKNOWN]
  D --> E[actual_known := false]
  E --> F[audit RECOVERY_STARTED]
  F --> G[mode := DEGRADED RESTART_RECOVERY]
  G --> H[settle: GREEN->YELLOW, or YELLOW->ALL_RED when its 5 s elapsed from the persisted time]
  H --> I{controller ONLINE?}
  I -- yes --> J[issue RECONCILE for current desired state if no stage command was issued]
  I -- no --> K[stay DEGRADED; ONLINE event later issues RECONCILE]
  J --> L[ACK at confirmed ALL_RED] --> M[RECOVERED -> AUTOMATIC, scheduler resumes with persisted queues]
```
* No command is re-sent blindly: the outbox handler skips any command whose status is not `PENDING` (e.g. `SKIPPED_SENT`, `SKIPPED_UNKNOWN`). The simulator also de-duplicates by `command_id`.
* A command that was `PENDING` and never sent when the crash happened is marked UNKNOWN too (conservative); recovery issues a fresh reconcile instead.
* A worker that crashes after claiming an outbox row: its lease expires (30 s default) and another worker re-claims it once.
* A transaction interrupted by a crash is rolled back by SQLite (WAL); a database write failure rolls the whole operation back (tested).
* After a manual override was active before the crash, the manual intent is dropped when DEGRADED is entered (documented choice: do not resume an operator's intent without the operator).

## Tested scenarios
Crash while YELLOW with an unacknowledged command; controller OFFLINE across a restart; idle healthy restart (audit/queues survive); worker crash after claim; duplicate outbox delivery; database write outage (state, audit and telemetry unchanged, same event accepted afterwards).

## Not covered
Partial disk corruption, clock changes while down (deadlines are persisted wall-clock times), multi-node leader election, real PLC state interrogation (the simulator reports whatever ACK it is told to).
