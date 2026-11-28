"""
Machine data simulator.

Generates realistic state history and part counts for three fictional
machines over a number of production days, and writes them to a SQLite
database that uses sql/schema.sql and sql/views.sql.

All data is simulated. No real plant, company, or machine is represented.

Usage:
    python simulator/simulate.py
    python simulator/simulate.py --days 10 --end-date 2026-11-19 --seed 7
"""

from __future__ import annotations

import argparse
import datetime as dt
import math
import random
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SQL_DIR = ROOT / "sql"
DEFAULT_DB = ROOT / "data" / "factory.db"

# Fixed so that a rebuild always gives the same data as docs/data.js.
# Change it (or pass --end-date) to simulate a different period.
DEFAULT_END_DATE = dt.date(2026, 11, 19)

# ---------------------------------------------------------------------------
# Plant configuration
# ---------------------------------------------------------------------------

# Two 8-hour shifts per weekday. One 30-minute planned break in each shift.
SHIFTS = [
    # name, start hh:mm, end hh:mm, break start hh:mm, break minutes
    ("A", "06:00", "14:00", "10:00", 30),
    ("B", "14:00", "22:00", "18:00", 30),
]

# reason_code: (reason_text, category, median minutes, log-normal sigma)
REASONS: dict[str, tuple[str, str, float, float]] = {
    "BREAK":        ("Scheduled break",         "PLANNED", 30.0, 0.0),
    "CHANGEOVER":   ("Changeover",              "SETUP",   30.0, 0.25),
    "STARVED":      ("Material starved",        "IDLE",     6.0, 0.6),
    "BLOCKED":      ("Downstream blocked",      "IDLE",     3.0, 0.6),
    "NO_OPERATOR":  ("Operator unavailable",    "IDLE",     9.0, 0.5),
    "AIR_LOW":      ("Low air pressure",        "FAULT",    9.0, 0.4),
    "TOOL_WEAR":    ("Tool wear, insert change","FAULT",    7.0, 0.3),
    "CHIP_JAM":     ("Chip conveyor jam",       "FAULT",   12.0, 0.5),
    "DOOR_OPEN":    ("Guard door opened",       "FAULT",    2.0, 0.5),
    "SPINDLE_TEMP": ("Spindle overtemperature", "FAULT",   24.0, 0.35),
    "PROBE_FAIL":   ("Probe measurement fail",  "FAULT",    6.0, 0.4),
    "TOOL_BREAK":   ("Tool breakage",           "FAULT",   18.0, 0.4),
    "CARTON_JAM":   ("Carton jam",              "FAULT",    2.5, 0.5),
    "GLUE_LOW":     ("Glue level low",          "FAULT",    5.0, 0.3),
    "VISION_FAULT": ("Vision system fault",     "FAULT",    4.0, 0.5),
}

STATE_FOR_CATEGORY = {
    "PLANNED": "PLANNED_DOWN",
    "SETUP": "SETUP",
    "IDLE": "IDLE",
    "FAULT": "FAULT",
}


@dataclass
class MachineProfile:
    machine_id: str
    machine_name: str
    machine_type: str
    ideal_cycle_s: float
    speed_factor: float          # actual / ideal cycle time (performance loss)
    mean_run_min: float          # mean run time between stops
    reject_rate: float           # base reject probability per part
    changeover_prob: float       # probability of one changeover per shift
    stop_weights: dict[str, float] = field(default_factory=dict)
    # Optional developing fault: an extra stop reason whose rate (stops per
    # hour of run time) rises in a straight line from the first to the last day.
    trend_reason: str | None = None
    trend_rate_start: float = 0.0
    trend_rate_end: float = 0.0


MACHINES = [
    MachineProfile(
        machine_id="LTH-01", machine_name="CNC lathe", machine_type="LATHE",
        ideal_cycle_s=42.0, speed_factor=1.07, mean_run_min=55.0,
        reject_rate=0.010, changeover_prob=0.45,
        stop_weights={"TOOL_WEAR": 4, "CHIP_JAM": 2, "DOOR_OPEN": 3,
                      "STARVED": 2, "NO_OPERATOR": 1.5, "AIR_LOW": 0.5},
    ),
    MachineProfile(
        machine_id="MIL-02", machine_name="5-axis mill", machine_type="MILL",
        ideal_cycle_s=95.0, speed_factor=1.10, mean_run_min=50.0,
        reject_rate=0.018, changeover_prob=0.50,
        stop_weights={"PROBE_FAIL": 3, "TOOL_BREAK": 1,
                      "STARVED": 1.5, "NO_OPERATOR": 1.5, "AIR_LOW": 0.5},
        # Story in the data: spindle overtemperature gets more frequent
        # over the period (a failing spindle chiller, for example).
        trend_reason="SPINDLE_TEMP", trend_rate_start=0.08, trend_rate_end=0.75,
    ),
    MachineProfile(
        machine_id="PKG-03", machine_name="Cartoner", machine_type="CARTONER",
        ideal_cycle_s=6.0, speed_factor=1.15, mean_run_min=20.0,
        reject_rate=0.022, changeover_prob=0.30,
        stop_weights={"CARTON_JAM": 7, "GLUE_LOW": 1.5, "VISION_FAULT": 2,
                      "STARVED": 3, "BLOCKED": 2, "AIR_LOW": 0.5},
    ),
]

