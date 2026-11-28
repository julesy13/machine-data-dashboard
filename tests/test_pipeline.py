"""
Checks for the data pipeline: simulator -> SQLite views -> docs/data.js.

Builds a fresh database in a temporary folder (the real data/ folder is not
touched), then checks the data rules the schema and dashboard rely on.

Usage:
    python -m unittest discover tests
"""

from __future__ import annotations

import sqlite3
import subprocess
import sys
import tempfile
import unittest
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMMITTED_DATA_JS = ROOT / "docs" / "data.js"


def run(script: str, *args: str) -> None:
    subprocess.run([sys.executable, str(ROOT / script), *args],
                   check=True, capture_output=True, text=True)


class PipelineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        tmp = Path(cls.tmp.name)
        cls.db = tmp / "factory.db"
        cls.data_js = tmp / "data.js"
        run("simulator/simulate.py", "--db", str(cls.db))
        run("export/export_data.py", "--db", str(cls.db), "--out", str(cls.data_js))
        cls.con = sqlite3.connect(cls.db)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.con.close()
        cls.tmp.cleanup()

    # -- Reproducibility ---------------------------------------------------

    def test_export_matches_committed_data_js(self) -> None:
        """A default build must give exactly the committed docs/data.js."""
        self.assertEqual(
            self.data_js.read_bytes(), COMMITTED_DATA_JS.read_bytes(),
            "docs/data.js is out of date or the build is not repeatable. "
            "Run: python build.py",
        )

    # -- State history -----------------------------------------------------

    def test_events_cover_each_shift_without_gaps_or_overlaps(self) -> None:
        shifts = {sid: (start, end) for sid, start, end in
                  self.con.execute("SELECT shift_id, start_ts, end_ts FROM shift")}
        events = defaultdict(list)
        for mid, sid, start, end in self.con.execute(
            "SELECT machine_id, shift_id, start_ts, end_ts FROM state_event "
            "ORDER BY machine_id, shift_id, start_ts"
        ):
            events[(mid, sid)].append((start, end))

        machines = [r[0] for r in self.con.execute("SELECT machine_id FROM machine")]
        self.assertEqual(len(events), len(machines) * len(shifts))
        for (mid, sid), evs in events.items():
            with self.subTest(machine=mid, shift=sid):
                shift_start, shift_end = shifts[sid]
                self.assertEqual(evs[0][0], shift_start, "gap at shift start")
                self.assertEqual(evs[-1][1], shift_end, "gap at shift end")
                for (_, prev_end), (next_start, _) in zip(evs, evs[1:]):
                    self.assertEqual(prev_end, next_start, "gap or overlap between events")

    def test_cycles_fall_inside_their_shift(self) -> None:
        (bad,) = self.con.execute("""
            SELECT COUNT(*) FROM cycle c JOIN shift s USING (shift_id)
            WHERE c.end_ts < s.start_ts OR c.end_ts > s.end_ts
        """).fetchone()
        self.assertEqual(bad, 0)

    # -- OEE math ----------------------------------------------------------

    def test_oee_view_is_consistent(self) -> None:
        rows = self.con.execute("""
            SELECT machine_id, shift_id, planned_s, run_s, setup_s, idle_s, fault_s,
                   total_count, good_count, availability, performance, quality, oee
            FROM v_oee_shift
        """).fetchall()
        self.assertTrue(rows)
        for (mid, sid, planned, run_s, setup, idle, fault,
             total, good, a, p, q, oee) in rows:
            with self.subTest(machine=mid, shift=sid):
                self.assertEqual(run_s + setup + idle + fault, planned,
                                 "state seconds must add up to planned time")
                self.assertLessEqual(good, total)
                for ratio in (a, p, q, oee):
                    self.assertGreaterEqual(ratio, 0.0)
                    self.assertLessEqual(ratio, 1.0)
                self.assertAlmostEqual(a * p * q, oee, places=9)

    # -- Six big losses and hourly counts ----------------------------------

    def test_loss_view_accounts_for_every_second_and_part(self) -> None:
        rows = self.con.execute("""
            SELECT o.machine_id, o.shift_id, o.planned_s - o.run_s, o.total_count - o.good_count,
                   l.setup_s, l.breakdown_s, l.waiting_s, l.short_stop_s,
                   l.startup_rejects, l.production_rejects
            FROM v_oee_shift AS o
            JOIN v_loss_shift AS l USING (shift_id, machine_id)
        """).fetchall()
        (n_oee,) = self.con.execute("SELECT COUNT(*) FROM v_oee_shift").fetchone()
        self.assertEqual(len(rows), n_oee, "one loss row per machine and shift")
        for (mid, sid, stop_s, rejects, setup, breakdown, waiting, short,
             startup, production) in rows:
            with self.subTest(machine=mid, shift=sid):
                self.assertEqual(setup + breakdown + waiting + short, stop_s)
                self.assertEqual(startup + production, rejects)
                for v in (setup, breakdown, waiting, short, startup, production):
                    self.assertGreaterEqual(v, 0)

    def test_short_stops_are_under_five_minutes(self) -> None:
        (bad,) = self.con.execute("""
            SELECT COUNT(*) FROM v_loss_shift
            WHERE short_stop_s >= 300 * short_stop_count AND short_stop_count > 0
               OR breakdown_s  <  300 * breakdown_count
        """).fetchone()
        self.assertEqual(bad, 0)

    def test_startup_rejects_need_a_changeover(self) -> None:
        (bad,) = self.con.execute("""
            SELECT COUNT(*) FROM v_loss_shift AS l
            WHERE l.startup_rejects > 0
              AND NOT EXISTS (SELECT 1 FROM state_event AS se
                              WHERE se.machine_id = l.machine_id AND se.shift_id = l.shift_id
                                AND se.reason_code = 'CHANGEOVER')
        """).fetchone()
        self.assertEqual(bad, 0)

    def test_startup_parts_reject_more_often(self) -> None:
        """Warm-up parts after a changeover are rejected far more often (simulated at 15%)."""
        (startup, production, parts) = self.con.execute("""
            SELECT SUM(startup_rejects), SUM(production_rejects), SUM(o.total_count)
            FROM v_loss_shift JOIN v_oee_shift AS o USING (shift_id, machine_id)
        """).fetchone()
        (changeovers,) = self.con.execute(
            "SELECT COUNT(*) FROM state_event WHERE reason_code = 'CHANGEOVER'").fetchone()
        startup_rate = startup / (changeovers * 15)
        production_rate = production / (parts - changeovers * 15)
        self.assertGreater(startup_rate, 3 * production_rate)

    def test_hourly_counts_add_up_to_shift_counts(self) -> None:
        rows = self.con.execute("""
            SELECT o.machine_id, o.shift_id, o.total_count, o.good_count,
                   COALESCE(SUM(h.total_count), 0), COALESCE(SUM(h.good_count), 0),
                   MIN(h.hour_index), MAX(h.hour_index)
            FROM v_oee_shift AS o
            LEFT JOIN v_count_hour AS h USING (shift_id, machine_id)
            GROUP BY o.machine_id, o.shift_id
        """).fetchall()
        for mid, sid, total, good, h_total, h_good, lo, hi in rows:
            with self.subTest(machine=mid, shift=sid):
                self.assertEqual((h_total, h_good), (total, good))
                self.assertGreaterEqual(lo, 0)
                self.assertLessEqual(hi, 7, "8-hour shifts have hours 0 to 7")

    # -- The story in the sample data --------------------------------------

    def test_mill_spindle_fault_gets_worse(self) -> None:
        minutes = [r[0] for r in self.con.execute("""
            SELECT SUM(down_s) / 60.0 FROM v_downtime_shift
            WHERE machine_id = 'MIL-02' AND reason_code = 'SPINDLE_TEMP'
            GROUP BY shift_date ORDER BY shift_date
        """)]
        first, last = sum(minutes[:3]) / 3, sum(minutes[-3:]) / 3
        self.assertLess(first, 60, "spindle fault should start small")
        self.assertGreater(last, 100, "spindle fault should grow large")

    def test_mill_spindle_fault_is_top_loss(self) -> None:
        (top,) = self.con.execute("""
            SELECT reason_code FROM v_downtime_shift WHERE machine_id = 'MIL-02'
            GROUP BY reason_code ORDER BY SUM(down_s) DESC LIMIT 1
        """).fetchone()
        self.assertEqual(top, "SPINDLE_TEMP")

    def test_mill_oee_drops(self) -> None:
        oee = [r[0] for r in self.con.execute("""
            SELECT SUM(m.ideal_cycle_s * o.good_count) / SUM(o.planned_s)
            FROM v_oee_shift o JOIN machine m USING (machine_id)
            WHERE o.machine_id = 'MIL-02'
            GROUP BY o.shift_date ORDER BY o.shift_date
        """)]
        first, last = sum(oee[:3]) / 3, sum(oee[-3:]) / 3
        self.assertGreater(first - last, 0.05, "MIL-02 OEE should fall over the period")


if __name__ == "__main__":
    unittest.main()
