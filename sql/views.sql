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

-- Six-big-loss detail per machine and shift (for the loss waterfall).
-- Splits the stop time in v_oee_shift and the rejects into the classic
-- loss buckets. Every second and every part is in exactly one bucket:
--   setup_s + breakdown_s + waiting_s + short_stop_s = planned_s - run_s
--   startup_rejects + production_rejects            = total_count - good_count
--
-- Short stop: an IDLE or FAULT stop shorter than 5 minutes (300 s), the
--   common convention. Changeovers are never short stops.
-- Startup reject: a reject among the first 15 parts after a changeover
--   (warm-up parts). Every other reject is a production reject.
CREATE VIEW v_loss_shift AS
WITH stop AS (
    SELECT
        machine_id,
        shift_id,
        state,
        CAST(ROUND((julianday(end_ts) - julianday(start_ts)) * 86400.0) AS INTEGER) AS seconds
    FROM state_event
    WHERE state IN ('IDLE','FAULT')
),
stop_sum AS (
    SELECT
        machine_id,
        shift_id,
        SUM(CASE WHEN seconds <  300                    THEN seconds ELSE 0 END) AS short_stop_s,
        SUM(CASE WHEN seconds <  300                    THEN 1       ELSE 0 END) AS short_stop_count,
        SUM(CASE WHEN seconds >= 300 AND state = 'FAULT' THEN seconds ELSE 0 END) AS breakdown_s,
        SUM(CASE WHEN seconds >= 300 AND state = 'FAULT' THEN 1       ELSE 0 END) AS breakdown_count,
        SUM(CASE WHEN seconds >= 300 AND state = 'IDLE'  THEN seconds ELSE 0 END) AS waiting_s
    FROM stop
    GROUP BY machine_id, shift_id
),
part AS (
    -- Each part, with the end of the last changeover before it in the shift.
    SELECT
        c.cycle_id,
        c.machine_id,
        c.shift_id,
        c.end_ts,
        c.is_good,
        (SELECT MAX(se.end_ts)
           FROM state_event AS se
          WHERE se.machine_id  = c.machine_id
            AND se.shift_id    = c.shift_id
            AND se.reason_code = 'CHANGEOVER'
            AND se.end_ts      < c.end_ts) AS changeover_end_ts
    FROM cycle AS c
),
part_after AS (
    SELECT
        machine_id,
        shift_id,
        is_good,
        ROW_NUMBER() OVER (PARTITION BY machine_id, shift_id, changeover_end_ts
                           ORDER BY end_ts, cycle_id) AS n_after_changeover
    FROM part
    WHERE changeover_end_ts IS NOT NULL
),
startup AS (
    SELECT machine_id, shift_id, SUM(1 - is_good) AS startup_rejects
    FROM part_after
    WHERE n_after_changeover <= 15
    GROUP BY machine_id, shift_id
)
SELECT
    o.shift_id,
    o.machine_id,
    o.setup_s,
    COALESCE(ss.breakdown_s, 0)                                      AS breakdown_s,
    COALESCE(ss.breakdown_count, 0)                                  AS breakdown_count,
    COALESCE(ss.waiting_s, 0)                                        AS waiting_s,
    COALESCE(ss.short_stop_s, 0)                                     AS short_stop_s,
    COALESCE(ss.short_stop_count, 0)                                 AS short_stop_count,
    COALESCE(st.startup_rejects, 0)                                  AS startup_rejects,
    o.total_count - o.good_count - COALESCE(st.startup_rejects, 0)  AS production_rejects
FROM v_oee_shift AS o
LEFT JOIN stop_sum AS ss ON ss.machine_id = o.machine_id AND ss.shift_id = o.shift_id
LEFT JOIN startup  AS st ON st.machine_id = o.machine_id AND st.shift_id = o.shift_id;

-- Parts per clock hour of the shift (for the hour-by-hour board).
-- hour_index 0 is the first hour of the shift. A part that ends exactly at
-- the end of the shift counts in the last hour.
CREATE VIEW v_count_hour AS
WITH p AS (
    SELECT
        c.machine_id,
        c.shift_id,
        c.is_good,
        CAST(strftime('%s', c.end_ts)  AS INTEGER) - CAST(strftime('%s', s.start_ts) AS INTEGER) AS offset_s,
        CAST(strftime('%s', s.end_ts)  AS INTEGER) - CAST(strftime('%s', s.start_ts) AS INTEGER) AS shift_len_s
    FROM cycle AS c
    JOIN shift AS s ON s.shift_id = c.shift_id
)
SELECT
    machine_id,
    shift_id,
    MIN(offset_s / 3600, (shift_len_s - 1) / 3600) AS hour_index,
    COUNT(*)                                      AS total_count,
    SUM(is_good)                                  AS good_count
FROM p
GROUP BY machine_id, shift_id, MIN(offset_s / 3600, (shift_len_s - 1) / 3600);