# Rejects after a changeover are higher for the first parts.
POST_CHANGEOVER_PARTS = 15
POST_CHANGEOVER_REJECT_RATE = 0.15


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def parse_hm(day: dt.date, hm: str) -> dt.datetime:
    h, m = (int(x) for x in hm.split(":"))
    return dt.datetime.combine(day, dt.time(h, m))


def ts(t: dt.datetime) -> str:
    return t.strftime("%Y-%m-%d %H:%M:%S")


def production_days(end_date: dt.date, count: int) -> list[dt.date]:
    """Return the last `count` weekdays that are strictly before end_date."""
    days: list[dt.date] = []
    d = end_date - dt.timedelta(days=1)
    while len(days) < count:
        if d.weekday() < 5:
            days.append(d)
        d -= dt.timedelta(days=1)
    return sorted(days)


def lognormal_minutes(rng: random.Random, median: float, sigma: float) -> float:
    if sigma <= 0:
        return median
    return rng.lognormvariate(math.log(median), sigma)


# ---------------------------------------------------------------------------
# Simulation of one machine for one shift
# ---------------------------------------------------------------------------

def simulate_shift(
    rng: random.Random,
    m: MachineProfile,
    shift_start: dt.datetime,
    shift_end: dt.datetime,
    break_start: dt.datetime,
    break_end: dt.datetime,
    day_index: int,
    day_count: int,
):
    """Return (events, cycles) for one machine and one shift.

    events: list of (state, reason_code|None, start_dt, end_dt)
    cycles: list of (end_dt, cycle_time_s, is_good)
    """
    events: list[tuple[str, str | None, dt.datetime, dt.datetime]] = []
    cycles: list[tuple[dt.datetime, float, int]] = []

    reason_codes = list(m.stop_weights)
    reason_wts = [m.stop_weights[c] for c in reason_codes]

    # Rate of the developing fault for this day (stops per run hour).
    trend_rate = 0.0
    if m.trend_reason:
        frac = day_index / (day_count - 1) if day_count > 1 else 1.0
        trend_rate = m.trend_rate_start + (m.trend_rate_end - m.trend_rate_start) * frac

    # A possible changeover, placed somewhere in the shift.
    changeover_at: dt.datetime | None = None
    if rng.random() < m.changeover_prob:
        offset_min = rng.uniform(45, 420)
        changeover_at = shift_start + dt.timedelta(minutes=offset_min)

    t = shift_start
    parts_since_changeover = POST_CHANGEOVER_PARTS  # no penalty at shift start

    def next_boundary(after: dt.datetime) -> dt.datetime:
        """Next fixed boundary: break start, or shift end."""
        if after < break_start:
            return break_start
        return shift_end

    while t < shift_end:
        # Planned break.
        if break_start <= t < break_end:
            events.append(("PLANNED_DOWN", "BREAK", t, break_end))
            t = break_end
            continue

        boundary = next_boundary(t)

        # Running segment. Normal stops and the developing fault are two
        # competing random processes; the first one to occur ends the run.
        run_min = rng.expovariate(1.0 / m.mean_run_min)
        trend_hit = False
        if trend_rate > 0:
            trend_min = rng.expovariate(trend_rate / 60.0)
            if trend_min < run_min:
                run_min, trend_hit = trend_min, True
        run_end = min(t + dt.timedelta(minutes=max(run_min, 0.5)), boundary)
        run_end = run_end.replace(microsecond=0)
        if run_end <= t:
            run_end = min(t + dt.timedelta(seconds=1), boundary)

        # Parts made in the running segment.
        tt = 0.0
        seg_s = (run_end - t).total_seconds()
        while True:
            ct = m.ideal_cycle_s * m.speed_factor * rng.lognormvariate(0.0, 0.05)
            ct = max(ct, m.ideal_cycle_s * 0.99)  # never faster than nameplate
            if tt + ct > seg_s:
                break
            tt += ct
            if parts_since_changeover < POST_CHANGEOVER_PARTS:
                p_reject = POST_CHANGEOVER_REJECT_RATE
            else:
                p_reject = m.reject_rate
            parts_since_changeover += 1
            is_good = 0 if rng.random() < p_reject else 1
            cycles.append((t + dt.timedelta(seconds=tt), round(ct, 2), is_good))

        events.append(("RUNNING", None, t, run_end))
        t = run_end
        if t >= boundary:
            continue

        # A stop: changeover if one is due, else a weighted random reason.
        if changeover_at is not None and t >= changeover_at:
            code = "CHANGEOVER"
            changeover_at = None
            parts_since_changeover = 0
        elif trend_hit:
            code = m.trend_reason
        else:
            code = rng.choices(reason_codes, weights=reason_wts, k=1)[0]

        text, category, median, sigma = REASONS[code]
        stop_min = max(lognormal_minutes(rng, median, sigma), 0.5)
        stop_end = min(t + dt.timedelta(minutes=stop_min), boundary)
        stop_end = stop_end.replace(microsecond=0)
        if stop_end <= t:
            stop_end = min(t + dt.timedelta(seconds=1), boundary)
        events.append((STATE_FOR_CATEGORY[category], code, t, stop_end))
        t = stop_end

    return events, cycles


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------

