/* Ride Price Tracker: a static, dependency-free SPA.
 * Data lives in localStorage; quotes can also be pulled from a JSON file written by collector/collect.mjs.
 */
'use strict';

const STORE_KEY = 'ride-price-tracker:v1';
const UI_KEY = 'ride-price-tracker:ui';
const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MAX_SERIES = 8;

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const pad2 = (n) => String(n).padStart(2, '0');

/* ------------------------------------------------------------------ state */

function defaults() {
  return {
    version: 1,
    regions: [],
    journeys: [],
    quotes: [],
    settings: { bucketMinutes: 60, products: ['UberX', 'Comfort', 'UberXL'], dataUrl: 'data/quotes.json', autoSync: false },
  };
}

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s) return { ...defaults(), ...s, settings: { ...defaults().settings, ...s.settings } };
  } catch { /* fall through */ }
  return defaults();
}

let state = load();

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch {
    toast('Browser storage is full. Export your data, then delete old quotes.');
  }
}

const ui = Object.assign(
  { regionId: null, journeyId: 'all', product: null, from: null, to: null, chart: 'heatmap', metric: 'mid' },
  (() => { try { return JSON.parse(localStorage.getItem(UI_KEY)) || {}; } catch { return {}; } })()
);
const saveUi = () => localStorage.setItem(UI_KEY, JSON.stringify(ui));

/* ------------------------------------------------------------------ time helpers */

const fmtCache = new Map();
function tzFmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
    } catch {
      f = tzFmt('UTC');
    }
    fmtCache.set(tz, f);
  }
  return f;
}

const partsCache = new Map();
/** Local calendar parts of a timestamp in a time zone. dow: 0 = Monday. */
function parts(ts, tz) {
  const key = ts + '|' + tz;
  let r = partsCache.get(key);
  if (r) return r;
  const p = {};
  for (const x of tzFmt(tz).formatToParts(new Date(ts))) p[x.type] = x.value;
  r = { date: `${p.year}-${p.month}-${p.day}`, dow: DOW.indexOf(p.weekday), minutes: (+p.hour % 24) * 60 + +p.minute };
  if (partsCache.size > 200000) partsCache.clear();
  partsCache.set(key, r);
  return r;
}

