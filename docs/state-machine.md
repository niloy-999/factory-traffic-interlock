# State machine, arbitration and scheduler

## Phase machine (desired plan)
```mermaid
stateDiagram-v2
  [*] --> ALL_RED : junction created (no target)
  ALL_RED --> GREEN : target set AND ALL_RED >= 2 s (from ACK)
  GREEN --> YELLOW : change requested (scheduler / manual / emergency / fail-safe)
  YELLOW --> ALL_RED : YELLOW >= 5 s (from ACK)
  note right of YELLOW : target may be (re)selected while in YELLOW or ALL_RED\n(never changes any signal)
```
Forbidden and rejected by `assertLegalTransition` (tested): GREEN->GREEN (same or other group), GREEN->ALL_RED, YELLOW->GREEN, ALL_RED->YELLOW, YELLOW/ALL_RED too early.
Signals per stage: GREEN(g): g green, other red. YELLOW(g): g yellow, other red. ALL_RED: all red. NORTH/SOUTH always equal; EAST/WEST always equal.
`signalViolations()` rejects any state where both axes are non-RED. It is checked before every persist, and a DB `CHECK` repeats the rule on `desired_json` as defence in depth.

**Dwell measurement.** `require_controller_confirmation=true` (default): the minimum runs from the controller's ACK of that stage, so the physical stage lasts >= 5 s / 2 s even if the controller is slow. An unconfirmed YELLOW/ALL_RED never advances (a missing ACK ends in timeout -> DEGRADED).
Fail-safe (DEGRADED) uses timer-only measurement from the persisted entry time because confirmation can no longer be expected.

## Modes and arbitration
| Mode | Entered when | Behaviour |
|---|---|---|
| AUTOMATIC | default; manual expired/returned; emergency cleared; recovered | scheduler decides |
| MANUAL | accepted `MANUAL_GREEN_REQUEST` | holds requested axis (after safe transition) until expiry (`manual_expiry_ms`, default 5 min) or `RETURN_TO_AUTOMATIC` |
| EMERGENCY | an `EMERGENCY` vehicle is queued | preempts toward the oldest emergency's axis (ties: vehicle id), ignoring min-green, **still** YELLOW->ALL_RED->GREEN; ends when no emergency vehicle is queued |
| DEGRADED | NACK, ACK timeout, controller OFFLINE, divergence, unsafe report, restart | scheduling/intents inhibited; clears legally to ALL_RED and holds; leaves only when reconciled |

Priority: DEGRADED > EMERGENCY > MANUAL > AUTOMATIC.

Documented policies (requirement 14):
* **Conflicting manual commands:** serialized by the write lock; the last accepted replaces the previous (`MANUAL_REPLACED`) and restarts the expiry. The transition still goes through clearance.
* **Emergency during MANUAL:** emergency preempts. The manual intent is kept and resumes after the emergency if not expired. New `MANUAL_GREEN_REQUEST` while an emergency is served -> rejected `EMERGENCY_ACTIVE` (409).
* **`RETURN_TO_AUTOMATIC` during emergency:** accepted (`EMERGENCY_CONTINUES`): clears the manual intent, emergency continues.
* **Manual expiry:** only requests AUTOMATIC; signals move through the normal scheduler path - never a direct rewrite.
* **Any intent in DEGRADED:** rejected `JUNCTION_DEGRADED`. **Emergency telemetry while DEGRADED** is queued but cannot bypass DEGRADED (tested).
* Intents are *accepted* (HTTP 202), not *executed*.

## Recovery from DEGRADED
`needs_reconcile` is cleared by an accepted ACK of the latest command. DEGRADED -> AUTOMATIC requires: `!needs_reconcile`, actual known, actual == desired, stage ALL_RED and confirmed by the controller.

## Scheduler
Per axis group (NORTH_SOUTH, EAST_WEST) from the active queue:

```
score = Wq * count + Wp * highest_priority + Wt * min(oldest_wait_s, max_wait_s) + Ws * min(oldest_wait_s / ref_s, cap)
defaults: Wq=10  Wp=1  Wt=0.5  max_wait_s=120  Ws=20  ref_s=60  cap=5
priority: EMERGENCY 1000, TRUCK 100, FORKLIFT 30, EMPLOYEE_VEHICLE 10
```
Computed in integer milli-points with floor division (deterministic). Only groups with waiting vehicles are eligible; tie-break: score, oldest wait, `phase_order`.
Starvation protection: the starvation term grows with wait (capped), and `max_green_ms` forces a change whenever the other axis has anyone waiting.
Switch rule while GREEN: other axis has traffic AND (`score(other) > score(current)` AND `min_green_ms` elapsed, OR `max_green_ms` reached). Idle junctions rest in GREEN.
The monitor screen and `GET /queues` expose the score breakdown.
