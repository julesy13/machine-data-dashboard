"""
Build everything in one command: simulate -> export -> check.

Usage:
    python build.py              # rebuild data/factory.db and docs/data.js, then run the checks
    python build.py --no-check   # rebuild only
    python build.py --check      # run the checks only (does not touch data/ or docs/)

Extra options for the simulator (--days, --end-date, --seed) are passed on.
The checks compare against the committed docs/data.js, so they only pass for
the default simulator options.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def step(title: str, args: list[str]) -> None:
    print(f"\n== {title}", flush=True)
    result = subprocess.run([sys.executable, *args], cwd=ROOT)
    if result.returncode != 0:
        sys.exit(f"\nBuild failed at step: {title}")


def main() -> None:
    ap = argparse.ArgumentParser(description="Build the dashboard data and run the checks.")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="run the checks only")
    mode.add_argument("--no-check", action="store_true", help="skip the checks")
    args, sim_args = ap.parse_known_args()

    if not args.check:
        step("Simulate machine data", ["simulator/simulate.py", *sim_args])
        step("Export dashboard data", ["export/export_data.py"])
    if not args.no_check:
        step("Check data", ["-m", "unittest", "discover", "-s", "tests", "-v"])
    print("\nBuild OK. Open docs/index.html in a browser.")


if __name__ == "__main__":
    main()