const bucketMinutes = () => Number(state.settings.bucketMinutes) || 60;
const bucketsPerDay = () => Math.ceil(1440 / bucketMinutes());
const bucketOf = (minutes) => Math.floor(minutes / bucketMinutes());
function bucketLabel(b, withEnd = false) {
  const s = b * bucketMinutes();
  const lbl = `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
  if (!withEnd) return lbl;
  const e = Math.min(1440, s + bucketMinutes());
  return `${lbl}–${pad2(Math.floor(e / 60) % 24)}:${pad2(e % 60)}`;
}
function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function fmtDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/* ------------------------------------------------------------------ formatting */

const moneyFmt = new Map();
function money(v, currency) {
  if (v == null || !isFinite(v)) return '–';
  const cur = currency || currentRegion()?.currency || 'USD';
  let f = moneyFmt.get(cur);
  if (!f) {
    try { f = new Intl.NumberFormat(undefined, { style: 'currency', currency: cur, maximumFractionDigits: 2 }); }
    catch { f = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }); }
    moneyFmt.set(cur, f);
  }
  return f.format(v);
}
function moneyShort(v) {
  if (v == null || !isFinite(v)) return '–';
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: currentRegion()?.currency || 'USD', maximumFractionDigits: 0 }).format(v); }
  catch { return String(Math.round(v)); }
}
const surgeFmt = (v) => (v == null || !isFinite(v) ? '–' : v.toFixed(2) + '×');

/* ------------------------------------------------------------------ selection */

const currentRegion = () => state.regions.find((r) => r.id === ui.regionId);
const regionJourneys = (rid = ui.regionId) => state.journeys.filter((j) => j.regionId === rid);
function selectedJourneys() {
  const js = regionJourneys();
  return ui.journeyId === 'all' ? js : js.filter((j) => j.id === ui.journeyId);
}
/** Stable colour per journey: its position in the region list, never its rank in a filtered view. */
function journeyColor(jid) {
  const i = regionJourneys().findIndex((j) => j.id === jid);
  return i >= 0 && i < MAX_SERIES ? `var(--series-${i + 1})` : 'var(--text-secondary)';
}

function quoteMid(q) {
  const hi = q.high ?? q.low;
  return (q.low + hi) / 2;
}
function metricOf(row, metric) {
  switch (metric) {
    case 'low': return row.q.low;
    case 'high': return row.q.high ?? row.q.low;
    case 'surge': return row.q.surge ?? 1;
    default: return row.mid;
  }
}

/** Quotes in view, with local-time parts in the region's time zone. */
function rowsInView() {
  const region = currentRegion();
  if (!region) return [];
  const ids = new Set(selectedJourneys().map((j) => j.id));
  const out = [];
  for (const q of state.quotes) {
    if (!ids.has(q.journeyId)) continue;
    if (ui.product !== '__all' && q.product !== ui.product) continue;
    const p = parts(q.ts, region.timezone);
    if (ui.from && p.date < ui.from) continue;
    if (ui.to && p.date > ui.to) continue;
    out.push({ q, p, b: bucketOf(p.minutes), mid: quoteMid(q) });
  }
  out.sort((a, b) => a.q.ts - b.q.ts);
  return out;
}

function summarize(rows) {
  let n = 0, sum = 0, min = Infinity, max = -Infinity, peakSurge = 0, sumSurge = 0, peakRow = null, minRow = null;
  for (const r of rows) {
    n++;
    sum += r.mid;
    const hi = r.q.high ?? r.q.low;
    if (r.q.low < min) { min = r.q.low; minRow = r; }
    if (hi > max) { max = hi; peakRow = r; }
    const s = r.q.surge ?? 1;
    sumSurge += s;
    if (s > peakSurge) peakSurge = s;
  }
  return { n, avg: n ? sum / n : null, min: n ? min : null, max: n ? max : null, peakSurge: n ? peakSurge : null, avgSurge: n ? sumSurge / n : null, peakRow, minRow };
}

/** Cheapest / priciest weekday+time slot by average mid price. */
function slotExtremes(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = r.p.dow * 1000 + r.b;
    const c = m.get(k) || { dow: r.p.dow, b: r.b, sum: 0, n: 0 };
    c.sum += r.mid; c.n++;
    m.set(k, c);
  }
  let lo = null, hi = null;
  for (const c of m.values()) {
    c.avg = c.sum / c.n;
    if (!lo || c.avg < lo.avg) lo = c;
    if (!hi || c.avg > hi.avg) hi = c;
  }
  const fmt = (c) => (c ? `${DOW[c.dow]} ${bucketLabel(c.b)}` : '–');
  return { cheapest: lo, priciest: hi, cheapestLabel: fmt(lo), priciestLabel: fmt(hi) };
}

function haversineKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/* ------------------------------------------------------------------ filters */

function ensureSelection() {
  if (!state.regions.some((r) => r.id === ui.regionId)) ui.regionId = state.regions[0]?.id ?? null;
  if (ui.journeyId !== 'all' && !regionJourneys().some((j) => j.id === ui.journeyId)) ui.journeyId = 'all';
  const prods = productOptions();
  if (ui.product !== '__all' && !prods.includes(ui.product)) ui.product = prods[0] ?? '__all';
  if (!ui.to) ui.to = localDateStr();
  if (ui.from === null) ui.from = localDateStr(new Date(Date.now() - 13 * 864e5));
}

function productOptions() {
  const set = new Set(state.settings.products);
  const ids = new Set(regionJourneys().map((j) => j.id));
  for (const q of state.quotes) if (ids.has(q.journeyId)) set.add(q.product);
  return [...set].filter(Boolean);
}

function renderFilters() {
  const rs = $('#f-region');
  rs.innerHTML = state.regions.length
    ? state.regions.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')
    : '<option value="">No regions yet</option>';
  rs.value = ui.regionId ?? '';

  const js = $('#f-journey');
  js.innerHTML = `<option value="all">All journeys (${regionJourneys().length})</option>` +
    regionJourneys().map((j) => `<option value="${esc(j.id)}">${esc(j.name)}</option>`).join('');
  js.value = ui.journeyId;

  const ps = $('#f-product');
  ps.innerHTML = productOptions().map((p) => `<option>${esc(p)}</option>`).join('') + '<option value="__all">All products</option>';
  ps.value = ui.product;

  $('#f-from').value = ui.from || '';
  $('#f-to').value = ui.to || '';
  $('#f-metric').value = ui.metric;
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.chart === ui.chart));
}

/* ------------------------------------------------------------------ top half: details */

function rangeBar(lo, hi, gMin, gMax) {
  const span = gMax - gMin || 1;
  const l = ((lo - gMin) / span) * 100;
  const w = Math.max(2, ((hi - lo) / span) * 100);
  return `<div class="range-bar" aria-hidden="true"><span style="left:${l}%;width:${w}%"></span></div>`;
}
function surgeTag(s) {
  if (s == null) return '–';
  return `<span class="surge-tag ${s >= 1.3 ? 'hot' : ''}">${surgeFmt(s)}</span>`;
}

function renderDetails(rows) {
  const el = $('#details');
  const region = currentRegion();
  const sub = $('#details-sub');
  if (!region) {
    $('#details-title').textContent = 'Get started';
    sub.textContent = '';
    el.innerHTML = `<div class="empty"><div><p>Create a region, then add the journeys you want to track.</p>
      <p><button class="primary" data-act="manage">Add a region</button> <button data-act="demo">Load demo data</button></p></div></div>`;
    return;
  }
  const journeys = selectedJourneys();
  if (!journeys.length) {
    $('#details-title').textContent = region.name;
    sub.textContent = '';
    el.innerHTML = `<div class="empty"><div><p>No journeys in ${esc(region.name)} yet.</p><p><button class="primary" data-act="manage">Add a journey</button></p></div></div>`;
    return;
  }
  const productLbl = ui.product === '__all' ? 'all products' : ui.product;
  const hasDemo = rows.some((r) => r.q.source === 'demo');
  sub.textContent = `${productLbl} · ${ui.from ? fmtDate(ui.from) : 'start'} → ${ui.to ? fmtDate(ui.to) : 'now'} · times in ${region.timezone}${hasDemo ? ' · includes simulated demo data' : ''}`;

  if (ui.journeyId === 'all') {
    $('#details-title').textContent = `${region.name}: all journeys`;
    const byJ = new Map(journeys.map((j) => [j.id, []]));
    rows.forEach((r) => byJ.get(r.q.journeyId)?.push(r));
    const sums = journeys.map((j) => ({ j, s: summarize(byJ.get(j.id)), x: slotExtremes(byJ.get(j.id)) }));
    const gMin = Math.min(...sums.filter((x) => x.s.n).map((x) => x.s.min));
    const gMax = Math.max(...sums.filter((x) => x.s.n).map((x) => x.s.max));
    el.innerHTML = `<table>
      <thead><tr><th></th><th>Journey</th><th>Pickup → drop-off</th><th class="num">Quotes</th><th class="num">Range</th><th></th>
      <th class="num">Average</th><th class="num">Peak surge</th><th>Priciest slot</th><th>Cheapest slot</th></tr></thead>
      <tbody>${sums.map(({ j, s, x }) => `<tr class="clickable" data-journey="${esc(j.id)}" title="Open this journey">
        <td><span class="legend"><span class="sw" style="background:${journeyColor(j.id)}"></span></span></td>
        <td><b>${esc(j.name)}</b></td>
        <td class="muted" style="max-width:320px;overflow:hidden;text-overflow:ellipsis">${esc(j.pickup.address)} → ${esc(j.dropoff.address)}</td>
        <td class="num">${s.n}</td>
        <td class="num">${s.n ? `${money(s.min)} – ${money(s.max)}` : '–'}</td>
        <td>${s.n ? rangeBar(s.min, s.max, gMin, gMax) : ''}</td>
        <td class="num">${money(s.avg)}</td>
        <td class="num">${surgeTag(s.peakSurge)}</td>
        <td>${x.priciestLabel}</td><td>${x.cheapestLabel}</td></tr>`).join('')}</tbody></table>`;
    return;
  }

  const j = journeys[0];
  $('#details-title').textContent = j.name;
  const s = summarize(rows);
  const x = slotExtremes(rows);
  const withDist = [...rows].reverse().find((r) => r.q.distanceKm);
  const dist = withDist ? `${withDist.q.distanceKm.toFixed(1)} km` : `~${haversineKm(j.pickup, j.dropoff).toFixed(1)} km straight line`;
  const dur = withDist?.q.durationMin ? ` · ${Math.round(withDist.q.durationMin)} min` : '';

  const byDate = new Map();
  rows.forEach((r) => { if (!byDate.has(r.p.date)) byDate.set(r.p.date, []); byDate.get(r.p.date).push(r); });
  const days = [...byDate.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([date, rs]) => ({ date, s: summarize(rs) }));

  el.innerHTML = `<div class="details-grid">
    <div class="card">
      <div class="addr"><span class="dot"></span><div><div class="small muted">Pickup</div>${esc(j.pickup.address)}</div>
        <span class="line"></span><span></span>
        <span class="dot sq"></span><div><div class="small muted">Drop-off</div>${esc(j.dropoff.address)}</div></div>
      <div class="small muted">${dist}${dur}</div>
      <div class="kpis">
        <div class="kpi"><div class="v">${money(s.min)}</div><div class="l">Lowest quote</div></div>
        <div class="kpi"><div class="v">${money(s.max)}</div><div class="l">Highest quote</div></div>
        <div class="kpi"><div class="v">${money(s.avg)}</div><div class="l">Average (mid)</div></div>
        <div class="kpi"><div class="v">${surgeFmt(s.peakSurge)}</div><div class="l">Peak surge</div></div>
        <div class="kpi"><div class="v small">${x.cheapestLabel}</div><div class="l">Cheapest slot</div></div>
        <div class="kpi"><div class="v small">${x.priciestLabel}</div><div class="l">Priciest slot</div></div>
      </div>
      <div class="small muted" style="margin-top:8px">${s.n} quotes in range</div>
    </div>
    <div>${days.length ? `<table>
      <thead><tr><th>Date</th><th class="num">Quotes</th><th class="num">Price range</th><th></th><th class="num">Average</th><th class="num">Peak surge</th><th>Priciest at</th><th>Cheapest at</th></tr></thead>
      <tbody>${days.map(({ date, s: d }) => `<tr>
        <td>${fmtDate(date)}</td><td class="num">${d.n}</td>
        <td class="num">${money(d.min)} – ${money(d.max)}</td>
        <td>${rangeBar(d.min, d.max, s.min, s.max)}</td>
        <td class="num">${money(d.avg)}</td>
        <td class="num">${surgeTag(d.peakSurge)}</td>
        <td>${d.peakRow ? bucketLabel(d.peakRow.b) : '–'}</td>
        <td>${d.minRow ? bucketLabel(d.minRow.b) : '–'}</td></tr>`).join('')}</tbody></table>`
      : `<div class="empty"><div><p>No quotes for this journey in the selected range.</p>
         <p><button class="primary" data-act="quote">Record a quote</button> <button data-act="sync">Sync from collector</button></p></div></div>`}
    </div></div>`;
}

/* ------------------------------------------------------------------ bottom half: charts */

const isDark = () => getComputedStyle(document.documentElement).colorScheme.includes('dark');
const metricLabel = () => ({ mid: 'Avg price (mid)', high: 'Avg high estimate', low: 'Avg low estimate', surge: 'Avg surge' }[ui.metric]);
const fmtMetric = (v) => (ui.metric === 'surge' ? surgeFmt(v) : money(v));

function niceTicks(min, max, count = 5) {
  if (min === max) { min -= 1; max += 1; }
  const step0 = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || step0;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toFixed(10));
  return { lo, hi, ticks };
}

function chartSize() {
  const el = $('#chart');
  const r = el.getBoundingClientRect();
  return { W: Math.max(320, Math.floor(r.width)), H: Math.max(200, Math.floor(r.height)) };
}

function renderChart(rows) {
  const chart = $('#chart');
  const legend = $('#legend');
  hideTip();
  if (!rows.length) {
    chart.innerHTML = `<div class="empty"><p>No quotes in this view yet. Charts appear once quotes are recorded or synced.</p></div>`;
    legend.innerHTML = '';
    return;
  }
  if (ui.chart === 'heatmap') renderHeatmap(rows);
  else if (ui.chart === 'timeline') renderTimeline(rows);
  else renderProfile(rows);
  if (rows.some((r) => r.q.source === 'demo')) legend.insertAdjacentHTML('beforeend', '<span class="muted">· Includes simulated demo data</span>');
}

/* Heatmap: weekday × time bucket. */
function renderHeatmap(rows) {
  const { W, H } = chartSize();
  const nb = bucketsPerDay();
  const multi = ui.journeyId === 'all' && selectedJourneys().length > 1;
  const indexMode = multi && ui.metric !== 'surge';

  // In "all journeys" mode, prices of different routes aren't comparable, so index each quote to its journey's average.
  const jMean = new Map();
  if (indexMode) {
    const acc = new Map();
    rows.forEach((r) => { const a = acc.get(r.q.journeyId) || [0, 0]; a[0] += metricOf(r, ui.metric); a[1]++; acc.set(r.q.journeyId, a); });
    acc.forEach((a, k) => jMean.set(k, a[0] / a[1]));
  }
  const cells = Array.from({ length: 7 }, () => Array.from({ length: nb }, () => ({ sum: 0, n: 0, min: Infinity, max: -Infinity, surge: 0 })));
  for (const r of rows) {
    let v = metricOf(r, ui.metric);
    if (indexMode) v = v / jMean.get(r.q.journeyId);
    const c = cells[r.p.dow][r.b];
    c.sum += v; c.n++;
    c.min = Math.min(c.min, r.q.low);
    c.max = Math.max(c.max, r.q.high ?? r.q.low);
    c.surge = Math.max(c.surge, r.q.surge ?? 1);
  }
  let vmin = Infinity, vmax = -Infinity;
  cells.flat().forEach((c) => { if (c.n) { c.avg = c.sum / c.n; vmin = Math.min(vmin, c.avg); vmax = Math.max(vmax, c.avg); } });

  const fmtV = (v) => (indexMode ? `${Math.round(v * 100)}%` : fmtMetric(v));
  const m = { l: 40, r: 8, t: 6, b: 22 };
  const cw = (W - m.l - m.r) / nb, ch = (H - m.t - m.b) / 7;
  const gap = cw > 6 ? 2 : 1;
  const step = (v) => (vmax === vmin ? 3 : Math.min(6, Math.floor(((v - vmin) / (vmax - vmin)) * 7)));
  const dark = isDark();
  const textOn = (s) => (dark ? (s >= 4 ? '#111' : '#fff') : (s >= 4 ? '#fff' : '#191919'));
  const showText = cw >= 40 && ch >= 18;

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Heatmap of ${esc(metricLabel())} by weekday and time of day">`;
  for (let d = 0; d < 7; d++) {
    svg += `<text x="${m.l - 8}" y="${m.t + d * ch + ch / 2 + 4}" text-anchor="end">${DOW[d]}</text>`;
    for (let b = 0; b < nb; b++) {
      const c = cells[d][b];
      const x = m.l + b * cw, y = m.t + d * ch;
      const s = c.n ? step(c.avg) : -1;
      const fill = c.n ? `var(--seq-${s})` : 'var(--empty)';
      svg += `<rect class="cell" data-d="${d}" data-b="${b}" x="${x + gap / 2}" y="${y + gap / 2}" width="${Math.max(1, cw - gap)}" height="${Math.max(1, ch - gap)}" rx="3" style="fill:${fill}"/>`;
      if (showText && c.n) svg += `<text x="${x + cw / 2}" y="${y + ch / 2 + 4}" text-anchor="middle" style="fill:${textOn(s)};font-size:10px;pointer-events:none">${esc(indexMode ? fmtV(c.avg) : ui.metric === 'surge' ? surgeFmt(c.avg) : moneyShort(c.avg))}</text>`;
    }
  }
  const every = Math.max(1, Math.ceil(44 / cw));
  for (let b = 0; b < nb; b += every) svg += `<text x="${m.l + b * cw + 2}" y="${H - 6}">${bucketLabel(b)}</text>`;
  svg += '</svg>';
  const chart = $('#chart');
  chart.innerHTML = svg;

  chart.querySelector('svg').addEventListener('mousemove', (e) => {
    const t = e.target.closest('rect.cell');
    if (!t) return hideTip();
    const c = cells[t.dataset.d][t.dataset.b];
    const title = `<b>${DOW[t.dataset.d]} ${bucketLabel(+t.dataset.b, true)}</b>`;
    if (!c.n) return showTip(`${title}<div class="muted">No quotes</div>`, e);
    showTip(`${title}
      <div class="tt-row"><span>${indexMode ? 'vs route average' : esc(metricLabel())}</span><b>${esc(fmtV(c.avg))}</b></div>
      ${indexMode ? '' : `<div class="tt-row"><span>Range</span><span>${money(c.min)} – ${money(c.max)}</span></div>`}
      <div class="tt-row"><span>Peak surge</span><span>${surgeFmt(c.surge)}</span></div>
      <div class="tt-row"><span>Quotes</span><span>${c.n}</span></div>`, e);
  });
  chart.querySelector('svg').addEventListener('mouseleave', hideTip);

  const ramp = [0, 1, 2, 3, 4, 5, 6].map((i) => `<i style="background:var(--seq-${i})"></i>`).join('');
  $('#legend').innerHTML = `<span>${esc(indexMode ? `${metricLabel()} as % of each route's average` : metricLabel())}</span>
    <span>${esc(fmtV(vmin))}<span class="ramp">${ramp}</span>${esc(fmtV(vmax))}</span>
    <span class="muted"><span class="sw" style="background:var(--empty);border:1px solid var(--border)"></span>no quotes</span>`;
}

/* Generic line chart with optional band and crosshair tooltip. */
function renderLines({ series, xMin, xMax, xTicks, xFmt, xTipFmt, yFmt, breakGap, ariaLabel }) {
  const { W, H } = chartSize();
  const m = { l: 64, r: 16, t: 10, b: 26 };
  let ymin = Infinity, ymax = -Infinity;
  series.forEach((s) => s.points.forEach((p) => {
    ymin = Math.min(ymin, p.y, p.band ? p.band[0] : p.y);
    ymax = Math.max(ymax, p.y, p.band ? p.band[1] : p.y);
  }));
  if (ui.metric === 'surge') ymin = Math.min(ymin, 1);
  const yt = niceTicks(ymin, ymax, Math.max(3, Math.floor((H - m.t - m.b) / 50)));
  const sx = (x) => m.l + ((x - xMin) / (xMax - xMin || 1)) * (W - m.l - m.r);
  const sy = (y) => H - m.b - ((y - yt.lo) / (yt.hi - yt.lo || 1)) * (H - m.t - m.b);

  const segments = (pts) => {
    const segs = [];
    let cur = [];
    pts.forEach((p, i) => {
      if (i && breakGap && p.x - pts[i - 1].x > breakGap) { segs.push(cur); cur = []; }
      cur.push(p);
    });
    if (cur.length) segs.push(cur);
    return segs;
  };

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}"><g class="grid">`;
  yt.ticks.forEach((t) => { svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${sy(t)}" y2="${sy(t)}"/>`; });
  svg += '</g>';
  yt.ticks.forEach((t) => { svg += `<text x="${m.l - 8}" y="${sy(t) + 4}" text-anchor="end">${esc(yFmt(t))}</text>`; });
  xTicks.forEach((t) => { svg += `<text x="${sx(t)}" y="${H - 8}" text-anchor="middle">${esc(xFmt(t))}</text>`; });

  for (const s of series) {
    for (const seg of segments(s.points)) {
      if (s.band) {
        const top = seg.map((p) => `${sx(p.x)},${sy(p.band[1])}`).join(' ');
        const bot = seg.slice().reverse().map((p) => `${sx(p.x)},${sy(p.band[0])}`).join(' ');
        svg += `<polygon points="${top} ${bot}" style="fill:${s.color}" opacity="0.18"/>`;
      }
      if (seg.length === 1) svg += `<circle cx="${sx(seg[0].x)}" cy="${sy(seg[0].y)}" r="3" style="fill:${s.color}"/>`;
      else svg += `<polyline points="${seg.map((p) => `${sx(p.x)},${sy(p.y)}`).join(' ')}" style="fill:none;stroke:${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    }
  }
  svg += `<g id="xhair" style="display:none"><line y1="${m.t}" y2="${H - m.b}" style="stroke:var(--text-secondary)" stroke-dasharray="3 3"/>${series.map((s, i) => `<circle data-i="${i}" r="4" style="fill:${s.color};stroke:var(--surface-1)" stroke-width="2"/>`).join('')}</g>`;
  svg += `<rect x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}" fill="transparent" id="hit"/></svg>`;

  const chart = $('#chart');
  chart.innerHTML = svg;
  const svgEl = chart.querySelector('svg');
  const xhair = svgEl.querySelector('#xhair');
  const allX = [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))].sort((a, b) => a - b);

  svgEl.querySelector('#hit').addEventListener('mousemove', (e) => {
    const rect = svgEl.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const xv = xMin + ((px - m.l) / (W - m.l - m.r)) * (xMax - xMin);
    let best = allX[0];
    for (const x of allX) if (Math.abs(x - xv) < Math.abs(best - xv)) best = x;
    xhair.style.display = '';
    xhair.querySelector('line').setAttribute('x1', sx(best));
    xhair.querySelector('line').setAttribute('x2', sx(best));
    let html = `<b>${esc(xTipFmt(best))}</b>`;
    series.forEach((s, i) => {
      const p = s.points.find((pp) => pp.x === best);
      const c = xhair.querySelector(`circle[data-i="${i}"]`);
      if (!p) { c.style.display = 'none'; return; }
      c.style.display = '';
      c.setAttribute('cx', sx(best)); c.setAttribute('cy', sy(p.y));
      html += `<div class="tt-row"><span><span class="sw" style="display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;background:${s.color}"></span>${esc(s.name)}</span><b>${esc(yFmt(p.y))}</b></div>`;
      if (p.band) html += `<div class="tt-row muted"><span>range</span><span>${esc(yFmt(p.band[0]))} – ${esc(yFmt(p.band[1]))}</span></div>`;
      if (p.n) html += `<div class="tt-row muted"><span>quotes</span><span>${p.n}${p.surge ? ` · surge ${surgeFmt(p.surge)}` : ''}</span></div>`;
    });
    showTip(html, e);
  });
  svgEl.querySelector('#hit').addEventListener('mouseleave', () => { xhair.style.display = 'none'; hideTip(); });

  $('#legend').innerHTML = series.length > 1
    ? series.map((s) => `<span><span class="sw" style="background:${s.color}"></span>${esc(s.name)}</span>`).join('')
    : `<span>${esc(series[0]?.legend || series[0]?.name || '')}</span>`;
}

function aggregate(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    const a = m.get(k) || { x: k, sum: 0, lo: 0, hi: 0, n: 0, surge: 0 };
    a.sum += metricOf(r, ui.metric);
    a.lo += r.q.low;
    a.hi += r.q.high ?? r.q.low;
    a.surge = Math.max(a.surge, r.q.surge ?? 1);
    a.n++;
    m.set(k, a);
  }
  return [...m.values()].sort((a, b) => a.x - b.x).map((a) => ({
    x: a.x, y: a.sum / a.n, n: a.n, surge: a.surge,
    band: ui.metric === 'surge' ? null : [a.lo / a.n, a.hi / a.n],
  }));
}

