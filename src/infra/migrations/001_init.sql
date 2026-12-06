-- Schema v1. SQLite dialect (node:sqlite). Timestamps are epoch milliseconds (INTEGER).
-- Concurrency boundary: every state-changing operation runs inside BEGIN IMMEDIATE (write lock) and bumps
-- junction_state.version, which is additionally enforced with an optimistic `WHERE version = ?` check.

CREATE TABLE junctions (
  id          TEXT PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 64),
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- One row per junction: mode, desired plan (phase/stage/deadlines), desired + actual signals, controller status.
CREATE TABLE junction_state (
  junction_id       TEXT PRIMARY KEY REFERENCES junctions(id),
  version           INTEGER NOT NULL CHECK (version >= 1),
  mode              TEXT NOT NULL CHECK (mode IN ('AUTOMATIC','MANUAL','EMERGENCY','DEGRADED')),
  stage             TEXT NOT NULL CHECK (stage IN ('GREEN','YELLOW','ALL_RED')),
  phase_group       TEXT CHECK (phase_group IN ('NORTH_SOUTH','EAST_WEST')),
  target_group      TEXT CHECK (target_group IN ('NORTH_SOUTH','EAST_WEST')),
  stage_entered_at  INTEGER NOT NULL,
  stage_confirmed_at INTEGER,
  manual_group      TEXT CHECK (manual_group IN ('NORTH_SOUTH','EAST_WEST')),
  manual_expires_at INTEGER,
  needs_reconcile   INTEGER NOT NULL DEFAULT 0 CHECK (needs_reconcile IN (0,1)),
  degraded_reason   TEXT,
  desired_json      TEXT NOT NULL CHECK (json_valid(desired_json)),
  actual_json       TEXT NOT NULL CHECK (json_valid(actual_json)),
  actual_known      INTEGER NOT NULL DEFAULT 0 CHECK (actual_known IN (0,1)),
  controller_status TEXT NOT NULL DEFAULT 'ONLINE' CHECK (controller_status IN ('ONLINE','OFFLINE')),
  last_cmd_seq      INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL,
  CHECK (stage <> 'GREEN'   OR (phase_group IS NOT NULL AND target_group IS NULL)),
  CHECK (stage <> 'YELLOW'  OR phase_group IS NOT NULL),
  CHECK (stage <> 'ALL_RED' OR phase_group IS NULL),
  -- Defense in depth ONLY (domain validation is authoritative): the persisted DESIRED signals may never have both axes non-RED.
  CHECK (NOT (
    (json_extract(desired_json,'$.NORTH') <> 'RED' OR json_extract(desired_json,'$.SOUTH') <> 'RED') AND
    (json_extract(desired_json,'$.EAST')  <> 'RED' OR json_extract(desired_json,'$.WEST')  <> 'RED')
  ))
);

-- Active queue membership. One active entry per vehicle per junction. Counts are always derived from these rows.
CREATE TABLE vehicle_queue (
  junction_id  TEXT NOT NULL REFERENCES junctions(id),
  vehicle_id   TEXT NOT NULL,
  vehicle_type TEXT NOT NULL CHECK (vehicle_type IN ('EMERGENCY','TRUCK','FORKLIFT','EMPLOYEE_VEHICLE')),
  direction    TEXT NOT NULL CHECK (direction IN ('NORTH','SOUTH','EAST','WEST')),
  arrived_at   INTEGER NOT NULL,
  sequence_no  INTEGER NOT NULL CHECK (sequence_no > 0),
  event_id     TEXT NOT NULL,
  PRIMARY KEY (junction_id, vehicle_id)
);
CREATE INDEX idx_queue_lookup ON vehicle_queue (junction_id, direction, arrived_at);

-- Highest accepted sequence per (junction, vehicle).
CREATE TABLE vehicle_sequences (
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  vehicle_id  TEXT NOT NULL,
  last_seq    INTEGER NOT NULL CHECK (last_seq > 0),
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (junction_id, vehicle_id)
);

-- event_id is globally unique: the database is the final idempotency guard.
CREATE TABLE telemetry_events (
  event_id         TEXT PRIMARY KEY,
  junction_id      TEXT NOT NULL REFERENCES junctions(id),
  vehicle_id       TEXT NOT NULL,
  vehicle_type     TEXT NOT NULL CHECK (vehicle_type IN ('EMERGENCY','TRUCK','FORKLIFT','EMPLOYEE_VEHICLE')),
  event_type       TEXT NOT NULL CHECK (event_type IN ('VEHICLE_ARRIVED','VEHICLE_CLEARED')),
  direction        TEXT NOT NULL CHECK (direction IN ('NORTH','SOUTH','EAST','WEST')),
  sequence_no      INTEGER NOT NULL CHECK (sequence_no > 0),
  client_timestamp TEXT NOT NULL,
  received_at      INTEGER NOT NULL,
  outcome          TEXT NOT NULL CHECK (outcome IN ('ACCEPTED','NO_OP','STALE','REJECTED')),
  reason           TEXT,
  gap_json         TEXT CHECK (gap_json IS NULL OR json_valid(gap_json))
);
CREATE INDEX idx_telemetry_junction ON telemetry_events (junction_id, received_at);

