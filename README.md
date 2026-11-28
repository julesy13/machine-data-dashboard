# Machine Performance Dashboard

A small, complete machine-data pipeline: simulated machines write state and part data to a SQL database, SQL views calculate OEE, and a static web dashboard shows where production time goes.

**All data is simulated.** No real plant, company, or machine is shown.

![Dashboard screenshot](docs/img/dashboard.png)

**Live demo:** `https://<your-github-user>.github.io/machine-data-dashboard/`

## The problem

Many small plants do not know their real OEE. Operators write downtime on paper, and a supervisor types it into a spreadsheet at the end of the week. The numbers arrive late, and the largest loss is often a guess.

This project shows the alternative: the machines report their own states and part counts, and the report is always current.

## What the dashboard shows

| Section | Question it answers |
|---|---|
| OEE equation | How good was the period, and which factor (availability, performance, quality) pulled it down? |
| Largest-loss sentence | What is the biggest problem, and is it getting better or worse? |
| Early warnings | Which loss is getting worse faster than chance explains, what has it cost so far, and where is it heading? |
| Where OEE was lost | How do the six big losses take planned time down to fully productive time (waterfall)? |
| Machine states by hour | What did each machine do, minute by minute, on one day? |
| Hour by hour | Did each hour make its target, and what was the main loss in the hours that missed? |
| OEE by day | Which machine is trending down? |
| Where the time went | Which stop reasons cost the most hours (Pareto)? |
| Reliability | How often does each fault happen (MTBF), and how long does it take to clear (MTTR)? |
| Shift results | The same numbers as a table, one row per machine and shift. Download it as CSV. |

Filters: period (last day, last 5 days, all days) and machine. The view is kept in the URL, so a link opens the same view. Printing the page gives a paper report without buttons.

### The story in the sample data

The 5-axis mill (MIL-02) has a developing spindle overtemperature fault. Its downtime from this fault goes from about 27 minutes per day to about 133 minutes per day over two weeks, and the mill's daily OEE drops from the high 60s to about 55%. The dashboard finds this without manual analysis: the early warning flags it with a trend test (and no other loss), estimates the parts it has cost, and projects where it is heading; the insight line names it, the Pareto ranks it first, and the trend chart shows the drop.

## How it works

```
simulator/simulate.py      Python. Simulates 3 machines over 10 production days.
        |
        v
data/factory.db            SQLite. Tables: machine, reason, shift, state_event, cycle.
        |                  Views:  v_oee_shift, v_downtime_shift, v_state_seconds_shift,
        |                          v_loss_shift (six big losses), v_count_hour (parts per hour).
        v
export/export_data.py      Python. Reads the views, writes docs/data.js.
        |
        v
docs/index.html + app.js   Static dashboard. Plain SVG charts, no libraries, no server.
```

### Simulated machines

| Machine | Type | Ideal cycle | Typical losses |
|---|---|---|---|
| LTH-01 | CNC lathe | 42 s | Tool wear, chip conveyor jams, guard door opened |
| MIL-02 | 5-axis mill | 95 s | Spindle overtemperature (rising), probe fails, tool breakage |
| PKG-03 | Cartoner | 6 s | Frequent short carton jams, material starved |

Two 8-hour shifts per weekday (06:00 to 14:00, 14:00 to 22:00), each with one 30-minute planned break. Machines also have changeovers, idle time, slow cycles, and higher scrap for the first parts after a changeover.

### OEE definitions

| Term | Formula |
|---|---|
| Planned production time | Shift time − planned breaks |
| Availability | Run time ÷ planned production time |
| Performance | (Ideal cycle time × total parts) ÷ run time |
| Quality | Good parts ÷ total parts |
| OEE | Availability × Performance × Quality = (ideal cycle time × good parts) ÷ planned production time |

Rules the dashboard follows:

- It sums seconds and part counts over the selection first, then calculates ratios. It never averages percentages.
- Changeovers count as an availability loss. Only breaks are planned downtime.
- When several machines are selected, quality is weighted by ideal cycle time. For one machine this is equal to good ÷ total. Across machines it keeps A × P × Q exactly equal to OEE, so a 6-second carton does not count the same as a 95-second milled part.

## Run it

Requires Python 3.10 or newer. No packages to install (standard library only).

Build everything with one command:

```
python build.py
```

This runs three steps, and stops at the first one that fails:

1. `simulator/simulate.py` makes `data/factory.db`. Options: `--days 10`, `--end-date 2026-11-19`, `--seed 7`. These are the defaults; `build.py` passes them on.
2. `export/export_data.py` reads the views and writes `docs/data.js`.
3. `tests/` checks the data: state events cover every shift with no gaps or overlaps, A × P × Q equals OEE, the MIL-02 spindle story is in the data, and the new `docs/data.js` is exactly the same as the committed file.

Then open `docs/index.html` in a browser.

The build is repeatable. The end date is fixed, and the data timestamp in `docs/data.js` is the end of the last shift, not the time of the build, so a rebuild with the default options gives no git diff. The checks always build with the default options. To publish a different period, change the defaults at the top of `simulator/simulate.py` (`DEFAULT_END_DATE`, for example), run `python build.py`, and commit the new `docs/data.js`. Options passed on the command line are for trying things out; the repeatability check fails for them. To run the checks alone, without touching `data/` or `docs/`, use `python build.py --check`.

