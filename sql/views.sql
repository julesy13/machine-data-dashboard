-- =============================================================================
-- Reporting views (SQLite)
-- Grain of every view: one machine, one shift.
-- The dashboard sums these rows over any date range, then computes ratios.
-- Never average OEE percentages; sum the seconds and counts first.
-- =============================================================================

-- Seconds spent in each state category, per machine and shift.
CREATE VIEW v_state_seconds_shift AS
WITH ev AS (
    SELECT
        machine_id,
        shift_id,
        state,
        CAST(ROUND((julianday(end_ts) - julianday(start_ts)) * 86400.0) AS INTEGER) AS seconds
    FROM state_event
)
SELECT
    machine_id,
    shift_id,
    SUM(CASE WHEN state = 'RUNNING'      THEN seconds ELSE 0 END) AS run_s,
    SUM(CASE WHEN state = 'PLANNED_DOWN' THEN seconds ELSE 0 END) AS planned_down_s,
    SUM(CASE WHEN state = 'SETUP'        THEN seconds ELSE 0 END) AS setup_s,
    SUM(CASE WHEN state = 'IDLE'         THEN seconds ELSE 0 END) AS idle_s,
    SUM(CASE WHEN state = 'FAULT'        THEN seconds ELSE 0 END) AS fault_s,
    SUM(seconds)                                                  AS shift_s
FROM ev
GROUP BY machine_id, shift_id;

-- OEE inputs and ratios per machine and shift.
--   Planned production time = shift time - planned downtime (breaks)
--   Availability = run time / planned production time
--   Performance  = (ideal cycle time x total count) / run time
--   Quality      = good count / total count
--   OEE          = Availability x Performance x Quality
CREATE VIEW v_oee_shift AS
WITH counts AS (
    SELECT
        machine_id,
        shift_id,
        COUNT(*)      AS total_count,
        SUM(is_good)  AS good_count
    FROM cycle
    GROUP BY machine_id, shift_id
)
SELECT
    s.shift_id,
    s.shift_date,
    s.shift_name,
    ss.machine_id,
    ss.shift_s,
    ss.shift_s - ss.planned_down_s                       AS planned_s,
    ss.run_s,
    ss.setup_s,
    ss.idle_s,
    ss.fault_s,
    COALESCE(c.total_count, 0)                           AS total_count,
    COALESCE(c.good_count, 0)                            AS good_count,
    m.ideal_cycle_s * COALESCE(c.total_count, 0)         AS ideal_run_s,
    -- Ratios (NULL when the denominator is zero)
    1.0 * ss.run_s / NULLIF(ss.shift_s - ss.planned_down_s, 0)                     AS availability,
    1.0 * m.ideal_cycle_s * COALESCE(c.total_count, 0) / NULLIF(ss.run_s, 0)       AS performance,
    1.0 * COALESCE(c.good_count, 0) / NULLIF(c.total_count, 0)                     AS quality,
    -- OEE simplifies to (ideal time of good parts) / planned production time
    1.0 * m.ideal_cycle_s * COALESCE(c.good_count, 0)
        / NULLIF(ss.shift_s - ss.planned_down_s, 0)                                AS oee
FROM v_state_seconds_shift AS ss
JOIN shift   AS s ON s.shift_id   = ss.shift_id
JOIN machine AS m ON m.machine_id = ss.machine_id
LEFT JOIN counts AS c
    ON  c.machine_id = ss.machine_id
    AND c.shift_id   = ss.shift_id;

-- Unplanned downtime by reason, per machine and shift (for the Pareto chart).
CREATE VIEW v_downtime_shift AS
SELECT
    s.shift_id,
    s.shift_date,
    s.shift_name,
    se.machine_id,
    se.reason_code,
    r.reason_text,
    r.category,
    COUNT(*)                                                                         AS stop_count,
    CAST(ROUND(SUM((julianday(se.end_ts) - julianday(se.start_ts)) * 86400.0)) AS INTEGER) AS down_s
FROM state_event AS se
JOIN shift  AS s ON s.shift_id     = se.shift_id
JOIN reason AS r ON r.reason_code  = se.reason_code
WHERE se.state IN ('SETUP','IDLE','FAULT')
GROUP BY s.shift_id, s.shift_date, s.shift_name, se.machine_id, se.reason_code, r.reason_text, r.category;
