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
  const state = { period: "all", machine: "ALL", day: dates[dates.length - 1] };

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
  }
  function clampDay() {
    const ds = periodDates();
    if (!ds.includes(state.day)) state.day = ds[ds.length - 1];
  }
  function stepDay(dir) {
    const ds = periodDates();
    const i = ds.indexOf(state.day) + dir;
    if (i >= 0 && i < ds.length) { state.day = ds[i]; renderTimeline(); }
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
  function renderTable() {
    const rows = oeeRows.filter(inScope).slice().sort((a, b) =>
      b.date.localeCompare(a.date) || b.shift.localeCompare(a.shift) || a.machineId.localeCompare(b.machineId));
    const topLoss = new Map();
    for (const d of downRows.filter(inScope)) {
      const k = d.shiftId + "|" + d.machineId;
      const cur = topLoss.get(k);
      if (!cur || d.downS > cur.downS) topLoss.set(k, d);
    }
    const body = rows.map(r => {
      const t = sumOee([r]);
      const tl = topLoss.get(r.shiftId + "|" + r.machineId);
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
    const ds = periodDates();
    document.getElementById("subtitle").innerHTML =
      `Demo plant with simulated data. <strong>${shortDay(ds[0])}${ds.length > 1 ? " to " + shortDay(ds[ds.length - 1]) : ""}</strong>, two 8-hour shifts per day.`;
    renderEquation();
    renderTimeline();
    renderTrend();
    renderPareto();
    renderTable();
  }

  buildFilters();
  renderStateLegend();
  syncThemeBtn();
  document.getElementById("generated").textContent = `Data generated ${D.generated}.`;
  render();

  // Redraw charts when their width changes.
  let lastW = 0, timer = 0;
  new ResizeObserver(entries => {
    const w = Math.round(entries[0].contentRect.width);
    if (w === lastW) return;
    lastW = w;
    clearTimeout(timer);
    timer = setTimeout(() => { renderTimeline(); renderTrend(); renderPareto(); }, 80);
  }).observe(document.querySelector(".wrap"));
})();
