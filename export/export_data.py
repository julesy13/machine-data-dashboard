"""
Export the reporting views to docs/data.js for the static dashboard.

The dashboard is a static page (no server), so the data ships as a small
JavaScript file that sets one global object. A .js file also works when
you open docs/index.html straight from disk, where fetch() of a .json
file is blocked by the browser.

Usage:
    python export/export_data.py
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = ROOT / "data" / "factory.db"
DEFAULT_OUT = ROOT / "docs" / "data.js"


def rows(con: sqlite3.Connection, sql: str) -> list[list]:
    return [list(r) for r in con.execute(sql)]


def main() -> None:
    ap = argparse.ArgumentParser(description="Export dashboard data.")
    ap.add_argument("--db", type=Path, default=DEFAULT_DB)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = ap.parse_args()

    if not args.db.exists():
        raise SystemExit(f"{args.db} not found. Run: python simulator/simulate.py")
    con = sqlite3.connect(args.db)

    # End of the last shift in the data, not the wall clock, so the same
    # database always exports to the same file (no diff on a rebuild).
    (data_through,) = con.execute("SELECT substr(MAX(end_ts), 1, 16) FROM shift").fetchone()

    data = {
        "generated": data_through,
        "plant": "Demo plant (simulated data)",
        "machines": [
            {"id": r[0], "name": r[1], "type": r[2], "idealCycleS": r[3]}
            for r in con.execute(
                "SELECT machine_id, machine_name, machine_type, ideal_cycle_s FROM machine ORDER BY machine_id"
            )
        ],
        "reasons": {
            r[0]: {"text": r[1], "category": r[2]}
            for r in con.execute("SELECT reason_code, reason_text, category FROM reason")
        },
        "shifts": [
            {"id": r[0], "date": r[1], "name": r[2], "start": r[3], "end": r[4]}
            for r in con.execute(
                "SELECT shift_id, shift_date, shift_name, start_ts, end_ts FROM shift ORDER BY shift_id"
            )
        ],
        # Column-oriented rows keep the file small; the column list says the order.
        "oeeColumns": ["shiftId", "machineId", "plannedS", "runS", "setupS", "idleS",
                       "faultS", "totalCount", "goodCount", "idealRunS"],
        "oee": rows(con, """
            SELECT shift_id, machine_id, planned_s, run_s, setup_s, idle_s,
                   fault_s, total_count, good_count, ideal_run_s
            FROM v_oee_shift
            ORDER BY shift_id, machine_id
        """),
        "downtimeColumns": ["shiftId", "machineId", "reasonCode", "stops", "downS"],
        "downtime": rows(con, """
            SELECT shift_id, machine_id, reason_code, stop_count, down_s
            FROM v_downtime_shift
            ORDER BY shift_id, machine_id, reason_code
        """),
        "lossColumns": ["shiftId", "machineId", "breakdownS", "breakdowns", "waitingS",
                        "shortStopS", "shortStops", "startupRejects", "productionRejects"],
        "loss": rows(con, """
            SELECT shift_id, machine_id, breakdown_s, breakdown_count, waiting_s,
                   short_stop_s, short_stop_count, startup_rejects, production_rejects
            FROM v_loss_shift
            ORDER BY shift_id, machine_id
        """),
        "hourColumns": ["shiftId", "machineId", "hour", "totalCount", "goodCount"],
        "hours": rows(con, """
            SELECT shift_id, machine_id, hour_index, total_count, good_count
            FROM v_count_hour
            ORDER BY shift_id, machine_id, hour_index
        """),
        # State timeline: times as seconds after shift start, to keep it compact.
        "eventColumns": ["shiftId", "machineId", "state", "reasonCode", "startS", "endS"],
        "events": rows(con, """
            SELECT se.shift_id, se.machine_id, se.state, se.reason_code,
                   CAST(ROUND((julianday(se.start_ts) - julianday(s.start_ts)) * 86400.0) AS INTEGER),
                   CAST(ROUND((julianday(se.end_ts)   - julianday(s.start_ts)) * 86400.0) AS INTEGER)
            FROM state_event AS se
            JOIN shift AS s ON s.shift_id = se.shift_id
            ORDER BY se.shift_id, se.machine_id, se.start_ts
        """),
    }
    con.close()

    args.out.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, separators=(",", ":"))
    args.out.write_text(f"window.PLANT_DATA = {payload};\n", encoding="utf-8")
    print(f"Wrote {args.out} ({len(payload) / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