CREATE TABLE controller_commands (
  command_id     TEXT PRIMARY KEY,
  junction_id    TEXT NOT NULL REFERENCES junctions(id),
  cmd_seq        INTEGER NOT NULL CHECK (cmd_seq > 0),
  kind           TEXT NOT NULL CHECK (kind IN ('STAGE','RECONCILE')),
  stage          TEXT NOT NULL CHECK (stage IN ('GREEN','YELLOW','ALL_RED')),
  target_json    TEXT NOT NULL CHECK (json_valid(target_json)),
  status         TEXT NOT NULL CHECK (status IN ('PENDING','SENT','ACKNOWLEDGED','NACKED','TIMED_OUT','OFFLINE','UNKNOWN','SUPERSEDED')),
  issued_at      INTEGER NOT NULL,
  sent_at        INTEGER,
  deadline_at    INTEGER NOT NULL,
  resolved_at    INTEGER,
  correlation_id TEXT NOT NULL,
  detail         TEXT,
  UNIQUE (junction_id, cmd_seq)
);
CREATE INDEX idx_cmd_active ON controller_commands (status, deadline_at);

CREATE TABLE controller_acks (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  junction_id    TEXT NOT NULL REFERENCES junctions(id),
  command_id     TEXT,
  result         TEXT NOT NULL CHECK (result IN ('ACK','NACK','OFFLINE','ONLINE')),
  source         TEXT NOT NULL,
  received_at    INTEGER NOT NULL,
  accepted       INTEGER NOT NULL CHECK (accepted IN (0,1)),
  reason         TEXT,
  reported_json  TEXT CHECK (reported_json IS NULL OR json_valid(reported_json)),
  correlation_id TEXT NOT NULL
);
CREATE INDEX idx_acks_junction ON controller_acks (junction_id, id);

-- Every operator intent, accepted or rejected, with the reason. command_id (client-supplied, optional) is an idempotency key.
CREATE TABLE operator_commands (
  command_id     TEXT PRIMARY KEY,
  junction_id    TEXT NOT NULL REFERENCES junctions(id),
  type           TEXT NOT NULL CHECK (type IN ('MANUAL_GREEN_REQUEST','RETURN_TO_AUTOMATIC','RECONCILE_CONTROLLER')),
  params_json    TEXT NOT NULL CHECK (json_valid(params_json)),
  status         TEXT NOT NULL CHECK (status IN ('ACCEPTED','REJECTED')),
  code           TEXT NOT NULL,
  message        TEXT NOT NULL,
  actor          TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  correlation_id TEXT NOT NULL
);
CREATE INDEX idx_opcmd_junction ON operator_commands (junction_id, created_at);

-- Append-only audit trail (enforced by triggers below).
CREATE TABLE audit_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id       TEXT NOT NULL UNIQUE,
  junction_id    TEXT REFERENCES junctions(id),
  ts             INTEGER NOT NULL,
  type           TEXT NOT NULL,
  actor          TEXT NOT NULL,
  direction      TEXT,
  mode           TEXT,
  outcome        TEXT NOT NULL,
  correlation_id TEXT,
  command_id     TEXT,
  reason         TEXT,
  before_json    TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json     TEXT CHECK (after_json IS NULL OR json_valid(after_json))
);
CREATE INDEX idx_audit_filter ON audit_events (junction_id, ts);
CREATE INDEX idx_audit_type ON audit_events (junction_id, type, ts);
CREATE INDEX idx_audit_dir ON audit_events (junction_id, direction, ts);
CREATE INDEX idx_audit_mode ON audit_events (junction_id, mode, ts);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

-- Durable outbox: work that must happen AFTER commit (send a command to the controller, deliver a delayed simulated ACK).
-- Rows are claimed with a lease so that several workers can never process the same row concurrently.
CREATE TABLE outbox_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  junction_id  TEXT NOT NULL REFERENCES junctions(id),
  kind         TEXT NOT NULL CHECK (kind IN ('CONTROLLER_SEND','SIM_ACK')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at   INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  claimed_by   TEXT,
  lease_until  INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  processed_at INTEGER,
  outcome      TEXT
);
CREATE INDEX idx_outbox_due ON outbox_events (processed_at, available_at);

CREATE TABLE operators (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE CHECK (length(username) BETWEEN 1 AND 64),
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('ADMIN','SUPERVISOR','OPERATOR','VIEWER')),
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at    INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL REFERENCES operators(id),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  revoked     INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1))
);