def build_database(db_path: Path, days: list[dt.date], seed: int) -> dict[str, int]:
    rng = random.Random(seed)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    if db_path.exists():
        db_path.unlink()

    con = sqlite3.connect(db_path)
    con.executescript((SQL_DIR / "schema.sql").read_text())
    con.executescript((SQL_DIR / "views.sql").read_text())

    con.executemany(
        "INSERT INTO machine (machine_id, machine_name, machine_type, ideal_cycle_s) VALUES (?,?,?,?)",
        [(m.machine_id, m.machine_name, m.machine_type, m.ideal_cycle_s) for m in MACHINES],
    )
    con.executemany(
        "INSERT INTO reason (reason_code, reason_text, category) VALUES (?,?,?)",
        [(code, v[0], v[1]) for code, v in REASONS.items()],
    )

    n_events = 0
    n_cycles = 0
    shift_id = 0
    for day_index, day in enumerate(days):
        for name, start_hm, end_hm, break_hm, break_min in SHIFTS:
            shift_id += 1
            s_start = parse_hm(day, start_hm)
            s_end = parse_hm(day, end_hm)
            b_start = parse_hm(day, break_hm)
            b_end = b_start + dt.timedelta(minutes=break_min)
            con.execute(
                "INSERT INTO shift (shift_id, shift_date, shift_name, start_ts, end_ts) VALUES (?,?,?,?,?)",
                (shift_id, day.isoformat(), name, ts(s_start), ts(s_end)),
            )
            for m in MACHINES:
                events, cycles = simulate_shift(
                    rng, m, s_start, s_end, b_start, b_end, day_index, len(days)
                )
                con.executemany(
                    "INSERT INTO state_event (machine_id, shift_id, state, reason_code, start_ts, end_ts) "
                    "VALUES (?,?,?,?,?,?)",
                    [(m.machine_id, shift_id, st, rc, ts(a), ts(b)) for st, rc, a, b in events],
                )
                con.executemany(
                    "INSERT INTO cycle (machine_id, shift_id, end_ts, cycle_time_s, is_good) VALUES (?,?,?,?,?)",
                    [(m.machine_id, shift_id, ts(e), ct, g) for e, ct, g in cycles],
                )
                n_events += len(events)
                n_cycles += len(cycles)

    con.commit()
    con.close()
    return {"shifts": shift_id, "events": n_events, "cycles": n_cycles}


def main() -> None:
    ap = argparse.ArgumentParser(description="Simulate machine data into SQLite.")
    ap.add_argument("--days", type=int, default=10, help="number of production days (weekdays)")
    ap.add_argument("--end-date", type=dt.date.fromisoformat, default=DEFAULT_END_DATE,
                    help=f"simulate the weekdays before this date, YYYY-MM-DD (default {DEFAULT_END_DATE})")
    ap.add_argument("--seed", type=int, default=7, help="random seed (same seed = same data)")
    ap.add_argument("--db", type=Path, default=DEFAULT_DB, help="output SQLite file")
    args = ap.parse_args()

    days = production_days(args.end_date, args.days)
    stats = build_database(args.db, days, args.seed)
    print(f"Wrote {args.db}")
    print(f"  days   : {days[0]} to {days[-1]} ({len(days)} production days)")
    print(f"  shifts : {stats['shifts']}")
    print(f"  events : {stats['events']}")
    print(f"  cycles : {stats['cycles']}")


if __name__ == "__main__":
    main()