To look at the data with SQL, open `data/factory.db` in any SQLite tool (for example, DB Browser for SQLite) and query the views:

```sql
SELECT machine_id,
       SUM(run_s) * 1.0 / SUM(planned_s)        AS availability,
       SUM(ideal_run_s) * 1.0 / SUM(run_s)      AS performance,
       SUM(good_count) * 1.0 / SUM(total_count) AS quality
FROM v_oee_shift
GROUP BY machine_id;
```

## Publish on GitHub Pages

1. Push this repository to GitHub.
2. In the repository, go to **Settings → Pages**.
3. Set **Source** to *Deploy from a branch*, branch `main`, folder `/docs`.
4. Wait about one minute. The dashboard is at `https://<your-github-user>.github.io/machine-data-dashboard/`.

`docs/data.js` is committed, so the live page works without running Python. `data/factory.db` is not committed; you can make it again at any time.

## Project structure

```
machine-data-dashboard/
├── build.py                  One-command build: simulate, export, check
├── simulator/simulate.py     Machine simulator
├── sql/schema.sql            Tables
├── sql/views.sql             OEE and downtime views
├── export/export_data.py     Views → docs/data.js
├── docs/index.html           Dashboard page and styles
├── docs/app.js               Dashboard logic and SVG charts
├── docs/data.js              Exported data (generated)
├── tests/test_pipeline.py    Data and repeatability checks
└── data/factory.db           SQLite database (generated, not committed)
```

### Loss and warning definitions

| Term | Definition |
|---|---|
| Short stop | A fault or idle stop shorter than 5 minutes, the common convention. Longer faults are breakdowns; longer idle is waiting. Short stops count in availability here; some plants count them in performance. |
| Startup reject | A reject among the first 15 parts after a changeover. Every other reject is a production reject. |
| Speed loss | Run time minus the ideal time of the parts made. |
| Hour-by-hour target | Planned minutes in the hour × target OEE ÷ ideal cycle time, in good parts. Breaks lower the target; stops do not. |
| MTBF / MTTR | Run time ÷ number of fault stops / average length of one fault stop. |
| Early warning | A straight-line trend through daily downtime minutes, for every machine and stop reason. Flagged when the rise is at least 15 min/day over the period and the one-sided p-value is below 0.05 ÷ the number of pairs tested (Bonferroni), so random noise across many pairs rarely raises a false alarm. Falling OEE is tested the same way, per machine. |

## Ideas taken from commercial OEE tools

Commercial machine-monitoring products were the benchmark for the second version of this dashboard. Their public product pages describe these features; this project copies the idea with simulated data, and in some places goes further.

| Feature here | Seen in | What this project adds |
|---|---|---|
| Six-big-loss waterfall | Loss analysis in [Evocon](https://evocon.com/the-six-big-losses-in-manufacturing/) and [Vorne](https://www.vorne.com/pdf/six-big-losses-executive-summary.pdf); definitions from [OEE.com](https://oee.com/oee-six-big-losses) | Every second and every rejected part lands in exactly one bucket, checked by tests. |
| Hour-by-hour board | [Evocon Shift View](https://evocon.com/feature/shift-view/) (hourly output vs target), [Vorne scoreboards](https://www.vorne.com/solutions/applications/scoreboards/) (target, actual, efficiency, downtime), lean hour-by-hour boards | Target follows breaks; each hour names its main loss. |
| Early warnings | Downtime alerts in [MachineMetrics](https://www.machinemetrics.com/production-monitoring), [FourJaw](https://fourjaw.com/features/operational-alerts) and [Guidewheel](https://www.guidewheel.com/lp/alerts) | A trend test with a false-alarm limit instead of a fixed threshold, the cost so far in good parts, and a projection. It runs on history, not live. |
| MTBF and MTTR | Maintenance views such as [MachineMetrics maintenance](https://machinemetrics.com/maintenance) | Per machine and per fault, with a daily sparkline. |
| CSV download and print | Scheduled reports in [MachineMetrics](https://www.machinemetrics.com/downtime-tracking-software) and [Evocon](https://evocon.com/feature/reports/) | Same numbers as the table, any filter. Not scheduled or emailed. |

What the commercial tools have that this project does not: live data from the machines, operator reason entry on a tablet, alerts sent to phones, and scheduled reports.

## Next steps for a real plant

- Replace the simulator with real machine data: PLC tags through OPC UA or MQTT into the same `state_event` and `cycle` tables.
- Move the database to SQL Server or PostgreSQL. The schema uses standard types; the date math in the views (`julianday`) changes to `DATEDIFF(second, ...)` in SQL Server.
- Refresh the dashboard on a schedule, or serve the data from a small API for live updates.
- Add operator reason entry for stops that the machine cannot classify by itself.

## Tools

Python (standard library), SQLite, HTML, CSS, and JavaScript. Charts are drawn as plain SVG, with no chart library.
