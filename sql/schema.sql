-- =============================================================================
-- Machine data schema (SQLite)
-- One plant, several machines, two shifts per production day.
-- Timestamps are plant-local text: 'YYYY-MM-DD HH:MM:SS'.
-- =============================================================================

PRAGMA foreign_keys = ON;

DROP VIEW  IF EXISTS v_count_hour;
DROP VIEW  IF EXISTS v_loss_shift;
DROP VIEW  IF EXISTS v_downtime_shift;
DROP VIEW  IF EXISTS v_oee_shift;
DROP VIEW  IF EXISTS v_state_seconds_shift;
DROP TABLE IF EXISTS cycle;
DROP TABLE IF EXISTS state_event;
DROP TABLE IF EXISTS shift;
DROP TABLE IF EXISTS reason;
DROP TABLE IF EXISTS machine;

-- Machines and their ideal (nameplate) cycle time.
CREATE TABLE machine (
    machine_id      TEXT    PRIMARY KEY,          -- e.g. 'LTH-01'
    machine_name    TEXT    NOT NULL,
    machine_type    TEXT    NOT NULL,             -- LATHE | MILL | CARTONER
    ideal_cycle_s   REAL    NOT NULL CHECK (ideal_cycle_s > 0)
);

-- Reason codes for every non-running state.
-- category drives OEE math:
--   PLANNED  -> removed from planned production time (breaks)
--   SETUP    -> availability loss (changeovers)
--   IDLE     -> availability loss (starved, blocked, no operator)
--   FAULT    -> availability loss (machine faults)
CREATE TABLE reason (
    reason_code     TEXT    PRIMARY KEY,
    reason_text     TEXT    NOT NULL,
    category        TEXT    NOT NULL CHECK (category IN ('PLANNED','SETUP','IDLE','FAULT'))
);

-- Shift calendar. One row per shift per production day.
CREATE TABLE shift (
    shift_id        INTEGER PRIMARY KEY,
    shift_date      TEXT    NOT NULL,             -- production date 'YYYY-MM-DD'
    shift_name      TEXT    NOT NULL,             -- 'A' | 'B'
    start_ts        TEXT    NOT NULL,
    end_ts          TEXT    NOT NULL,
    UNIQUE (shift_date, shift_name)
);

-- Machine state history. Events of one machine do not overlap,
-- and they fully cover each shift (no gaps).
CREATE TABLE state_event (
    event_id        INTEGER PRIMARY KEY,
    machine_id      TEXT    NOT NULL REFERENCES machine(machine_id),
    shift_id        INTEGER NOT NULL REFERENCES shift(shift_id),
    state           TEXT    NOT NULL CHECK (state IN ('RUNNING','IDLE','SETUP','FAULT','PLANNED_DOWN')),
    reason_code     TEXT    REFERENCES reason(reason_code),   -- NULL only for RUNNING
    start_ts        TEXT    NOT NULL,
    end_ts          TEXT    NOT NULL,
    CHECK (end_ts > start_ts),
    CHECK ((state = 'RUNNING') = (reason_code IS NULL))
);

-- One row per completed part.
CREATE TABLE cycle (
    cycle_id        INTEGER PRIMARY KEY,
    machine_id      TEXT    NOT NULL REFERENCES machine(machine_id),
    shift_id        INTEGER NOT NULL REFERENCES shift(shift_id),
    end_ts          TEXT    NOT NULL,
    cycle_time_s    REAL    NOT NULL CHECK (cycle_time_s > 0),
    is_good         INTEGER NOT NULL CHECK (is_good IN (0,1))
);

CREATE INDEX ix_state_event_machine_shift ON state_event (machine_id, shift_id);
CREATE INDEX ix_cycle_machine_shift       ON cycle (machine_id, shift_id);
