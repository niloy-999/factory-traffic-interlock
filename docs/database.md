# Database

SQLite (WAL, `busy_timeout`, `foreign_keys=ON`). Migrations: `src/infra/migrations/*.sql`, tracked in `schema_migrations`, applied by `npm run db:migrate` and at start-up.
Timestamps are epoch milliseconds. The state is *modelled*, not a table-per-noun: desired/actual signals are JSON columns of `junction_state` (one row, one version).

```mermaid
erDiagram
  junctions ||--|| junction_state : has
  junctions ||--o{ vehicle_queue : has
  junctions ||--o{ vehicle_sequences : tracks
  junctions ||--o{ telemetry_events : receives
  junctions ||--o{ controller_commands : issues
  junctions ||--o{ controller_acks : logs
  junctions ||--o{ operator_commands : records
  junctions ||--o{ audit_events : audits
  junctions ||--o{ outbox_events : queues
  operators ||--o{ sessions : owns
```

| Table | Purpose | Key constraints |
|---|---|---|
| `junctions` | identity + JSON config | `code` UNIQUE, `json_valid` |
| `junction_state` | mode, stage, group/target, deadlines, manual intent, desired/actual JSON, controller status, `last_cmd_seq`, `version` | stage/group CHECKs; **CHECK: desired signals never have both axes non-RED** |
| `vehicle_queue` | active queue membership | PK `(junction_id, vehicle_id)` - one active entry per vehicle; type/direction CHECKs |
| `vehicle_sequences` | highest accepted sequence per vehicle | `last_seq > 0` |
| `telemetry_events` | every processed event + outcome | **PK `event_id`** (idempotency), `sequence_no > 0` |
| `controller_commands` | desired-state commands: status `PENDING/SENT/ACKNOWLEDGED/NACKED/TIMED_OUT/OFFLINE/UNKNOWN/SUPERSEDED` | UNIQUE `(junction_id, cmd_seq)`, deadline index |
| `controller_acks` | every ACK/NACK/OFFLINE/ONLINE attempt, accepted or rejected with reason | - |
| `operator_commands` | every intent with status + reason code | PK `command_id` (client idempotency key) |
| `audit_events` | append-only trail | triggers abort `UPDATE`/`DELETE`; indexes on junction/ts/type/direction/mode |
| `outbox_events` | durable post-commit work (`CONTROLLER_SEND`, `SIM_ACK`) | lease columns, `available_at` for delayed delivery |
| `operators`, `sessions` | accounts (scrypt hash), session tokens stored as SHA-256 | role CHECK |

Indexes follow the access paths: queue by `(junction, direction, arrived_at)`, audit filters, outbox due scan `(processed_at, available_at)`, active command scan `(status, deadline_at)`.
Backups: copy with `sqlite3 traffic.db ".backup out.db"` while running (WAL).
Retention/archival of `audit_events`, `telemetry_events` is not implemented (see assumptions).