function seriesByJourney(rows, keyFn) {
  const js = selectedJourneys();
  if (ui.journeyId !== 'all' || js.length === 1) {
    const pts = aggregate(rows, keyFn);
    return [{ name: metricLabel(), legend: `${js[0]?.name ?? ''}: ${metricLabel()}${ui.metric === 'surge' ? '' : ' (shaded band = avg low–high estimate)'}`, color: 'var(--series-1)', points: pts, band: ui.metric !== 'surge' }];
  }
  return js.slice(0, MAX_SERIES).map((j) => ({
    name: j.name,
    color: journeyColor(j.id),
    points: aggregate(rows.filter((r) => r.q.journeyId === j.id), keyFn).map((p) => ({ ...p, band: null })),
  })).filter((s) => s.points.length);
}

function renderTimeline(rows) {
  const tz = currentRegion().timezone;
  const bms = bucketMinutes() * 60000;
  const series = seriesByJourney(rows, (r) => Math.floor(r.q.ts / bms) * bms);
  const xMin = Math.min(...series.flatMap((s) => s.points.map((p) => p.x)));
  const xMax = Math.max(...series.flatMap((s) => s.points.map((p) => p.x)));
  const spanDays = (xMax - xMin) / 864e5;
  const { W } = chartSize();
  const nTicks = Math.max(2, Math.floor(W / 110));
  const xTicks = Array.from({ length: nTicks }, (_, i) => xMin + ((xMax - xMin) * i) / (nTicks - 1));
  const dateOpt = { timeZone: tz, day: 'numeric', month: 'short' };
  const timeOpt = { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  renderLines({
    series, xMin, xMax, xTicks,
    xFmt: (t) => new Date(t).toLocaleString(undefined, spanDays < 3 ? { ...dateOpt, ...timeOpt } : { ...dateOpt, weekday: 'short' }),
    xTipFmt: (t) => new Date(t).toLocaleString(undefined, { ...dateOpt, weekday: 'short', ...timeOpt }),
    yFmt: fmtMetric,
    breakGap: bms * 3,
    ariaLabel: `${metricLabel()} over time`,
  });
  if (ui.journeyId === 'all' && selectedJourneys().length > MAX_SERIES) $('#legend').insertAdjacentHTML('beforeend', `<span class="muted">Showing the first ${MAX_SERIES} journeys; pick one to see the rest.</span>`);
}

function renderProfile(rows) {
  const nb = bucketsPerDay();
  let series;
  if (ui.journeyId !== 'all' || selectedJourneys().length === 1) {
    const wk = rows.filter((r) => r.p.dow < 5), we = rows.filter((r) => r.p.dow >= 5);
    series = [
      { name: 'Weekdays (Mon–Fri)', color: 'var(--series-1)', points: aggregate(wk, (r) => r.b).map((p) => ({ ...p, band: null })) },
      { name: 'Weekends (Sat–Sun)', color: 'var(--series-2)', points: aggregate(we, (r) => r.b).map((p) => ({ ...p, band: null })) },
    ].filter((s) => s.points.length);
  } else {
    series = seriesByJourney(rows, (r) => r.b);
  }
  const every = Math.max(1, Math.round(nb / 8));
  const xTicks = [];
  for (let b = 0; b < nb; b += every) xTicks.push(b);
  renderLines({
    series, xMin: 0, xMax: nb - 1, xTicks,
    xFmt: (b) => bucketLabel(b),
    xTipFmt: (b) => bucketLabel(b, true),
    yFmt: fmtMetric,
    breakGap: 0,
    ariaLabel: `${metricLabel()} by time of day`,
  });
}

/* ------------------------------------------------------------------ tooltip / toast */

function showTip(html, e) {
  const t = $('#tooltip');
  t.innerHTML = html;
  t.hidden = false;
  const pad = 14;
  const { innerWidth: vw, innerHeight: vh } = window;
  const r = t.getBoundingClientRect();
  let x = e.clientX + pad, y = e.clientY + pad;
  if (x + r.width > vw - 8) x = e.clientX - r.width - pad;
  if (y + r.height > vh - 8) y = e.clientY - r.height - pad;
  t.style.left = x + 'px';
  t.style.top = y + 'px';
}
function hideTip() { $('#tooltip').hidden = true; }

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

/* ------------------------------------------------------------------ render */

let lastRows = [];
function render() {
  ensureSelection();
  saveUi();
  renderFilters();
  lastRows = rowsInView();
  renderDetails(lastRows);
  renderChart(lastRows);
}

/* ------------------------------------------------------------------ data import / merge */

function normalizeQuote(raw) {
  const ts = typeof raw.ts === 'number' ? raw.ts : Date.parse(raw.ts ?? raw.time ?? raw.timestamp);
  const low = Number(raw.low ?? raw.low_estimate ?? raw.price);
  if (!raw.journeyId || !isFinite(ts) || !isFinite(low)) return null;
  const highN = Number(raw.high ?? raw.high_estimate);
  const q = {
    id: raw.id || `${raw.journeyId}|${raw.product}|${ts}`,
    journeyId: String(raw.journeyId),
    product: String(raw.product || 'Unknown'),
    ts,
    low,
    high: isFinite(highN) && raw.high !== '' && raw.high != null ? highN : null,
    surge: isFinite(Number(raw.surge)) && raw.surge !== '' && raw.surge != null ? Number(raw.surge) : 1,
    source: raw.source || 'import',
  };
  if (raw.currency) q.currency = raw.currency;
  if (isFinite(Number(raw.distanceKm)) && raw.distanceKm != null) q.distanceKm = Number(raw.distanceKm);
  if (isFinite(Number(raw.durationMin)) && raw.durationMin != null) q.durationMin = Number(raw.durationMin);
  return q;
}

function mergeQuotes(list) {
  const byId = new Map(state.quotes.map((q) => [q.id, q]));
  let added = 0;
  for (const raw of list) {
    const q = normalizeQuote(raw);
    if (!q) continue;
    if (!byId.has(q.id)) added++;
    byId.set(q.id, q);
  }
  state.quotes = [...byId.values()];
  save();
  return added;
}

function mergeConfig(cfg) {
  const upsert = (arr, items) => {
    const m = new Map(arr.map((x) => [x.id, x]));
    (items || []).forEach((x) => x && x.id && m.set(x.id, x));
    return [...m.values()];
  };
  state.regions = upsert(state.regions, cfg.regions);
  state.journeys = upsert(state.journeys, cfg.journeys);
  if (cfg.settings) state.settings = { ...state.settings, ...cfg.settings };
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  const keys = head.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i]?.trim()])));
}

