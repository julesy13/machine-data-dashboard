/* Machine performance dashboard.
 * Reads window.PLANT_DATA (written by export/export_data.py) and draws
 * plain SVG charts. No libraries.
 *
 * OEE rule used everywhere: sum seconds and counts over the selection
 * first, then compute the ratios. Never average percentages.
 */
(function () {
  "use strict";

  const D = window.PLANT_DATA;
  if (!D) {
    document.getElementById("eq").textContent =
      "No data found. Run simulator/simulate.py and export/export_data.py first.";
    return;
  }

  // ---------------------------------------------------------------------
  // Data preparation
  // ---------------------------------------------------------------------
  const toObjects = (cols, rows) => rows.map(r => Object.fromEntries(cols.map((c, i) => [c, r[i]])));

  const shiftById = new Map(D.shifts.map(s => [s.id, s]));
  const dates = [...new Set(D.shifts.map(s => s.date))].sort();
  const machines = D.machines;
  const machineIndex = new Map(machines.map((m, i) => [m.id, i]));
  const SHIFT_LEN_S = 8 * 3600;
  const DAY_START_HOUR = 6;   // first shift starts 06:00
  const DAY_LEN_S = 16 * 3600; // two shifts

  const withShift = o => {
    const s = shiftById.get(o.shiftId);
    o.date = s.date;
    o.shift = s.name;
    return o;
  };
  const oeeRows = toObjects(D.oeeColumns, D.oee).map(withShift);
  const downRows = toObjects(D.downtimeColumns, D.downtime).map(withShift);
  const eventRows = toObjects(D.eventColumns, D.events).map(withShift);
  const lossRows = toObjects(D.lossColumns, D.loss).map(withShift);
  // Parts per clock hour of a shift: key "shiftId|machineId|hour".
  const hourCounts = new Map(toObjects(D.hourColumns, D.hours)
    .map(h => [`${h.shiftId}|${h.machineId}|${h.hour}`, h]));
  const idealCycle = id => machines[machineIndex.get(id)].idealCycleS;

  const STATES = {
    RUNNING:      { label: "Running",      color: "var(--run)" },
    IDLE:         { label: "Idle",         color: "var(--idle)" },
    FAULT:        { label: "Fault",        color: "var(--fault)" },
    SETUP:        { label: "Setup",        color: "var(--setup)" },
    PLANNED_DOWN: { label: "Planned break", color: "url(#hatch)" },
  };
  const CATEGORY_COLOR = { FAULT: "var(--fault)", IDLE: "var(--idle)", SETUP: "var(--setup)" };
  const CATEGORY_LABEL = { FAULT: "Fault", IDLE: "Idle", SETUP: "Setup" };
  const machineColor = id => `var(--m${machineIndex.get(id) + 1})`;

  // ---------------------------------------------------------------------
  // Formatting
  // ---------------------------------------------------------------------
  const pct = x => (x == null || !isFinite(x)) ? "–" : (x * 100).toFixed(1) + "%";
  const hrs = s => (s / 3600).toFixed(1) + " h";
  const mins = s => Math.round(s / 60) + " min";
  const fmtInt = n => n.toLocaleString("en-US");
  const dayName = iso => {
    const d = new Date(iso + "T12:00:00");
    return d.toLocaleDateString("en-US", { weekday: "short", day: "numeric", month: "short" });
  };
  const shortDay = iso => {
    const d = new Date(iso + "T12:00:00");
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  };
  const clock = s => {
    const t = Math.round(s / 60) + DAY_START_HOUR * 60;
    return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0");
  };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------
  const PERIODS = [
    { key: "1", label: "Last day", days: 1 },
    { key: "5", label: "Last 5 days", days: 5 },
    { key: "all", label: `All ${dates.length} days`, days: dates.length },
  ];
  // Browser storage is a convenience only: it can be missing or throw.
  const store = {
    get(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* ignore */ } },
  };
  const TARGETS = [0.60, 0.65, 0.70, 0.75, 0.80, 0.85];
  const savedTarget = Number(store.get("targetOee"));
  const state = {
    period: "all", machine: "ALL", day: dates[dates.length - 1],
    boardMachine: machines[0].id,
    target: TARGETS.includes(savedTarget) ? savedTarget : 0.70,
  };

  // The view lives in the URL hash, so a link opens the same view:
  // #period=5&machine=MIL-02&day=2026-11-18&board=LTH-01
  function readHash() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (PERIODS.some(p => p.key === h.get("period"))) state.period = h.get("period");
    const m = h.get("machine");
    if (m === "ALL" || machineIndex.has(m)) state.machine = m;
    if (dates.includes(h.get("day"))) state.day = h.get("day");
    if (machineIndex.has(h.get("board"))) state.boardMachine = h.get("board");
  }
  function writeHash() {
    const h = new URLSearchParams({ period: state.period, machine: state.machine, day: state.day, board: state.boardMachine });
    try { history.replaceState(null, "", "#" + h.toString()); } catch (e) { /* ignore (e.g. sandboxed) */ }
  }

  const periodDates = () => {
    const p = PERIODS.find(x => x.key === state.period);
    return dates.slice(-p.days);
  };
  const inScope = r => {
    const ds = periodDates();
    return ds.includes(r.date) && (state.machine === "ALL" || r.machineId === state.machine);
  };
  const scopeMachines = () => state.machine === "ALL" ? machines : machines.filter(m => m.id === state.machine);

  function sumOee(rows) {
    const t = { plannedS: 0, runS: 0, setupS: 0, idleS: 0, faultS: 0, totalCount: 0, goodCount: 0, idealRunS: 0, idealGoodS: 0 };
    for (const r of rows) {
      for (const k of ["plannedS", "runS", "setupS", "idleS", "faultS", "totalCount", "goodCount", "idealRunS"]) t[k] += r[k];
      t.idealGoodS += machines[machineIndex.get(r.machineId)].idealCycleS * r.goodCount;
    }
    t.availability = t.plannedS ? t.runS / t.plannedS : null;
    t.performance = t.runS ? t.idealRunS / t.runS : null;
    // Quality is weighted by ideal cycle time. For one machine this equals
    // good / total. Across machines with different cycle times it keeps
    // A x P x Q exactly equal to OEE (a 6 s carton does not count the same
    // as a 95 s milled part).
    t.quality = t.idealRunS ? t.idealGoodS / t.idealRunS : null;
    t.oee = t.plannedS ? t.idealGoodS / t.plannedS : null; // = A x P x Q
    return t;
  }

  // Six-big-loss detail. Rejects become time at ideal speed, so that every
  // loss is in seconds and the waterfall adds up to fully productive time.
  function sumLoss(rows) {
    const t = { breakdownS: 0, breakdowns: 0, waitingS: 0, shortStopS: 0, shortStops: 0,
      startupRejects: 0, productionRejects: 0, startupS: 0, productionS: 0 };
    for (const r of rows) {
      for (const k of ["breakdownS", "breakdowns", "waitingS", "shortStopS", "shortStops",
        "startupRejects", "productionRejects"]) t[k] += r[k];
      t.startupS += idealCycle(r.machineId) * r.startupRejects;
      t.productionS += idealCycle(r.machineId) * r.productionRejects;
    }
    return t;
  }

  // ---------------------------------------------------------------------
  // Tooltip
  // ---------------------------------------------------------------------
  const tip = document.getElementById("tip");
  function showTip(html, ev) {
    tip.innerHTML = html;
    tip.classList.add("on");
    moveTip(ev);
  }
  function moveTip(ev) {
    const pad = 14;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let x = ev.clientX + pad, y = ev.clientY + pad;
    if (x + w > window.innerWidth - 8) x = ev.clientX - w - pad;
    if (y + h > window.innerHeight - 8) y = ev.clientY - h - pad;
    tip.style.left = Math.max(8, x) + "px";
    tip.style.top = Math.max(8, y) + "px";
  }
  const hideTip = () => tip.classList.remove("on");

  // ---------------------------------------------------------------------
  // SVG helpers
  // ---------------------------------------------------------------------
  const NS = "http://www.w3.org/2000/svg";
  function el(name, attrs, parent) {
    const e = document.createElementNS(NS, name);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function text(parent, x, y, str, attrs) {
    const t = el("text", Object.assign({ x, y }, attrs || {}), parent);
    t.textContent = str;
    return t;
  }
  // Horizontal bar with 4px rounded right end, square left end on the baseline.
  function barPath(x, y, w, h) {
    const r = Math.min(4, w, h / 2);
    return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
  }

  // ---------------------------------------------------------------------
  // Filters
  // ---------------------------------------------------------------------
  function buildFilters() {
    const seg = document.getElementById("period");
    for (const p of PERIODS) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = p.label;
      b.dataset.key = p.key;
      b.addEventListener("click", () => { state.period = p.key; clampDay(); render(); });
      seg.appendChild(b);
    }
    const sel = document.getElementById("machine");
    sel.innerHTML = `<option value="ALL">All machines</option>` +
      machines.map(m => `<option value="${m.id}">${m.id} ${esc(m.name)}</option>`).join("");
    sel.addEventListener("change", () => { state.machine = sel.value; render(); });

    document.getElementById("prevDay").addEventListener("click", () => stepDay(-1));
    document.getElementById("nextDay").addEventListener("click", () => stepDay(1));

    const bm = document.getElementById("boardMachine");
    for (const m of machines) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = m.id;
      b.dataset.id = m.id;
      b.addEventListener("click", () => { state.boardMachine = m.id; renderBoard(); writeHash(); });
      bm.appendChild(b);
    }
    const tg = document.getElementById("targetOee");
    tg.innerHTML = TARGETS.map(v => `<option value="${v}">${Math.round(v * 100)}%</option>`).join("");
    tg.value = String(state.target);
    tg.addEventListener("change", () => {
      state.target = Number(tg.value);
      store.set("targetOee", tg.value);
      renderBoard();
    });
    document.getElementById("csvBtn").addEventListener("click", downloadCsv);
  }
  function clampDay() {
    const ds = periodDates();
    if (!ds.includes(state.day)) state.day = ds[ds.length - 1];
  }
  function stepDay(dir) {
    const ds = periodDates();
    const i = ds.indexOf(state.day) + dir;
    if (i >= 0 && i < ds.length) { state.day = ds[i]; renderTimeline(); renderBoard(); writeHash(); }
  }

  // ---------------------------------------------------------------------
  // OEE equation and insight
  // ---------------------------------------------------------------------
  function renderEquation() {
    const t = sumOee(oeeRows.filter(inScope));
    const stopS = t.setupS + t.idleS + t.faultS;
    const slowS = Math.max(0, t.runS - t.idealRunS);
    const scrap = t.totalCount - t.goodCount;
    document.getElementById("eq").innerHTML = `
      <div class="term oee"><div class="name">OEE</div><div class="val">${pct(t.oee)}</div>
        <div class="loss">${fmtInt(t.goodCount)} good parts</div></div>
      <div class="op" aria-hidden="true">=</div>
      <div class="term"><div class="name">Availability</div><div class="val">${pct(t.availability)}</div>
        <div class="loss">${hrs(stopS)} lost to stops</div></div>
      <div class="op" aria-hidden="true">&times;</div>
      <div class="term"><div class="name">Performance</div><div class="val">${pct(t.performance)}</div>
        <div class="loss">${hrs(slowS)} lost to slow cycles</div></div>
      <div class="op" aria-hidden="true">&times;</div>
      <div class="term"><div class="name">Quality</div><div class="val">${pct(t.quality)}</div>
        <div class="loss">${fmtInt(scrap)} rejected parts</div></div>`;
    renderInsight();
  }

  function renderInsight() {
    const ds = periodDates();
    const rows = downRows.filter(inScope);
    const box = document.getElementById("insight");
    if (!rows.length) { box.textContent = "No stops in this selection."; return; }

    // Largest single loss (machine + reason) in the selection.
    const byKey = new Map();
    for (const r of rows) {
      const k = r.machineId + "|" + r.reasonCode;
      const v = byKey.get(k) || { machineId: r.machineId, reasonCode: r.reasonCode, downS: 0, stops: 0, byDate: {} };
      v.downS += r.downS;
      v.stops += r.stops;
      v.byDate[r.date] = (v.byDate[r.date] || 0) + r.downS;
      byKey.set(k, v);
    }
    const top = [...byKey.values()].sort((a, b) => b.downS - a.downS)[0];
    const reason = D.reasons[top.reasonCode].text;
    let html = `Largest loss: <strong>${esc(reason)} on ${top.machineId}</strong>, ${hrs(top.downS)} over ${top.stops} stops.`;

    // Compare the first and second half of the period for that loss.
    if (ds.length >= 4) {
      const half = Math.floor(ds.length / 2);
      const avg = list => list.reduce((s, d) => s + (top.byDate[d] || 0), 0) / list.length;
      const a = avg(ds.slice(0, half)), b = avg(ds.slice(ds.length - half));
      if (a > 0 && b / a >= 1.5) {
        html += ` It is getting worse: ${mins(a)} per day in the first ${half} days, ${mins(b)} per day in the last ${half}.`;
      } else if (b > 0 && a / b >= 1.5) {
        html += ` It is getting better: ${mins(a)} per day in the first ${half} days, ${mins(b)} per day in the last ${half}.`;
      } else {
        html += ` It is steady at about ${mins((a + b) / 2)} per day.`;
      }
    }
    box.innerHTML = html;
  }

  // ---------------------------------------------------------------------
  // Machine state timeline (one day, both shifts)
  // ---------------------------------------------------------------------
  function renderTimeline() {
    const host = document.getElementById("timeline");
    host.innerHTML = "";
    document.getElementById("dayLabel").textContent = dayName(state.day);
    const ds = periodDates();
    document.getElementById("prevDay").disabled = ds.indexOf(state.day) <= 0;
    document.getElementById("nextDay").disabled = ds.indexOf(state.day) >= ds.length - 1;

    const ms = scopeMachines();
    const W = host.clientWidth || 800;
    const narrow = W < 560;
    const left = narrow ? 64 : 150, right = 8, top = 4;
    const rowH = 28, gap = 14, axisH = 26;
    const H = top + ms.length * (rowH + gap) - gap + axisH;
    const plotW = W - left - right;
    const x = s => left + (s / DAY_LEN_S) * plotW;

    const svg = el("svg", { width: W, height: H, role: "img",
      "aria-label": `Machine states on ${dayName(state.day)}` }, host);
    const defs = el("defs", {}, svg);
    const pat = el("pattern", { id: "hatch", width: 6, height: 6, patternUnits: "userSpaceOnUse",
      patternTransform: "rotate(45)" }, defs);
    el("rect", { width: 6, height: 6, fill: "var(--planned)" }, pat);
    el("line", { x1: 0, y1: 0, x2: 0, y2: 6, stroke: "var(--planned-ink)", "stroke-width": 2 }, pat);

    // Hour gridlines and labels.
    const yAxis = top + ms.length * (rowH + gap) - gap;
    for (let h = 0; h <= 16; h += 2) {
      const xx = x(h * 3600);
      el("line", { x1: xx, x2: xx, y1: top - 2, y2: yAxis, stroke: "var(--grid)", "stroke-width": 1 }, svg);
      if (!narrow || h % 4 === 0) {
        text(svg, xx, yAxis + 18, clock(h * 3600), { "text-anchor": h === 0 ? "start" : h === 16 ? "end" : "middle" });
      }
    }
    // Shift change marker.
    el("line", { x1: x(SHIFT_LEN_S), x2: x(SHIFT_LEN_S), y1: top - 2, y2: yAxis,
      stroke: "var(--axis)", "stroke-width": 1.5, "stroke-dasharray": "3 3" }, svg);

    ms.forEach((m, i) => {
      const y = top + i * (rowH + gap);
      text(svg, 0, y + rowH / 2 + 4, m.id, { class: "lab-ink", "font-weight": 600 });
      if (!narrow) text(svg, 58, y + rowH / 2 + 4, m.name, { class: "lab-2" });

      const evs = eventRows.filter(e => e.date === state.day && e.machineId === m.id);
      for (const e of evs) {
        const off = e.shift === "B" ? SHIFT_LEN_S : 0;
        const s0 = e.startS + off, s1 = e.endS + off;
        const x0 = x(s0), x1 = x(s1);
        const r = el("rect", {
          x: x0, y, width: Math.max(0.5, x1 - x0), height: rowH,
          fill: STATES[e.state].color, stroke: "var(--surface)", "stroke-width": 1,
        }, svg);
        const reason = e.reasonCode ? D.reasons[e.reasonCode].text : "Making parts";
        const html = `<div class="t">${STATES[e.state].label}</div>
          <div>${esc(reason)}</div>
          <div class="r"><span>${m.id}, shift ${e.shift}</span><span>${clock(s0)}–${clock(s1)}</span></div>
          <div class="r"><span>Duration</span><span>${mins(e.endS - e.startS)}</span></div>`;
        r.addEventListener("pointerenter", ev => { r.setAttribute("opacity", 0.8); showTip(html, ev); });
        r.addEventListener("pointermove", moveTip);
        r.addEventListener("pointerleave", () => { r.removeAttribute("opacity"); hideTip(); });
      }
    });
  }

  function renderStateLegend() {
    document.getElementById("stateLegend").innerHTML = Object.entries(STATES).map(([k, s]) => {
      const bg = k === "PLANNED_DOWN"
        ? "background: repeating-linear-gradient(45deg, var(--planned-ink) 0 2px, var(--planned) 2px 5px)"
        : `background:${s.color}`;
      return `<span><i class="sw" style="${bg}"></i>${s.label}</span>`;
    }).join("") + `<span style="color:var(--muted)">Dashed line: shift change at 14:00</span>`;
  }

  // ---------------------------------------------------------------------
  // Statistics for the early warnings
  // ---------------------------------------------------------------------
  // Log of the gamma function (Lanczos approximation, g = 7).
  function lnGamma(z) {
    const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
      -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
      1.5056327351493116e-7];
    if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
    z -= 1;
    let x = c[0];
    for (let i = 1; i < 9; i++) x += c[i] / (z + i);
    const t = z + 7.5;
    return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
  }
  // Continued fraction for the incomplete beta function (modified Lentz).
  function betacf(a, b, x) {
    const TINY = 1e-300;
    const qab = a + b, qap = a + 1, qam = a - 1;
    let c = 1, d = 1 - qab * x / qap;
    if (Math.abs(d) < TINY) d = TINY;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= 300; m++) {
      const m2 = 2 * m;
      let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
      c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
      d = 1 / d; h *= d * c;
      aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
      d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
      c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 3e-14) break;
    }
    return h;
  }
  // Regularized incomplete beta function I_x(a, b).
  function ibeta(x, a, b) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
    return x < (a + 1) / (a + b + 2) ? bt * betacf(a, b, x) / a : 1 - bt * betacf(b, a, 1 - x) / b;
  }
  // P(T >= t) for Student's t with df degrees of freedom (one-sided p-value).
  function tUpper(t, df) {
    if (t === Infinity) return 0;
    if (t === -Infinity) return 1;
    const tail = 0.5 * ibeta(df / (df + t * t), df / 2, 0.5);
    return t >= 0 ? tail : 1 - tail;
  }
  // Least-squares line through (0, y0), (1, y1), ...; t is slope / its standard error.
  function linFit(y) {
    const n = y.length, xb = (n - 1) / 2, yb = y.reduce((s, v) => s + v, 0) / n;
    let sxx = 0, sxy = 0;
    y.forEach((v, i) => { sxx += (i - xb) ** 2; sxy += (i - xb) * (v - yb); });
    const b = sxy / sxx, a = yb - b * xb;
    const sse = y.reduce((s, v, i) => s + (v - a - b * i) ** 2, 0);
    const se = Math.sqrt(sse / (n - 2) / sxx);
    const t = se > 0 ? b / se : (b === 0 ? 0 : Math.sign(b) * Infinity);
    return { a, b, t, df: n - 2, at: i => a + b * i };
  }
  // The date `k` weekdays after an ISO date (production days are weekdays).
  function addWeekdays(iso, k) {
    const d = new Date(iso + "T12:00:00");
    while (k > 0) { d.setDate(d.getDate() + 1); if (d.getDay() % 6 !== 0) k--; }
    return d.toISOString().slice(0, 10);
  }

  // ---------------------------------------------------------------------
  // Early warnings: losses that are getting worse, and falling OEE
  // ---------------------------------------------------------------------
  const ALPHA = 0.05, MIN_RISE_MIN = 15, PROJECT_DAYS = 5;

  function findWarnings() {
    const n = dates.length;
    const ms = scopeMachines();
    if (n < 6) return { n, tested: 0, rising: [], falling: [] };
    const dayIdx = new Map(dates.map((d, i) => [d, i]));

    // Daily downtime minutes for every machine and stop reason (all days).
    const series = new Map();
    for (const r of downRows) {
      if (!ms.some(m => m.id === r.machineId)) continue;
      const k = r.machineId + "|" + r.reasonCode;
      if (!series.has(k)) series.set(k, { machineId: r.machineId, reasonCode: r.reasonCode, y: new Array(n).fill(0) });
      series.get(k).y[dayIdx.get(r.date)] += r.downS / 60;
    }
    const tested = series.size;
    const rising = [];
    for (const s of series.values()) {
      const fit = linFit(s.y);
      const p = tUpper(fit.t, fit.df);
      // Bonferroni: the chance of any false alarm across all pairs stays under ALPHA.
      if (fit.b > 0 && p < ALPHA / tested && fit.b * (n - 1) >= MIN_RISE_MIN) {
        const all = sumOee(oeeRows.filter(r => r.machineId === s.machineId));
        const first = s.y.slice(0, 3).reduce((a, v) => a + v, 0) / 3;
        const last = s.y.slice(-3).reduce((a, v) => a + v, 0) / 3;
        const extraS = s.y.reduce((a, v) => a + Math.max(0, v - first), 0) * 60;
        rising.push(Object.assign(s, { fit, p, first, last, extraS,
          lostParts: all.runS ? extraS * all.goodCount / all.runS : 0,
          projMin: Math.max(0, fit.at(n - 1 + PROJECT_DAYS)),
          projDate: addWeekdays(dates[n - 1], PROJECT_DAYS) }));
      }
    }
    rising.sort((a, b) => b.fit.t - a.fit.t);

    const falling = [];
    for (const m of ms) {
      const y = dates.map(d => sumOee(oeeRows.filter(r => r.machineId === m.id && r.date === d)).oee);
      if (y.some(v => v == null)) continue;
      const fit = linFit(y);
      const p = tUpper(-fit.t, fit.df);
      if (fit.b < 0 && p < ALPHA / ms.length) {
        falling.push({ machineId: m.id, y, fit, p,
          first: (y[0] + y[1] + y[2]) / 3, last: (y[n - 3] + y[n - 2] + y[n - 1]) / 3 });
      }
    }
    return { n, tested, rising, falling };
  }

  // Small column chart of daily values with the fitted trend line.
  function sparkColumns(host, y, fit, color, fmt) {
    const W = 180, H = 44, n = y.length, gap = 2;
    const max = Math.max(...y, fit ? fit.at(n - 1) : 0) || 1;
    const bw = (W - gap * (n - 1)) / n;
    const svg = el("svg", { width: W, height: H, role: "img", "aria-label": "Daily values with trend line" }, host);
    y.forEach((v, i) => {
      const h = Math.max(1, v / max * (H - 2));
      const r = el("rect", { x: i * (bw + gap), y: H - h, width: bw, height: h, rx: 1.5, fill: color }, svg);
      const hit = el("rect", { x: i * (bw + gap), y: 0, width: bw + gap, height: H, fill: "transparent" }, svg);
      hit.addEventListener("pointerenter", ev => { r.setAttribute("opacity", 0.75);
        showTip(`<div class="t">${dayName(dates[i])}</div><div>${fmt(v)}</div>`, ev); });
      hit.addEventListener("pointermove", moveTip);
      hit.addEventListener("pointerleave", () => { r.removeAttribute("opacity"); hideTip(); });
    });
    if (fit) {
      const cx = i => i * (bw + gap) + bw / 2, cy = v => H - Math.max(0, v) / max * (H - 2);
      el("line", { x1: cx(0), y1: cy(fit.at(0)), x2: cx(n - 1), y2: cy(fit.at(n - 1)),
        stroke: "var(--ink)", "stroke-width": 1.5, "stroke-dasharray": "4 3", "pointer-events": "none" }, svg);
    }
  }

  // Small line chart for a ratio (OEE): the y-range fits the data, so a
  // 10-point drop is visible. Columns would need a zero baseline and hide it.
  function sparkLine(host, y, fit, color, fmt) {
    const W = 180, H = 44, n = y.length, pad = 4;
    const vals = y.concat([fit.at(0), fit.at(n - 1)]);
    const lo = Math.min(...vals), hi = Math.max(...vals);
    const span = hi - lo || 0.01;
    const cx = i => pad + i / (n - 1) * (W - 2 * pad);
    const cy = v => pad + (1 - (v - lo) / span) * (H - 2 * pad);
    const svg = el("svg", { width: W, height: H, role: "img", "aria-label": "Daily values with trend line" }, host);
    el("line", { x1: cx(0), y1: cy(fit.at(0)), x2: cx(n - 1), y2: cy(fit.at(n - 1)),
      stroke: "var(--ink)", "stroke-width": 1.5, "stroke-dasharray": "4 3" }, svg);
    el("polyline", { points: y.map((v, i) => `${cx(i)},${cy(v)}`).join(" "), fill: "none", stroke: color,
      "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }, svg);
    const dot = el("circle", { r: 4, fill: color, stroke: "var(--surface)", "stroke-width": 2, visibility: "hidden" }, svg);
    const hit = el("rect", { x: 0, y: 0, width: W, height: H, fill: "transparent" }, svg);
    hit.addEventListener("pointermove", ev => {
      const box = svg.getBoundingClientRect();
      const i = Math.max(0, Math.min(n - 1, Math.round((ev.clientX - box.left - pad) / (W - 2 * pad) * (n - 1))));
      dot.setAttribute("cx", cx(i)); dot.setAttribute("cy", cy(y[i])); dot.setAttribute("visibility", "visible");
      showTip(`<div class="t">${dayName(dates[i])}</div><div>${fmt(y[i])}</div>`, ev);
    });
    hit.addEventListener("pointerleave", () => { dot.setAttribute("visibility", "hidden"); hideTip(); });
  }

  function renderWarnings() {
    const host = document.getElementById("warnings");
    host.innerHTML = "";
    const w = findWarnings();
    const pTxt = p => p < 0.001 ? "p < 0.001" : "p = " + p.toFixed(3);
    document.getElementById("warnNote").textContent = w.tested
      ? `Checks all ${w.n} days, whatever the period filter. A loss is flagged when its daily downtime rises by ` +
        `${MIN_RISE_MIN} min/day or more and the rise is too steady to be chance: a straight-line trend, ` +
        `one-sided p below ${ALPHA} ÷ ${w.tested} (the machine–reason pairs tested).`
      : "Needs at least 6 days of data.";
    if (!w.rising.length && !w.falling.length) {
      host.innerHTML = `<p class="ok"><span aria-hidden="true">✓</span> No loss is rising faster than chance explains, and no machine's OEE is falling.</p>`;
      return;
    }
    for (const r of w.rising) {
      const m = machines[machineIndex.get(r.machineId)];
      const reason = D.reasons[r.reasonCode].text;
      const card = document.createElement("div");
      card.className = "warn";
      card.innerHTML = `
        <div class="warn-text">
          <div class="warn-title"><span class="badge"><span aria-hidden="true">▲</span> Rising</span>
            ${esc(reason)} on ${m.id} ${esc(m.name)}</div>
          <p>From <strong>${mins(r.first * 60)}/day</strong> in the first 3 days to <strong>${mins(r.last * 60)}/day</strong> in the last 3,
            about +${mins(r.fit.b * 60)} each production day.</p>
          <p>Cost so far: <strong>${hrs(r.extraS)}</strong> more downtime than at the start, about
            <strong>${fmtInt(Math.round(r.lostParts))} good parts</strong> at this machine's normal output rate.</p>
          <p>If the trend continues: about <strong>${hrs(r.projMin * 60)}/day by ${shortDay(r.projDate)}</strong> (straight-line projection).</p>
          <p class="stat">Trend test: t = ${r.fit.t.toFixed(1)}, ${pTxt(r.p)}.</p>
        </div>
        <div class="warn-chart"><div class="lab">Minutes per day</div></div>`;
      sparkColumns(card.querySelector(".warn-chart"), r.y, r.fit, "var(--fault)", v => mins(v * 60) + " of " + esc(reason));
      host.appendChild(card);
    }
    for (const f of w.falling) {
      const m = machines[machineIndex.get(f.machineId)];
      const cause = w.rising.find(r => r.machineId === f.machineId);
      const card = document.createElement("div");
      card.className = "warn";
      card.innerHTML = `
        <div class="warn-text">
          <div class="warn-title"><span class="badge"><span aria-hidden="true">▼</span> Falling</span>
            OEE on ${m.id} ${esc(m.name)}</div>
          <p>From <strong>${pct(f.first)}</strong> in the first 3 days to <strong>${pct(f.last)}</strong> in the last 3,
            about ${(f.fit.b * 100).toFixed(1).replace("-", "−")} points each production day.
            ${cause ? `The rising ${esc(D.reasons[cause.reasonCode].text.toLowerCase())} above is the likely cause.` : ""}</p>
          <p class="stat">Trend test: t = ${f.fit.t.toFixed(1).replace("-", "−")}, ${pTxt(f.p)} (threshold ${ALPHA} ÷ ${scopeMachines().length} machines).</p>
        </div>
        <div class="warn-chart"><div class="lab">OEE per day</div></div>`;
      sparkLine(card.querySelector(".warn-chart"), f.y, f.fit, machineColor(f.machineId), v => "OEE " + pct(v));
      host.appendChild(card);
    }
  }

  // ---------------------------------------------------------------------
  // Reliability: MTBF and MTTR per machine and fault
  // ---------------------------------------------------------------------
  const dur = s => s < 600 ? (s / 60).toFixed(1) + " min" : s < 3600 ? Math.round(s / 60) + " min" : (s / 3600).toFixed(1) + " h";

  function renderReliability() {
    const ds = periodDates();
    const faults = downRows.filter(inScope).filter(r => D.reasons[r.reasonCode].category === "FAULT");
    const muted = s => `<span style="color:var(--muted)">${s}</span>`;
    let body = "";
    const sparks = [];
    for (const m of scopeMachines()) {
      const runS = sumOee(oeeRows.filter(inScope).filter(r => r.machineId === m.id)).runS;
      const by = new Map();
      for (const r of faults.filter(f => f.machineId === m.id)) {
        const v = by.get(r.reasonCode) || { stops: 0, downS: 0, byDate: {} };
        v.stops += r.stops; v.downS += r.downS;
        v.byDate[r.date] = (v.byDate[r.date] || 0) + r.downS;
        by.set(r.reasonCode, v);
      }
      const stops = [...by.values()].reduce((s, v) => s + v.stops, 0);
      const downS = [...by.values()].reduce((s, v) => s + v.downS, 0);
      body += `<tr class="total"><td><span class="mdot" style="background:${machineColor(m.id)}"></span>${m.id} ${esc(m.name)}, all faults</td>
        <td>${fmtInt(stops)}</td><td>${hrs(downS)}</td><td>${stops ? dur(downS / stops) : "–"}</td>
        <td>${stops ? dur(runS / stops) : "–"}</td><td></td></tr>`;
      for (const [code, v] of [...by.entries()].sort((a, b) => b[1].downS - a[1].downS)) {
        const id = `spark-${m.id}-${code}`;
        body += `<tr><td style="padding-left:28px">${esc(D.reasons[code].text)}</td><td>${fmtInt(v.stops)}</td>
          <td>${hrs(v.downS)}</td><td>${dur(v.downS / v.stops)}</td><td>${dur(runS / v.stops)}</td>
          <td id="${id}">${ds.length < 2 ? muted("–") : ""}</td></tr>`;
        if (ds.length >= 2) sparks.push({ id, y: ds.map(d => (v.byDate[d] || 0) / 60), reason: D.reasons[code].text });
      }
    }
    document.getElementById("relTable").innerHTML = `
      <thead><tr><th>Machine and fault</th><th>Stops</th><th>Downtime</th>
      <th title="Mean time to repair: average length of one stop">MTTR</th>
      <th title="Mean time between failures: run time divided by the number of stops">MTBF</th>
      <th>Minutes per day</th></tr></thead><tbody>${body}</tbody>`;
    for (const s of sparks) {
      const cell = document.getElementById(s.id);
      const W = 120, H = 22, n = s.y.length, gap = 1;
      const max = Math.max(...s.y) || 1, bw = (W - gap * (n - 1)) / n;
      const svg = el("svg", { width: W, height: H, role: "img", "aria-label": `Daily minutes of ${s.reason}` }, cell);
      s.y.forEach((v, i) => {
        const h = Math.max(1, v / max * H);
        const r = el("rect", { x: i * (bw + gap), y: H - h, width: bw, height: h, fill: "var(--fault)" }, svg);
        const hit = el("rect", { x: i * (bw + gap), y: 0, width: bw + gap, height: H, fill: "transparent" }, svg);
        hit.addEventListener("pointerenter", ev => { r.setAttribute("opacity", 0.75);
          showTip(`<div class="t">${dayName(ds[i])}</div><div>${mins(v * 60)} of ${esc(s.reason)}</div>`, ev); });
        hit.addEventListener("pointermove", moveTip);
        hit.addEventListener("pointerleave", () => { r.removeAttribute("opacity"); hideTip(); });
      });
    }
  }

  // ---------------------------------------------------------------------
  // Loss waterfall (six big losses)
  // ---------------------------------------------------------------------
  function renderWaterfall() {
    const host = document.getElementById("waterfall");
    host.innerHTML = "";
    const t = sumOee(oeeRows.filter(inScope));
    const L = sumLoss(lossRows.filter(inScope));
    if (!t.plannedS) { host.textContent = "No production in this selection."; return; }
    const changeovers = downRows.filter(inScope).filter(r => r.reasonCode === "CHANGEOVER")
      .reduce((n, r) => n + r.stops, 0);
    // Parts only make sense for one machine (a carton is not a milled part).
    const oneM = state.machine === "ALL" ? null : state.machine;
    const partsNote = s => oneM
      ? `<div class="r"><span>Equal to</span><span>${fmtInt(Math.round(s / idealCycle(oneM)))} parts at ideal speed</span></div>`
      : "";

    const rows = [
      { total: true, label: "Planned production time", v: t.plannedS,
        def: "Shift time minus planned breaks." },
      { label: "Changeovers", v: t.setupS, count: changeovers, unit: "changeovers",
        def: "Setup between jobs." },
      { label: "Breakdowns", v: L.breakdownS, count: L.breakdowns, unit: "stops",
        def: "Machine faults of 5 minutes or longer." },
      { label: "Waiting", v: L.waitingS,
        def: "Idle 5 minutes or longer: material starved, downstream blocked, or no operator." },
      { label: "Short stops", v: L.shortStopS, count: L.shortStops, unit: "stops",
        def: "Faults and idle under 5 minutes. Counted in availability here; some plants count them in performance." },
      { total: true, label: "Run time", v: t.runS, ratio: ["Availability", t.availability],
        def: "Time the machine was making parts." },
      { label: "Speed loss", v: t.runS - t.idealRunS,
        def: "Run time minus the ideal time of the parts made: slow cycles, and cycles cut off by a stop." },
      { total: true, label: "Net run time", v: t.idealRunS, ratio: ["Performance", t.performance],
        def: "All parts made, at ideal cycle time." },
      { label: "Startup rejects", v: L.startupS, count: L.startupRejects, unit: "parts",
        def: "Rejects among the first 15 parts after a changeover, at ideal cycle time." },
      { label: "Production rejects", v: L.productionS, count: L.productionRejects, unit: "parts",
        def: "All other rejects, at ideal cycle time." },
      { total: true, label: "Fully productive time", v: t.idealGoodS, ratio: ["OEE", t.oee],
        def: "Good parts at ideal cycle time. Divided by planned production time, this is OEE." },
    ];

    const W = host.clientWidth || 800;
    const narrow = W < 560;
    const labelW = narrow ? 0 : 180, valueW = narrow ? 0 : 180;
    const barH = 16, rowH = narrow ? 42 : 28, labelH = narrow ? 18 : 0, top = 2;
    const H = top + rows.length * rowH;
    const plotW = Math.max(60, W - labelW - valueW - 8);
    const x = s => labelW + (s / t.plannedS) * plotW;
    const svg = el("svg", { width: W, height: H, role: "img",
      "aria-label": "OEE loss waterfall from planned production time to fully productive time" }, host);
    // Baseline only on wide screens: on narrow ones the labels sit above the bars at x = 0.
    if (!narrow) el("line", { x1: labelW, x2: labelW, y1: 0, y2: H, stroke: "var(--axis)", "stroke-width": 1 }, svg);

    let left = t.plannedS;   // time left after the losses so far
    rows.forEach((r, i) => {
      const y = top + i * rowH + labelH;
      const v = Math.max(0, r.v);
      let x0, x1;
      if (r.total) { x0 = x(0); x1 = x(v); left = r.v; }
      else { x0 = x(left - v); x1 = x(left); left -= r.v; }
      const bar = el("rect", { x: x0, y, width: Math.max(1, x1 - x0), height: barH, rx: 2,
        fill: r.total ? "var(--wf-total)" : "var(--wf-loss)" }, svg);

      const share = (r.v / t.plannedS * 100).toFixed(1) + "%";
      const valueStr = r.total
        ? hrs(r.v) + (r.ratio ? `  ·  ${r.ratio[0]} ${pct(r.ratio[1])}` : "")
        : `−${hrs(r.v)}  ·  ${share}`;
      const ink = { class: r.total ? "lab-ink" : "lab-2", "font-weight": r.total ? 600 : 400 };
      const ty = narrow ? y - 5 : y + barH / 2 + 4;
      text(svg, narrow || r.total ? 0 : 12, ty, r.label, ink);
      text(svg, W, ty, valueStr, Object.assign({}, ink, { "text-anchor": "end" }));

      const hit = el("rect", { x: 0, y: top + i * rowH, width: W, height: rowH, fill: "transparent" }, svg);
      const html = `<div class="t">${esc(r.label)}</div><div>${esc(r.def)}</div>
        <div class="r"><span>Time</span><span>${hrs(r.v)}</span></div>
        <div class="r"><span>Share of planned time</span><span>${share}</span></div>` +
        (r.count != null ? `<div class="r"><span>Count</span><span>${fmtInt(r.count)} ${r.unit}</span></div>` : "") +
        (r.ratio ? `<div class="r"><span>${r.ratio[0]}</span><span>${pct(r.ratio[1])}</span></div>` : "") +
        (r.total ? "" : partsNote(r.v));
      hit.addEventListener("pointerenter", ev => { bar.setAttribute("opacity", 0.8); showTip(html, ev); });
      hit.addEventListener("pointermove", moveTip);
      hit.addEventListener("pointerleave", () => { bar.removeAttribute("opacity"); hideTip(); });
    });
  }

  // ---------------------------------------------------------------------
  // Hour-by-hour board (target vs actual, one machine, one day)
  // ---------------------------------------------------------------------
  // Seconds of [a, b) that fall inside [lo, hi).
  const overlap = (a, b, lo, hi) => Math.max(0, Math.min(b, hi) - Math.max(a, lo));

  // Rows of the board for one shift: planned time, target, actual, main loss.
  function boardHours(shift, mId, target) {
    const evs = eventRows.filter(e => e.shiftId === shift.id && e.machineId === mId);
    const shiftLenS = (Date.parse(shift.end.replace(" ", "T")) - Date.parse(shift.start.replace(" ", "T"))) / 1000;
    const out = [];
    for (let lo = 0, h = 0; lo < shiftLenS; lo += 3600, h++) {
      const hi = Math.min(lo + 3600, shiftLenS);
      let plannedS = hi - lo;
      const lossBy = new Map();
      for (const e of evs) {
        const o = overlap(e.startS, e.endS, lo, hi);
        if (!o) continue;
        if (e.state === "PLANNED_DOWN") plannedS -= o;
        else if (e.state !== "RUNNING") lossBy.set(e.reasonCode, (lossBy.get(e.reasonCode) || 0) + o);
      }
      const hc = hourCounts.get(`${shift.id}|${mId}|${h}`);
      out.push({
        lo, hi, plannedS,
        target: Math.round(plannedS * target / idealCycle(mId)),
        actual: hc ? hc.goodCount : 0,
        losses: [...lossBy.entries()].sort((a, b) => b[1] - a[1]),
      });
    }
    return out;
  }

  function renderBoard() {
    const mId = state.machine === "ALL" ? state.boardMachine : state.machine;
    const m = machines[machineIndex.get(mId)];
    const bm = document.getElementById("boardMachine");
    bm.hidden = state.machine !== "ALL";
    bm.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.id === mId)));

    document.getElementById("boardNote").innerHTML =
      `<strong>${m.id} ${esc(m.name)}, ${dayName(state.day)}.</strong> Target = planned minutes × ` +
      `${Math.round(state.target * 100)}% target OEE ÷ ${m.idealCycleS} s ideal cycle. ` +
      `Breaks lower the target; stops and changeovers do not. Actual = good parts finished in the hour.`;

    const sign = n => (n > 0 ? "+" : n < 0 ? "−" : "") + fmtInt(Math.abs(n));
    const cls = n => n < 0 ? "neg" : n > 0 ? "pos" : "";
    const muted = s => `<span style="color:var(--muted)">${s}</span>`;
    let body = "";
    for (const s of D.shifts.filter(x => x.date === state.day)) {
      const off = s.name === "B" ? SHIFT_LEN_S : 0;
      let cumT = 0, cumA = 0;
      for (const r of boardHours(s, mId, state.target)) {
        cumT += r.target; cumA += r.actual;
        const [code, lostS] = r.losses[0] || [];
        const lossTxt = code
          ? `${esc(D.reasons[code].text)} ${muted(mins(lostS))}` + (r.losses.length > 1 ? " " + muted(`+${r.losses.length - 1} more`) : "")
          : "–";
        body += `<tr><td>${clock(r.lo + off)}–${clock(r.hi + off)}</td><td>${Math.round(r.plannedS / 60)}</td>
          <td>${fmtInt(r.target)}</td><td>${fmtInt(r.actual)}</td><td class="${cls(r.actual - r.target)}">${sign(r.actual - r.target)}</td>
          <td>${fmtInt(cumT)}</td><td>${fmtInt(cumA)}</td><td class="${cls(cumA - cumT)}">${sign(cumA - cumT)}</td>
          <td class="loss-cell">${lossTxt}</td></tr>`;
      }
      body += `<tr class="total"><td>Shift ${s.name}</td><td></td><td>${fmtInt(cumT)}</td><td>${fmtInt(cumA)}</td>
        <td class="${cls(cumA - cumT)}">${sign(cumA - cumT)}</td><td></td><td></td><td></td>
        <td>${cumT ? Math.round(cumA / cumT * 100) + "% of target" : "–"}</td></tr>`;
    }
    document.getElementById("boardTable").innerHTML = `
      <thead><tr><th>Hour</th><th>Planned min</th><th>Target</th><th>Actual</th><th>+/−</th>
      <th>Cum. target</th><th>Cum. actual</th><th>Cum. +/−</th><th>Main loss in the hour</th></tr></thead>
      <tbody>${body}</tbody>`;
  }

  // ---------------------------------------------------------------------
  // OEE trend (line per machine)
  // ---------------------------------------------------------------------
  function renderTrend() {
    const host = document.getElementById("trend");
    host.innerHTML = "";
    const ds = periodDates();
    const ms = scopeMachines();
    const byShift = ds.length === 1;   // one day: show the two shifts instead
    document.getElementById("trendTitle").textContent = byShift ? "OEE by shift" : "OEE by day";

    const points = byShift
      ? D.shifts.filter(s => s.date === ds[0]).map(s => ({ key: s.id, label: `Shift ${s.name}`, match: r => r.shiftId === s.id }))
      : ds.map(d => ({ key: d, label: shortDay(d), match: r => r.date === d }));

    const series = ms.map(m => ({
      m,
      values: points.map(p => sumOee(oeeRows.filter(r => r.machineId === m.id && p.match(r))).oee),
    }));

    // Legend: always present for 2+ series.
    document.getElementById("trendLegend").innerHTML = series.length > 1
      ? series.map(s => `<span><i class="sw line" style="background:${machineColor(s.m.id)}"></i>${s.m.id} ${esc(s.m.name)}</span>`).join("")
      : "";

    const W = host.clientWidth || 500, H = 260;
    const left = 40, right = 64, top = 10, bottom = 28;
    const all = series.flatMap(s => s.values).filter(v => v != null);
    const lo = Math.max(0, Math.floor((Math.min(...all) - 0.05) * 10) / 10);
    const hi = Math.min(1, Math.ceil((Math.max(...all) + 0.03) * 10) / 10);
    const plotW = W - left - right, plotH = H - top - bottom;
    const n = points.length;
    const x = i => left + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
    const y = v => top + (1 - (v - lo) / (hi - lo)) * plotH;

    const svg = el("svg", { width: W, height: H, role: "img", "aria-label": "OEE trend chart" }, host);

    // Gridlines every 10 points.
    for (let v = lo; v <= hi + 1e-9; v += 0.1) {
      const yy = y(v);
      el("line", { x1: left, x2: left + plotW, y1: yy, y2: yy, stroke: "var(--grid)", "stroke-width": 1 }, svg);
      text(svg, left - 6, yy + 4, Math.round(v * 100) + "%", { "text-anchor": "end" });
    }
    el("line", { x1: left, x2: left + plotW, y1: top + plotH, y2: top + plotH, stroke: "var(--axis)", "stroke-width": 1 }, svg);

    // X labels (thin them out when crowded).
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 70))));
    points.forEach((p, i) => {
      // Always label the last point; drop a thinned label that would touch it.
      const nearLast = i !== n - 1 && x(n - 1) - x(i) < 56;
      if ((i % every === 0 && !nearLast) || i === n - 1) {
        text(svg, x(i), top + plotH + 18, p.label, { "text-anchor": n === 1 ? "middle" : i === 0 ? "start" : i === n - 1 ? "end" : "middle" });
      }
    });

    // Lines and end labels.
    const ends = [];
    for (const s of series) {
      const col = machineColor(s.m.id);
      const d = s.values.map((v, i) => v == null ? null : `${x(i)},${y(v)}`).filter(Boolean);
      if (d.length > 1) {
        el("polyline", { points: d.join(" "), fill: "none", stroke: col, "stroke-width": 2,
          "stroke-linejoin": "round", "stroke-linecap": "round" }, svg);
      } else if (d.length === 1) {
        const [cx, cy] = d[0].split(",");
        el("circle", { cx, cy, r: 4, fill: col, stroke: "var(--surface)", "stroke-width": 2 }, svg);
      }
      if (byShift && d.length > 1) {
        s.values.forEach((v, i) => v != null && el("circle", { cx: x(i), cy: y(v), r: 4, fill: col, stroke: "var(--surface)", "stroke-width": 2 }, svg));
      }
      const lastV = s.values[s.values.length - 1];
      if (lastV != null) ends.push({ y: y(lastV), label: `${s.m.id} ${pct(lastV)}`, col });
    }
    // Push end labels apart so they do not collide.
    ends.sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 14) ends[i].y = ends[i - 1].y + 14;
    for (const e of ends) text(svg, x(n - 1) + 8, e.y + 4, e.label, { class: "lab-2" });

    // Hover layer: crosshair + tooltip with every machine's value.
    const cross = el("line", { y1: top, y2: top + plotH, stroke: "var(--axis)", "stroke-width": 1, visibility: "hidden" }, svg);
    const dots = series.map(s => el("circle", { r: 5, fill: machineColor(s.m.id), stroke: "var(--surface)", "stroke-width": 2, visibility: "hidden" }, svg));
    const hit = el("rect", { x: left - 10, y: top, width: plotW + 20, height: plotH, fill: "transparent" }, svg);
    hit.addEventListener("pointermove", ev => {
      const box = svg.getBoundingClientRect();
      const px = ev.clientX - box.left;
      const i = n === 1 ? 0 : Math.max(0, Math.min(n - 1, Math.round(((px - left) / plotW) * (n - 1))));
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
      series.forEach((s, k) => {
        const v = s.values[i];
        if (v == null) { dots[k].setAttribute("visibility", "hidden"); return; }
        dots[k].setAttribute("cx", x(i)); dots[k].setAttribute("cy", y(v)); dots[k].setAttribute("visibility", "visible");
      });
      const rows = series.map(s => `<div class="r"><span><i class="sw line" style="background:${machineColor(s.m.id)}"></i>${s.m.id}</span><span>${pct(s.values[i])}</span></div>`).join("");
      showTip(`<div class="t">${byShift ? dayName(ds[0]) + ", " : ""}${points[i].label}</div>${rows}`, ev);
    });
    hit.addEventListener("pointerleave", () => {
      cross.setAttribute("visibility", "hidden");
      dots.forEach(d => d.setAttribute("visibility", "hidden"));
      hideTip();
    });
  }

  // ---------------------------------------------------------------------
  // Downtime Pareto (horizontal bars)
  // ---------------------------------------------------------------------
  function renderPareto() {
    const host = document.getElementById("pareto");
    host.innerHTML = "";
    const rows = downRows.filter(inScope);
    const byKey = new Map();
    for (const r of rows) {
      const k = r.machineId + "|" + r.reasonCode;
      const v = byKey.get(k) || { machineId: r.machineId, reasonCode: r.reasonCode, downS: 0, stops: 0 };
      v.downS += r.downS; v.stops += r.stops;
      byKey.set(k, v);
    }
    const items = [...byKey.values()].sort((a, b) => b.downS - a.downS);
    const totalDown = items.reduce((s, v) => s + v.downS, 0);
    const TOP = 8;
    const shown = items.slice(0, TOP);
    const rest = items.slice(TOP);

    const cats = [...new Set(shown.map(v => D.reasons[v.reasonCode].category))];
    document.getElementById("paretoLegend").innerHTML = ["FAULT", "IDLE", "SETUP"].filter(c => cats.includes(c))
      .map(c => `<span><i class="sw" style="background:${CATEGORY_COLOR[c]}"></i>${CATEGORY_LABEL[c]}</span>`).join("");

    if (!shown.length) { host.textContent = "No stops in this selection."; return; }

    const W = host.clientWidth || 500;
    // Narrow screens: reason label on its own line above the bar.
    const narrow = W < 460;
    const labelW = narrow ? 0 : 220, valueW = 56;
    const barH = 16, rowH = narrow ? 44 : 30, labelH = narrow ? 18 : 0, top = 2;
    const H = top + shown.length * rowH;
    const plotW = Math.max(40, W - labelW - valueW);
    const max = Math.max(...shown.map(v => v.downS));
    const svg = el("svg", { width: W, height: H, role: "img", "aria-label": "Downtime by reason" }, host);

    if (!narrow) el("line", { x1: labelW, x2: labelW, y1: 0, y2: H, stroke: "var(--axis)", "stroke-width": 1 }, svg);
    shown.forEach((v, i) => {
      const y = top + i * rowH + labelH;
      const reason = D.reasons[v.reasonCode].text;
      const cat = D.reasons[v.reasonCode].category;
      const lab = text(svg, 0, narrow ? y - 5 : y + barH / 2 + 4, "", { class: "lab-ink" });
      // Reason name, then machine id in muted text.
      const maxChars = narrow ? 40 : 24;
      const shortReason = reason.length > maxChars ? reason.slice(0, maxChars - 1) + "…" : reason;
      const t1 = el("tspan", {}, lab); t1.textContent = shortReason;
      if (state.machine === "ALL") {
        const t2 = el("tspan", { class: "lab-2", dx: 6 }, lab); t2.textContent = v.machineId;
      }
      const w = Math.max(2, (v.downS / max) * (plotW - 8));
      const bar = el("path", { d: barPath(labelW, y, w, barH), fill: CATEGORY_COLOR[cat] }, svg);
      text(svg, labelW + w + 6, y + barH / 2 + 4, hrs(v.downS), { class: "lab-ink" });

      // Hit target is the whole row, bigger than the bar.
      const hit = el("rect", { x: 0, y: top + i * rowH, width: W, height: rowH, fill: "transparent" }, svg);
      const share = totalDown ? (v.downS / totalDown * 100).toFixed(0) + "%" : "–";
      const html = `<div class="t">${esc(reason)}</div>` +
        `<div class="r"><span>Machine</span><span>${v.machineId}</span></div><div class="r"><span>Type</span><span>${CATEGORY_LABEL[cat]}</span></div>` +
        `<div class="r"><span>Lost time</span><span>${hrs(v.downS)}</span></div>
         <div class="r"><span>Stops</span><span>${fmtInt(v.stops)}</span></div>
         <div class="r"><span>Average stop</span><span>${mins(v.downS / v.stops)}</span></div>
         <div class="r"><span>Share of all stops</span><span>${share}</span></div>`;
      hit.addEventListener("pointerenter", ev => { bar.setAttribute("opacity", 0.8); showTip(html, ev); });
      hit.addEventListener("pointermove", moveTip);
      hit.addEventListener("pointerleave", () => { bar.removeAttribute("opacity"); hideTip(); });
    });

    // The long tail is a text note, not a bar: one "Other" bar would
    // outgrow the top reasons and break the Pareto order.
    if (rest.length) {
      const restS = rest.reduce((s, v) => s + v.downS, 0);
      const p = document.createElement("p");
      p.className = "note";
      p.style.margin = "8px 0 0";
      p.textContent = `${rest.length} more reasons: ${hrs(restS)} in total (${Math.round(restS / totalDown * 100)}% of lost time).`;
      host.appendChild(p);
    }
  }

  // ---------------------------------------------------------------------
  // Shift table
  // ---------------------------------------------------------------------
  // One object per machine and shift in the selection, newest first.
  // The table and the CSV download both use it, so they always agree.
  function shiftResults() {
    const rows = oeeRows.filter(inScope).slice().sort((a, b) =>
      b.date.localeCompare(a.date) || b.shift.localeCompare(a.shift) || a.machineId.localeCompare(b.machineId));
    const topLoss = new Map();
    for (const d of downRows.filter(inScope)) {
      const k = d.shiftId + "|" + d.machineId;
      const cur = topLoss.get(k);
      if (!cur || d.downS > cur.downS) topLoss.set(k, d);
    }
    const lossBy = new Map(lossRows.map(l => [l.shiftId + "|" + l.machineId, l]));
    return rows.map(r => {
      const k = r.shiftId + "|" + r.machineId;
      return { row: r, t: sumOee([r]), loss: lossBy.get(k), top: topLoss.get(k) };
    });
  }

  function downloadCsv() {
    const q = v => /[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
    const ratio = v => v == null ? "" : v.toFixed(4);
    const minutes = s => (s / 60).toFixed(1);
    const head = ["date", "shift", "machine", "planned_min", "run_min", "changeover_min", "breakdown_min",
      "waiting_min", "short_stop_min", "availability", "performance", "quality", "oee", "total_parts",
      "good_parts", "startup_rejects", "production_rejects", "top_loss", "top_loss_min"];
    const lines = [head.join(",")];
    for (const { row: r, t, loss: l, top } of shiftResults()) {
      lines.push([r.date, r.shift, r.machineId, minutes(r.plannedS), minutes(r.runS), minutes(r.setupS),
        minutes(l.breakdownS), minutes(l.waitingS), minutes(l.shortStopS),
        ratio(t.availability), ratio(t.performance), ratio(t.quality), ratio(t.oee),
        r.totalCount, r.goodCount, l.startupRejects, l.productionRejects,
        top ? D.reasons[top.reasonCode].text : "", top ? minutes(top.downS) : ""].map(q).join(","));
    }
    const ds = periodDates();
    const name = `shift-results_${ds[0]}_to_${ds[ds.length - 1]}` +
      (state.machine === "ALL" ? "" : "_" + state.machine) + ".csv";
    const url = URL.createObjectURL(new Blob([lines.join("\r\n") + "\r\n"], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderTable() {
    const body = shiftResults().map(({ row: r, t, top: tl }) => {
      return `<tr>
        <td>${dayName(r.date)}</td><td>${r.shift}</td>
        <td><span class="mdot" style="background:${machineColor(r.machineId)}"></span>${r.machineId}</td>
        <td>${pct(t.availability)}</td><td>${pct(t.performance)}</td><td>${pct(t.quality)}</td>
        <td><strong>${pct(t.oee)}</strong></td><td>${fmtInt(r.goodCount)}</td>
        <td>${tl ? esc(D.reasons[tl.reasonCode].text) + ` <span style="color:var(--muted)">${mins(tl.downS)}</span>` : "–"}</td>
      </tr>`;
    }).join("");
    document.getElementById("shiftTable").innerHTML = `
      <thead><tr><th>Date</th><th>Shift</th><th>Machine</th><th>Availability</th><th>Performance</th>
      <th>Quality</th><th>OEE</th><th>Good parts</th><th>Top loss</th></tr></thead>
      <tbody>${body}</tbody>`;
  }

  // ---------------------------------------------------------------------
  // Theme toggle
  // ---------------------------------------------------------------------
  const themeBtn = document.getElementById("themeBtn");
  const isDark = () => {
    const t = document.documentElement.dataset.theme;
    if (t) return t === "dark";
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  };
  const syncThemeBtn = () => { themeBtn.textContent = isDark() ? "Light mode" : "Dark mode"; };
  themeBtn.addEventListener("click", () => {
    document.documentElement.dataset.theme = isDark() ? "light" : "dark";
    syncThemeBtn();
  });

  // ---------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------
  function render() {
    document.querySelectorAll("#period button").forEach(b =>
      b.setAttribute("aria-pressed", String(b.dataset.key === state.period)));
    document.getElementById("machine").value = state.machine;
    writeHash();
    const ds = periodDates();
    document.getElementById("subtitle").innerHTML =
      `Demo plant with simulated data. <strong>${shortDay(ds[0])}${ds.length > 1 ? " to " + shortDay(ds[ds.length - 1]) : ""}</strong>, two 8-hour shifts per day.`;
    renderEquation();
    renderWarnings();
    renderWaterfall();
    renderTimeline();
    renderBoard();
    renderTrend();
    renderPareto();
    renderReliability();
    renderTable();
  }

  readHash();
  clampDay();
  buildFilters();
  window.addEventListener("hashchange", () => { readHash(); clampDay(); render(); });
  renderStateLegend();
  syncThemeBtn();
  document.getElementById("generated").textContent = `Data up to ${D.generated}.`;
  render();

  // Redraw charts when their width changes.
  let lastW = 0, timer = 0;
  new ResizeObserver(entries => {
    const w = Math.round(entries[0].contentRect.width);
    if (w === lastW) return;
    lastW = w;
    clearTimeout(timer);
    timer = setTimeout(() => { renderWaterfall(); renderTimeline(); renderTrend(); renderPareto(); }, 80);
  }).observe(document.querySelector(".wrap"));
})();