async function syncFromUrl(silent = false) {
  const url = state.settings.dataUrl;
  if (!url) { if (!silent) toast('Set a collector data URL in Manage → Settings first.'); return; }
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.regions || data.journeys) mergeConfig(data);
    const added = mergeQuotes(Array.isArray(data) ? data : data.quotes || []);
    save();
    render();
    if (!silent || added) toast(`Synced: ${added} new quote${added === 1 ? '' : 's'}`);
  } catch (e) {
    if (!silent) toast(`Sync failed (${e.message}). Check the data URL.`);
  }
}

function download(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ------------------------------------------------------------------ demo data */

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function loadDemo() {
  const regions = [
    { id: 'demo-lon', name: 'London (demo)', currency: 'GBP', timezone: 'Europe/London', base: 3.0, perKm: 1.35 },
    { id: 'demo-nyc', name: 'New York (demo)', currency: 'USD', timezone: 'America/New_York', base: 6.0, perKm: 2.4 },
  ];
  const J = (id, regionId, name, pa, plat, plng, da, dlat, dlng) => ({ id, regionId, name, pickup: { address: pa, lat: plat, lng: plng }, dropoff: { address: da, lat: dlat, lng: dlng } });
  const journeys = [
    J('demo-lon-1', 'demo-lon', 'Kings Cross → Heathrow T5', "King's Cross Station, London N1 9AL", 51.5308, -0.1238, 'Heathrow Terminal 5, Hounslow TW6 2GA', 51.4723, -0.4878),
    J('demo-lon-2', 'demo-lon', 'Canary Wharf → Soho', 'Canary Wharf, London E14 5AB', 51.5054, -0.0235, 'Soho Square, London W1D 3QP', 51.5155, -0.1320),
    J('demo-lon-3', 'demo-lon', 'Shoreditch → Clapham', 'Shoreditch High Street, London E1 6JE', 51.5233, -0.0754, 'Clapham Common, London SW4 9DE', 51.4618, -0.1385),
    J('demo-lon-4', 'demo-lon', 'Paddington → O2 Arena', 'Paddington Station, London W2 1HB', 51.5154, -0.1755, 'The O2, Peninsula Square, London SE10 0DX', 51.5030, 0.0032),
    J('demo-nyc-1', 'demo-nyc', 'Midtown → JFK T4', 'Grand Central Terminal, New York, NY 10017', 40.7527, -73.9772, 'JFK Terminal 4, Queens, NY 11430', 40.6441, -73.7823),
    J('demo-nyc-2', 'demo-nyc', 'Williamsburg → FiDi', 'Bedford Ave, Brooklyn, NY 11211', 40.7176, -73.9575, 'Wall St, New York, NY 10005', 40.7069, -74.0113),
    J('demo-nyc-3', 'demo-nyc', 'Upper West Side → LGA', 'W 72nd St, New York, NY 10023', 40.7781, -73.9819, 'LaGuardia Terminal B, Queens, NY 11371', 40.7740, -73.8718),
  ];
  const products = [['UberX', 1], ['Comfort', 1.28], ['UberXL', 1.62]];
  const rnd = mulberry32(42);
  const bm = bucketMinutes();
  const step = bm * 60000;
  const now = Math.floor(Date.now() / step) * step;
  const start = now - 21 * 864e5;
  const quotes = [];
  for (const j of journeys) {
    const r = regions.find((x) => x.id === j.regionId);
    const km = haversineKm(j.pickup, j.dropoff) * 1.35;
    const durationMin = km * 2.6 + 6;
    const airport = /Heathrow|JFK|LGA/.test(j.name);
    for (let ts = start; ts <= now; ts += step) {
      const p = parts(ts, r.timezone);
      const h = p.minutes / 60, wd = p.dow < 5;
      let surge = 1;
      if (wd && h >= 7 && h < 9.5) surge += 0.35 + rnd() * 0.45;
      if (wd && h >= 16.5 && h < 19.5) surge += 0.45 + rnd() * 0.6;
      if ((p.dow === 4 || p.dow === 5) && (h >= 22 || h < 1)) surge += 0.6 + rnd() * 0.8;
      if ((p.dow === 5 || p.dow === 6) && h >= 0 && h < 3) surge += 0.5 + rnd() * 0.7;
      if (airport && h >= 5 && h < 7) surge += 0.25 + rnd() * 0.3;
      if (rnd() < 0.03) surge += 0.4 + rnd() * 0.9; // random event / weather
      surge = Math.round(Math.max(1, surge + (rnd() - 0.5) * 0.1) * 10) / 10;
      for (const [prod, mult] of products) {
        const price = (r.base + r.perKm * km) * mult * surge * (0.95 + rnd() * 0.1);
        quotes.push({
          id: `${j.id}|${prod}|${ts}`, journeyId: j.id, product: prod, ts,
          low: Math.round(price * 0.9), high: Math.round(price * 1.12), surge,
          currency: r.currency, distanceKm: +km.toFixed(1), durationMin: Math.round(durationMin), source: 'demo',
        });
      }
    }
  }
  mergeConfig({ regions: regions.map(({ base, perKm, ...x }) => x), journeys });
  state.quotes = state.quotes.filter((q) => !q.journeyId.startsWith('demo-')).concat(quotes);
  save();
  ui.regionId = 'demo-lon';
  ui.journeyId = 'all';
  ui.product = 'UberX';
  ui.from = localDateStr(new Date(Date.now() - 13 * 864e5));
  ui.to = localDateStr();
  render();
  toast(`Loaded ${quotes.length.toLocaleString()} simulated quotes`);
}

/* ------------------------------------------------------------------ manage dialog */

let mRegionId = null;

function openManage(tab = 'regions') {
  mRegionId = ui.regionId ?? state.regions[0]?.id ?? null;
  switchMTab(tab);
  renderManage();
  resetRegionForm(currentRegionFor(mRegionId));
  resetJourneyForm();
  $('#dlg-manage').showModal();
}
const currentRegionFor = (id) => state.regions.find((r) => r.id === id);

function switchMTab(tab) {
  $$('.dlg-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.mtab === tab));
  $('#m-regions').hidden = tab !== 'regions';
  $('#m-settings').hidden = tab !== 'settings';
  if (tab === 'settings') fillSettings();
}

function renderManage() {
  $('#region-list').innerHTML = state.regions.length
    ? state.regions.map((r) => `<li data-region="${esc(r.id)}" class="${r.id === mRegionId ? 'active' : ''}">
        <div class="grow">${esc(r.name)}<small>${esc(r.timezone)} · ${esc(r.currency)} · ${regionJourneys(r.id).length} journeys</small></div>
        <button class="icon" data-del-region="${esc(r.id)}" title="Delete region" aria-label="Delete ${esc(r.name)}">🗑</button></li>`).join('')
    : '<li class="empty-li">No regions yet. Add one below.</li>';
  const reg = currentRegionFor(mRegionId);
  $('#j-region-name').textContent = reg?.name ?? '—';
  $('#journey-form').querySelectorAll('input,button').forEach((x) => (x.disabled = !reg));
  const js = reg ? regionJourneys(reg.id) : [];
  $('#journey-list').innerHTML = !reg ? '<li class="empty-li">Select or create a region first.</li>'
    : js.length ? js.map((j) => `<li data-journey-edit="${esc(j.id)}">
        <div class="grow">${esc(j.name)}<small>${esc(j.pickup.address)} → ${esc(j.dropoff.address)}</small></div>
        <button class="icon" data-del-journey="${esc(j.id)}" title="Delete journey" aria-label="Delete ${esc(j.name)}">🗑</button></li>`).join('')
    : '<li class="empty-li">No journeys yet. Add one below.</li>';
}

function resetRegionForm(r) {
  const f = $('#region-form');
  f.id.value = r?.id ?? '';
  f.name.value = r?.name ?? '';
  f.currency.value = r?.currency ?? 'GBP';
  f.timezone.value = r?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function resetJourneyForm(j) {
  const f = $('#journey-form');
  f.id.value = j?.id ?? '';
  f.name.value = j?.name ?? '';
  f.pAddr.value = j?.pickup.address ?? '';
  f.pLat.value = j?.pickup.lat ?? '';
  f.pLng.value = j?.pickup.lng ?? '';
  f.dAddr.value = j?.dropoff.address ?? '';
  f.dLat.value = j?.dropoff.lat ?? '';
  f.dLng.value = j?.dropoff.lng ?? '';
}

function fillSettings() {
  const f = $('#settings-form');
  f.bucketMinutes.value = String(state.settings.bucketMinutes);
  f.products.value = state.settings.products.join(', ');
  f.dataUrl.value = state.settings.dataUrl;
  f.autoSync.checked = !!state.settings.autoSync;
  $('#data-stats').textContent = `${state.regions.length} regions · ${state.journeys.length} journeys · ${state.quotes.length.toLocaleString()} quotes stored in this browser`;
}

async function geocode(which) {
  const f = $('#journey-form');
  const q = f[which + 'Addr'].value.trim();
  if (!q) return toast('Type an address first');
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`, { headers: { Accept: 'application/json' } });
    const [hit] = await res.json();
    if (!hit) return toast('Address not found. Enter lat/lng manually.');
    f[which + 'Lat'].value = (+hit.lat).toFixed(6);
    f[which + 'Lng'].value = (+hit.lon).toFixed(6);
    toast(`Found: ${hit.display_name.slice(0, 80)}`);
  } catch {
    toast('Lookup failed. Enter lat/lng manually.');
  }
}

/* ------------------------------------------------------------------ quote dialog */

function openQuote() {
  if (!state.journeys.length) { toast('Add a journey first'); return openManage(); }
  const f = $('#quote-form');
  f.journeyId.innerHTML = state.regions.map((r) => `<optgroup label="${esc(r.name)}">${regionJourneys(r.id).map((j) => `<option value="${esc(j.id)}">${esc(j.name)}</option>`).join('')}</optgroup>`).join('');
  f.journeyId.value = ui.journeyId !== 'all' ? ui.journeyId : regionJourneys()[0]?.id ?? state.journeys[0].id;
  $('#product-list').innerHTML = productOptions().map((p) => `<option value="${esc(p)}">`).join('');
  f.product.value = ui.product !== '__all' ? ui.product : state.settings.products[0] ?? '';
  const d = new Date();
  d.setSeconds(0, 0);
  f.ts.value = `${localDateStr(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  f.low.value = ''; f.high.value = ''; f.surge.value = '1';
  $('#dlg-quote').showModal();
  f.low.focus();
}

/* ------------------------------------------------------------------ events */

function wire() {
  $('#f-region').addEventListener('change', (e) => { ui.regionId = e.target.value; ui.journeyId = 'all'; render(); });
  $('#f-journey').addEventListener('change', (e) => { ui.journeyId = e.target.value; render(); });
  $('#f-product').addEventListener('change', (e) => { ui.product = e.target.value; render(); });
  $('#f-from').addEventListener('change', (e) => { ui.from = e.target.value || ''; render(); });
  $('#f-to').addEventListener('change', (e) => { ui.to = e.target.value || ''; render(); });
  $('#f-metric').addEventListener('change', (e) => { ui.metric = e.target.value; render(); });
  $$('.quick-range button').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.range === 'all') { ui.from = ''; ui.to = ''; }
    else { ui.to = localDateStr(); ui.from = localDateStr(new Date(Date.now() - (+b.dataset.range - 1) * 864e5)); }
    render();
  }));
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => { ui.chart = b.dataset.chart; render(); }));

  $('#details').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-journey]');
    if (tr) { ui.journeyId = tr.dataset.journey; render(); return; }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'manage') openManage();
    if (act === 'demo') loadDemo();
    if (act === 'quote') openQuote();
    if (act === 'sync') syncFromUrl();
  });

  $('#btn-manage').addEventListener('click', () => openManage());
  $('#btn-quote').addEventListener('click', openQuote);
  $('#btn-sync').addEventListener('click', () => syncFromUrl());
  $('#btn-theme').addEventListener('click', () => {
    const next = isDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('ride-price-tracker:theme', next);
    render();
  });

  $$('.dlg-tabs button').forEach((b) => b.addEventListener('click', () => switchMTab(b.dataset.mtab)));

  $('#region-list').addEventListener('click', (e) => {
    const del = e.target.closest('[data-del-region]');
    if (del) {
      const r = currentRegionFor(del.dataset.delRegion);
      const jIds = new Set(regionJourneys(r.id).map((j) => j.id));
      const nq = state.quotes.filter((q) => jIds.has(q.journeyId)).length;
      if (!confirm(`Delete region "${r.name}", its ${jIds.size} journeys and ${nq} quotes?`)) return;
      state.regions = state.regions.filter((x) => x.id !== r.id);
      state.journeys = state.journeys.filter((j) => !jIds.has(j.id));
      state.quotes = state.quotes.filter((q) => !jIds.has(q.journeyId));
      save();
      mRegionId = state.regions[0]?.id ?? null;
      resetRegionForm(currentRegionFor(mRegionId));
      renderManage(); render();
      return;
    }
    const li = e.target.closest('[data-region]');
    if (li) { mRegionId = li.dataset.region; resetRegionForm(currentRegionFor(mRegionId)); resetJourneyForm(); renderManage(); }
  });
  $('#region-new').addEventListener('click', () => { resetRegionForm(null); $('#region-form').name.focus(); });
  $('#region-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const tz = f.timezone.value.trim();
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { return toast(`Unknown time zone "${tz}"`); }
    const r = { id: f.id.value || uid(), name: f.name.value.trim(), currency: f.currency.value.trim().toUpperCase(), timezone: tz };
    const i = state.regions.findIndex((x) => x.id === r.id);
    if (i >= 0) state.regions[i] = r; else state.regions.push(r);
    save();
    mRegionId = r.id;
    if (!ui.regionId) ui.regionId = r.id;
    resetRegionForm(r);
    renderManage(); render();
    toast('Region saved');
  });

  $('#journey-list').addEventListener('click', (e) => {
    const del = e.target.closest('[data-del-journey]');
    if (del) {
      const j = state.journeys.find((x) => x.id === del.dataset.delJourney);
      const nq = state.quotes.filter((q) => q.journeyId === j.id).length;
      if (!confirm(`Delete journey "${j.name}" and its ${nq} quotes?`)) return;
      state.journeys = state.journeys.filter((x) => x.id !== j.id);
      state.quotes = state.quotes.filter((q) => q.journeyId !== j.id);
      save(); renderManage(); render();
      return;
    }
    const li = e.target.closest('[data-journey-edit]');
    if (li) resetJourneyForm(state.journeys.find((x) => x.id === li.dataset.journeyEdit));
  });
  $('#journey-new').addEventListener('click', () => { resetJourneyForm(null); $('#journey-form').name.focus(); });
  $$('[data-geocode]').forEach((b) => b.addEventListener('click', () => geocode(b.dataset.geocode)));
  $('#journey-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    if (!mRegionId) return toast('Select a region first');
    const j = {
      id: f.id.value || uid(),
      regionId: state.journeys.find((x) => x.id === f.id.value)?.regionId ?? mRegionId,
      name: f.name.value.trim(),
      pickup: { address: f.pAddr.value.trim(), lat: +f.pLat.value, lng: +f.pLng.value },
      dropoff: { address: f.dAddr.value.trim(), lat: +f.dLat.value, lng: +f.dLng.value },
    };
    const i = state.journeys.findIndex((x) => x.id === j.id);
    if (i >= 0) state.journeys[i] = j; else state.journeys.push(j);
    save();
    resetJourneyForm(null);
    renderManage(); render();
    toast('Journey saved');
  });

  $('#settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    state.settings.bucketMinutes = +f.bucketMinutes.value;
    state.settings.products = f.products.value.split(',').map((s) => s.trim()).filter(Boolean);
    state.settings.dataUrl = f.dataUrl.value.trim();
    state.settings.autoSync = f.autoSync.checked;
    save(); render();
    toast('Settings saved');
  });
  $('#btn-export-config').addEventListener('click', () => download('tracker-config.json', { regions: state.regions, journeys: state.journeys, settings: state.settings }));
  $('#btn-export-all').addEventListener('click', () => download(`tracker-export-${localDateStr()}.json`, state));
  $('#btn-demo').addEventListener('click', () => { loadDemo(); $('#dlg-manage').close(); });
  $('#btn-clear-quotes').addEventListener('click', () => {
    if (!confirm(`Delete all ${state.quotes.length} quotes? Regions and journeys are kept.`)) return;
    state.quotes = []; save(); fillSettings(); render();
  });
  $('#file-import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      let added;
      if (file.name.endsWith('.csv')) {
        const rows = parseCsv(text).map((r) => {
          if (!r.journeyId && r.journey) r.journeyId = state.journeys.find((j) => j.name === r.journey)?.id;
          return r;
        });
        added = mergeQuotes(rows);
      } else {
        const data = JSON.parse(text);
        if (!Array.isArray(data)) mergeConfig(data);
        added = mergeQuotes(Array.isArray(data) ? data : data.quotes || []);
      }
      save(); fillSettings(); renderManage(); render();
      toast(`Imported ${added} new quotes`);
    } catch (err) {
      toast(`Import failed: ${err.message}`);
    }
  });

  $('#quote-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const j = state.journeys.find((x) => x.id === f.journeyId.value);
    const region = currentRegionFor(j?.regionId);
    mergeQuotes([{
      id: uid(), journeyId: f.journeyId.value, product: f.product.value.trim(), ts: new Date(f.ts.value).getTime(),
      low: f.low.value, high: f.high.value === '' ? null : f.high.value, surge: f.surge.value || 1,
      currency: region?.currency, source: 'manual',
    }]);
    $('#dlg-quote').close();
    render();
    toast('Quote saved');
  });

  new ResizeObserver(() => renderChart(lastRows)).observe($('#chart'));
}

/* ------------------------------------------------------------------ boot */

(function boot() {
  const theme = localStorage.getItem('ride-price-tracker:theme');
  if (theme) document.documentElement.dataset.theme = theme;
  $('#tz-list').innerHTML = (Intl.supportedValuesOf?.('timeZone') ?? ['UTC', 'Europe/London', 'America/New_York']).map((t) => `<option value="${t}">`).join('');
  wire();
  render();
  if (state.settings.autoSync) syncFromUrl(true);
})();
