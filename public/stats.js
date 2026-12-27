/* דף הסטטיסטיקות — מושך את /api/stats וצובר בלקוח (שורה לכל תור, ראו lib/stats.js). */
(() => {
'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svg = (tag, attrs) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

// צבע לפי ישות ולא לפי דירוג: הספק קובע את הסלוט
const PROV = ['claude', 'codex', 'cursor', 'local', 'omniroute', 'router', 'antigravity'];
const PNAME = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', cursor: 'Cursor', local: 'מקומי', omniroute: 'OmniRoute', router: 'Router' };

function normProv(p) {
  if (!p) return 'claude';
  if (p.startsWith('claude') || p.startsWith('anthropic')) return 'claude';
  if (p.startsWith('codex') || p.startsWith('openai') || p.startsWith('gpt')) return 'codex';
  if (p.startsWith('cursor')) return 'cursor';
  if (p.startsWith('local') || p.startsWith('qwen')) return 'local';
  if (p.startsWith('omniroute')) return 'omniroute';
  if (p.startsWith('router')) return 'router';
  if (p.startsWith('antigravity') || p.startsWith('gemini')) return 'antigravity';
  return p;
}

const pName = (p) => PNAME[normProv(p)] || p;
const pColor = (p) => {
  const np = normProv(p);
  return PROV.includes(np) ? `var(--s${PROV.indexOf(np) + 1})` : 'var(--text-faint)';
};

const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const DAYS_HE = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];

const nf = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const fmtN = (n) => (n < 1000 ? String(Math.round(n)) : nf.format(n));
const fmtUsd = (n) => (n > 0 && n < 0.01 ? '<$0.01' : '$' + (n >= 100 ? Math.round(n) : n.toFixed(2)));
const fmtDur = (ms) => (ms < 60000 ? Math.round(ms / 1000) + ' \u200Eשנ׳' : (ms / 60000).toFixed(1) + ' \u200Eדק׳');
const fmtPct = (x) => Math.round(x * 100) + '%';
const M = {
  tokens: { label: 'טוקנים', fmt: fmtN },
  cost: { label: 'עלות', fmt: fmtUsd },
  turns: { label: 'תורות', fmt: fmtN },
};
const dayKey = (t) => new Date(t).toLocaleDateString('sv');
const dayLabel = (k) => `${+k.slice(8)}.${+k.slice(5, 7)}`;

let ALL = [], SINCE = 0, range = 30, metric = 'tokens', A = null;

const mk = () => ({ tokens: 0, cost: 0, est: 0, turns: 0, i: 0, o: 0, cr: 0, cw: 0, dur: 0, durN: 0, err: 0, sess: new Set() });
function acc(o, r) {
  o.i += r.i; o.o += r.o; o.cr += r.cr; o.cw += r.cw;
  o.tokens += r.i + r.o; o.cost += r.u; o.turns += r.n; o.sess.add(r.c);
  if (r.x) o.est += r.u;
  if (!r.g && r.n) { o.durN++; o.dur += r.d; o.err += r.e; }
}

function aggregate() {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const live = ALL.filter((r) => !r.g);
  const start = new Date(range ? today : (live.length ? live[0].t : +today));
  if (range) start.setDate(start.getDate() - (range - 1));
  start.setHours(0, 0, 0, 0);
  const floor = new Date(today); floor.setDate(floor.getDate() - 364);
  if (start < floor) start.setTime(+floor);
  const cut = range ? +start : 0;
  const days = [];
  for (const d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) days.push(dayKey(+d));

  const T = mk(), prov = new Map(), model = new Map(), daily = new Map(), sess = new Map();
  const heat = Array.from({ length: 7 }, () => new Array(24).fill(0));
  for (const r of ALL) {
    if (r.t < cut) continue;
    acc(T, r);
    if (!prov.has(r.p)) prov.set(r.p, mk());
    acc(prov.get(r.p), r);
    const mid = r.m || '(ברירת מחדל)', mkey = r.p + '|' + mid;
    if (!model.has(mkey)) model.set(mkey, { ...mk(), m: mid, p: r.p });
    acc(model.get(mkey), r);
    let s = sess.get(r.c);
    if (!s) sess.set(r.c, s = { n: 0, u: 0, models: new Set() });
    s.n += r.n; s.u += r.u; s.models.add(r.m);
    if (r.g) continue;
    const k = dayKey(r.t);
    if (!daily.has(k)) daily.set(k, { all: mk(), by: {} });
    const d = daily.get(k);
    acc(d.all, r);
    acc(d.by[r.p] || (d.by[r.p] = mk()), r);
    if (r.n) { const dt = new Date(r.t); heat[dt.getDay()][dt.getHours()]++; }
  }
  const provs = [...prov.keys()].sort((a, b) => (PROV.indexOf(normProv(a)) + 99) % 99 - (PROV.indexOf(normProv(b)) + 99) % 99);
  return { days, T, prov, provs, model, daily, sess, heat };
}

// ---------- כלים ----------
const tipEl = $('tip');
function showTip(title, rows, cx, cy) {
  tipEl.textContent = '';
  tipEl.appendChild(el('div', 't-h', title));
  for (const r of rows) {
    const row = el('div', 't-r');
    const k = el('i'); k.style.background = r.color || 'var(--text-faint)';
    row.append(k, el('span', null, r.name), el('b', null, r.val));
    tipEl.appendChild(row);
  }
  tipEl.hidden = false;
  const w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  tipEl.style.left = Math.max(8, Math.min(cx - w / 2, innerWidth - w - 8)) + 'px';
  tipEl.style.top = (cy - h - 10 < 8 ? cy + 18 : cy - h - 10) + 'px';
}
const hideTip = () => { tipEl.hidden = true; };
const empty = (host) => { host.textContent = ''; host.appendChild(el('div', 'empty', 'אין עדיין נתונים בטווח הזה')); };
const niceMax = (x) => { const p = 10 ** Math.floor(Math.log10(x)), n = x / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; };
function countUp(node, to, fmt) {
  if (reduce || !to) { node.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (t) => {
    const p = Math.min(1, (t - t0) / 900);
    node.textContent = fmt(to * (1 - (1 - p) ** 3));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- סימני ספקים ----------
const RAYS = Array.from({ length: 12 }, (_, k) => { const a = k * Math.PI / 6, c = Math.cos(a), n = Math.sin(a); return `M${(12 + 4.2 * c).toFixed(2)} ${(12 + 4.2 * n).toFixed(2)}L${(12 + 9.6 * c).toFixed(2)} ${(12 + 9.6 * n).toFixed(2)}`; }).join('');
const MARKS = {
  claude: `<path d="${RAYS}"/>`,
  codex: [0, 60, 120, 180, 240, 300].map((a) => `<ellipse cx="12" cy="7.9" rx="3" ry="5"${a ? ` transform="rotate(${a} 12 12)"` : ''}/>`).join(''),
  cursor: '<path d="M12 2.6 21 7.8v8.4L12 21.4 3 16.2V7.8z"/><path d="M12 12 21 7.8M12 12v9.4M12 12 3 7.8"/>',
  local: '<rect x="6.6" y="6.6" width="10.8" height="10.8" rx="2"/><rect x="10.2" y="10.2" width="3.6" height="3.6" rx="1"/><path d="M9.6 6.6V3.4M14.4 6.6V3.4M9.6 17.4v3.2M14.4 17.4v3.2M6.6 9.6H3.4M6.6 14.4H3.4M17.4 9.6h3.2M17.4 14.4h3.2"/>',
  omniroute: '<path d="M2.8 7.8h3.9c1.7 0 2.6.8 3.6 2.3l2.2 3.4c1 1.5 1.9 2.3 3.6 2.3h3.1"/><path d="M2.8 16.2h3.9c1.7 0 2.6-.8 3.6-2.3l2.2-3.4c1-1.5 1.9-2.3 3.6-2.3h3.1"/>',
  router: '<circle cx="5.5" cy="6" r="2.2"/><circle cx="5.5" cy="18" r="2.2"/><circle cx="18.5" cy="12" r="2.2"/><path d="M7.7 6h3c3.5 0 3.5 6 5.6 6M7.7 18h3c3.5 0 3.5-6 5.6-6"/>',
  antigravity: '<path d="M12 2.6C12.92 7.58 16.42 11.08 21.4 12 16.42 12.92 12.92 16.42 12 21.4 11.08 16.42 7.58 12.92 2.6 12 7.58 11.08 11.08 7.58 12 2.6Z"/>',
};
const markSvg = (p) => {
  const np = normProv(p);
  const e = svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  e.innerHTML = MARKS[np] || '<circle cx="12" cy="12" r="6"/>';
  return e;
};

// ---------- ספארקליין משודרג עם גרדיאנט שטח והילה זוהרת ----------
let sparkCount = 0;
function spark(vals, color = 'var(--accent)') {
  const W = 130, H = 38, n = vals.length, max = Math.max(...vals, 1e-9);
  const pts = vals.map((v, i) => [n > 1 ? (i / (n - 1)) * W : W / 2, H - 4 - (v / max) * (H - 9)]);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
  const s = svg('svg', { class: 'spark', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const id = 'spk-' + (++sparkCount);
  const defs = svg('defs');
  const g = svg('linearGradient', { id, x1: '0', y1: '0', x2: '0', y2: '1' });
  g.append(svg('stop', { offset: '0%', 'stop-color': color, 'stop-opacity': '0.35' }), svg('stop', { offset: '100%', 'stop-color': color, 'stop-opacity': '0.01' }));
  defs.appendChild(g);
  s.append(defs,
    svg('path', { class: 'ar', d: `${d}L${W} ${H}L0 ${H}Z`, fill: `url(#${id})` }),
    svg('path', { class: 'ln', d, stroke: color, pathLength: 1, 'vector-effect': 'non-scaling-stroke' })
  );
  return s;
}

// ---------- כרטיסי ספקים (Hero Provider Cards) ----------
function renderProvCards() {
  const host = $('provs'); host.textContent = '';
  const total = A.provs.reduce((s, p) => s + A.prov.get(p)[metric], 0);
  A.provs.forEach((p, i) => {
    const o = A.prov.get(p), c = el('div', 'pcard');
    const color = pColor(p);
    c.style.setProperty('--c', color);
    c.style.setProperty('--i', i);
    const ic = el('span', 'p-ic'); ic.appendChild(markSvg(p));
    const top = el('div', 'p-top'); top.append(ic, el('span', 'p-n', pName(p)));
    if (o.cost > 0 && o.est >= o.cost * 0.5) {
      const b = el('span', 'p-badge', 'הערכה');
      b.title = 'הספק לא מדווח עלות — מחושב מהטוקנים לפי מחירון API';
      top.appendChild(b);
    }
    const isFree = normProv(p) === 'local';
    const v = el('div', 'p-v', o.cost > 0 ? '$0' : isFree ? 'חינם' : '—');
    if (isFree) v.classList.add('free-badge');
    const sub = el('div', 'p-s', `${fmtN(o.tokens)} טוקנים · ${fmtN(o.turns)} תורות`);
    const m = el('div', 'meter'), b = el('i'); m.appendChild(b);
    const share = total ? o[metric] / total : 0;
    c.append(top, v, sub,
      spark(A.days.map((k) => { const d = A.daily.get(k); return d && d.by[p] ? d.by[p][metric] : 0; }), color),
      m,
      el('div', 'p-sh', `${fmtPct(share)} מה${M[metric].label}`));
    host.appendChild(c);
    if (o.cost > 0) countUp(v, o.cost, fmtUsd);
    requestAnimationFrame(() => requestAnimationFrame(() => { b.style.width = fmtPct(share); }));
  });
}

// ---------- KPI (Cockpit Metric Cards) ----------
const KIC = [
  '<path d="M4 7h16M4 12h16M4 17h10"/>',
  '<circle cx="12" cy="12" r="8.5"/><path d="M14.6 9.2c-.5-.8-1.5-1.2-2.6-1.2-1.5 0-2.6.8-2.6 2s1 1.7 2.6 2 2.6.8 2.6 2-1.1 2-2.6 2c-1.1 0-2.1-.4-2.6-1.2M12 6.5V8m0 8v1.5"/>',
  '<path d="M5 12h4l2-6 3 12 2-6h3"/>',
  '<path d="M4 6.5h16v9H9l-4 3.5v-3.5H4z"/>',
  '<circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 1.5M9.5 3.5h5"/>',
  '<path d="M12 3.5 19 7v5c0 4-3 7-7 8.5C8 19 5 16 5 12V7z"/>',
];
const KPI_COLORS = ['var(--s3)', 'var(--s6)', 'var(--s1)', 'var(--s4)', 'var(--accent)', 'var(--s2)'];

function renderKpis() {
  const host = $('kpis'); host.textContent = '';
  const { T, days, daily, sess } = A;
  const series = (f) => days.map((k) => (daily.get(k) ? f(daily.get(k).all) : 0));
  const live = T.durN, cacheBase = T.i + T.cr + T.cw;
  const tiles = [
    { l: 'טוקנים (קלט+פלט)', v: T.tokens, f: fmtN, s: T.cr ? `+${fmtN(T.cr)} מהמטמון` : '', sp: series((o) => o.tokens) },
    { l: 'עלות / שווי', v: T.cost, f: fmtUsd, s: T.est > 0 ? `מתוכה ${fmtUsd(T.est)} הערכה` : 'כפי שדווח', sp: series((o) => o.cost) },
    { l: 'תורות', v: T.turns, f: fmtN, s: '', sp: series((o) => o.turns) },
    { l: 'סשנים', v: sess.size, f: fmtN, s: sess.size ? `≈ ${(T.turns / sess.size).toFixed(1)} תורות לסשן` : '', sp: series((o) => o.sess.size) },
    { l: 'משך תור ממוצע', v: live ? T.dur / live : 0, f: fmtDur, s: live ? `שגיאות: ${fmtPct(T.err / live)}` : '' },
    { l: 'פגיעות מטמון', v: cacheBase ? T.cr / cacheBase : 0, f: fmtPct, s: 'מתוך הקלט', meter: true },
  ];
  tiles.forEach((t, i) => {
    const c = el('div', 'kpi');
    const color = KPI_COLORS[i] || 'var(--accent)';
    c.style.setProperty('--i', i);
    c.style.setProperty('--kc', color);
    const v = el('div', 'k-v', '0'), ic = el('span', 'k-ic'), g = svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
    g.innerHTML = KIC[i]; ic.appendChild(g);
    const lab = el('div', 'k-h'); lab.append(ic, el('span', 'k-l', t.l));
    c.append(lab, v, el('div', 'k-s', t.s));
    if (t.sp) c.appendChild(spark(t.sp, color));
    if (t.meter) {
      const m = el('div', 'meter'), b = el('i');
      b.style.background = color;
      m.appendChild(b);
      c.appendChild(m);
      requestAnimationFrame(() => requestAnimationFrame(() => { b.style.width = fmtPct(t.v); }));
    }
    host.appendChild(c);
    countUp(v, t.v, t.f);
  });
}

// ---------- ציר זמן (Timeline Chart) ----------
function renderTimeline(anim = true) {
  const host = $('timeline'), leg = $('legend');
  host.textContent = ''; leg.textContent = '';
  const { days, daily, provs } = A;
  const val = (k, p) => (daily.get(k) && daily.get(k).by[p] ? daily.get(k).by[p][metric] : 0);
  const tot = days.map((k) => provs.reduce((s, p) => s + val(k, p), 0));
  if (!Math.max(...tot)) return empty(host);
  lastW = host.clientWidth;
  const W = Math.max(280, host.clientWidth), H = W < 520 ? 230 : 290, m = { l: 50, r: 10, t: 14, b: 28 };
  const max = niceMax(Math.max(...tot)), sc = (H - m.t - m.b) / max, n = days.length, band = (W - m.l - m.r) / n, bw = Math.min(band * 0.72, 32);
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': `${M[metric].label} לפי יום וספק` });
  if (anim && !reduce) s.classList.add('anim');
  for (let g = 0; g <= 4; g++) {
    const y = H - m.b - (max * g / 4) * sc;
    s.appendChild(svg('line', { class: 'grid-l', x1: m.l, x2: W - m.r, y1: y, y2: y }));
    const t = svg('text', { x: m.l - 8, y: y + 4, 'text-anchor': 'end' }); t.textContent = M[metric].fmt(max * g / 4); s.appendChild(t);
  }
  const every = Math.ceil(n / Math.max(1, Math.floor((W - m.l) / 54)));
  days.forEach((k, i) => {
    const x0 = m.l + i * band, x = x0 + (band - bw) / 2;
    if (i % every === 0) { const t = svg('text', { x: x0 + band / 2, y: H - 8, 'text-anchor': 'middle' }); t.textContent = dayLabel(k); s.appendChild(t); }
    let cum = 0;
    for (const p of provs) {
      const v = val(k, p); if (!v) continue;
      const h = Math.max(2, v * sc);
      const r = svg('rect', { class: 'seg-b', x, width: bw, y: H - m.b - cum * sc - h, height: h, rx: 3.5 });
      r.style.fill = pColor(p); r.style.animationDelay = Math.min(i, 60) * 14 + 'ms';
      s.appendChild(r); cum += v;
    }
    const hit = svg('rect', { class: 'hit', x: x0, y: m.t, width: band, height: H - m.t - m.b, tabindex: 0, 'aria-label': `${dayLabel(k)}: ${M[metric].fmt(tot[i])} ${M[metric].label}` });
    const xh = svg('rect', { class: 'xh', x: x0, y: m.t, width: band, height: H - m.t - m.b });
    const show = () => {
      const b = hit.getBoundingClientRect(), d = new Date(k + 'T12:00');
      showTip(d.toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long' }),
        provs.filter((p) => val(k, p)).map((p) => ({ color: pColor(p), name: pName(p), val: M[metric].fmt(val(k, p)) }))
          .concat(provs.filter((p) => val(k, p)).length > 1 ? [{ name: 'סה״כ', val: M[metric].fmt(tot[i]) }] : []),
        b.left + b.width / 2, s.getBoundingClientRect().top + m.t + 24);
    };
    hit.addEventListener('pointerenter', show); hit.addEventListener('focus', show);
    hit.addEventListener('pointerleave', hideTip); hit.addEventListener('blur', hideTip);
    s.append(hit, xh);
  });
  host.appendChild(s);
  if (provs.length > 1) {
    for (const p of provs) {
      const l = el('span');
      const k = el('span', 'key');
      k.style.background = pColor(p);
      l.append(k, pName(p));
      leg.appendChild(l);
    }
  }
}

// ---------- טבעת ספקים (Donut Ring Chart) ----------
function renderDonut() {
  const host = $('donut'); host.textContent = '';
  const items = A.provs.map((p) => ({ p, v: A.prov.get(p)[metric] })).filter((x) => x.v > 0);
  const total = items.reduce((s, x) => s + x.v, 0);
  if (!total) return empty(host);
  const R = 72, C = 2 * Math.PI * R, gap = items.length > 1 ? 3.5 : 0;
  const s = svg('svg', { class: 'donut', viewBox: '0 0 200 200', role: 'img', 'aria-label': 'חלוקה לפי ספק' });
  s.appendChild(svg('circle', { class: 'trk', cx: 100, cy: 100, r: R }));
  let off = 0;
  const list = el('div', 'dlist');
  items.forEach((it, i) => {
    const len = (it.v / total) * C;
    const c = svg('circle', { class: 'arc', cx: 100, cy: 100, r: R, transform: 'rotate(-90 100 100)', 'stroke-dashoffset': -off });
    const color = pColor(it.p);
    c.style.stroke = color; c.style.setProperty('--i', i);
    c.style.strokeDasharray = reduce ? `${Math.max(len - gap, 0.5)} ${C}` : `0 ${C}`;
    if (!reduce) requestAnimationFrame(() => requestAnimationFrame(() => { c.style.strokeDasharray = `${Math.max(len - gap, 0.5)} ${C}`; }));
    const tip = () => { const b = c.getBoundingClientRect(); showTip(pName(it.p), [{ color: pColor(it.p), name: fmtPct(it.v / total), val: M[metric].fmt(it.v) }], b.left + b.width / 2, b.top + 20); };
    c.addEventListener('pointerenter', tip); c.addEventListener('pointerleave', hideTip);
    s.appendChild(c); off += len;
    const row = el('div', 'drow'); row.style.setProperty('--i', i);
    const nm = el('span'); const k = el('span', 'key'); k.style.background = color; nm.append(k, pName(it.p));
    row.append(nm, el('b', null, M[metric].fmt(it.v)), el('span', 'dpct', fmtPct(it.v / total)));
    row.addEventListener('mouseenter', () => { c.style.strokeWidth = '27px'; c.style.filter = `drop-shadow(0 0 10px ${color})`; });
    row.addEventListener('mouseleave', () => { c.style.strokeWidth = ''; c.style.filter = ''; });
    list.appendChild(row);
  });
  const t1 = svg('text', { class: 'big', x: 100, y: 102, 'text-anchor': 'middle' }); t1.textContent = M[metric].fmt(total);
  const t2 = svg('text', { class: 'sm', x: 100, y: 122, 'text-anchor': 'middle' }); t2.textContent = M[metric].label;
  s.append(t1, t2);
  const wrap = el('div', 'donut-wrap'); wrap.append(s, list); host.appendChild(wrap);
  if (metric === 'cost') host.appendChild(el('p', 'fn', 'עלות Claude כפי שדווחה; Cursor, Codex ו-OmniRoute מוערכים מהטוקנים לפי מחירון API. מודל מקומי — חינם.'));
}

// ---------- המודלים המובילים (Top Models) ----------
function renderModels() {
  const host = $('models'); host.textContent = '';
  const list = [...A.model.values()].filter((x) => x[metric] > 0).sort((a, b) => b[metric] - a[metric]);
  if (!list.length) return empty(host);
  const top = list.slice(0, 8), rest = list.slice(8);
  if (rest.length) top.push({ m: `אחרים (${rest.length})`, p: '', [metric]: rest.reduce((s, x) => s + x[metric], 0) });
  const max = top[0][metric];
  top.forEach((x, i) => {
    const row = el('div', 'mrow');
    const nmWrap = el('span', 'mname-wrap');
    const rank = el('span', 'mrank', String(i + 1).padStart(2, '0'));
    const nm = el('span', 'mname', x.m.split('/').pop()); nm.title = x.m;
    nmWrap.append(rank, nm);
    const bar = el('span', 'mbar'), fill = el('i');
    const color = pColor(x.p);
    fill.style.background = color;
    fill.style.color = color;
    fill.style.setProperty('--i', i);
    bar.appendChild(fill);
    row.append(nmWrap, bar, el('b', null, M[metric].fmt(x[metric])));
    row.title = `${x.m} · ${pName(x.p)}`;
    host.appendChild(row);
    const w = (x[metric] / max * 100) + '%';
    if (reduce) fill.style.width = w; else requestAnimationFrame(() => requestAnimationFrame(() => { fill.style.width = w; }));
  });
}

// ---------- מפת חום (Heatmap) ----------
function renderHeat() {
  const host = $('heat'); host.textContent = '';
  const max = Math.max(...A.heat.flat());
  if (!max) return empty(host);
  const wrap = el('div', 'heat-wrap');
  const g = el('div', 'heat'); g.setAttribute('role', 'img'); g.setAttribute('aria-label', 'תורות לפי יום בשבוע ושעה');
  g.appendChild(el('span'));
  for (let h = 0; h < 24; h++) g.appendChild(el('span', 'hh', h % 3 === 0 ? String(h).padStart(2, '0') : ''));
  A.heat.forEach((row, d) => {
    g.appendChild(el('span', 'hl', DAYS_HE[d]));
    row.forEach((v, h) => {
      const c = el('span', 'hc');
      c.style.background = v ? `color-mix(in oklab, var(--accent) ${Math.round(18 + 82 * Math.sqrt(v / max))}%, var(--panel-2))` : 'var(--panel-2)';
      if (v >= max * 0.75) c.style.boxShadow = '0 0 8px color-mix(in srgb, var(--accent) 40%, transparent)';
      c.style.setProperty('--d', (d * 24 + h) * 4 + 'ms');
      c.addEventListener('pointerenter', () => { const b = c.getBoundingClientRect(); showTip(`יום ${DAYS_HE[d]} · ${String(h).padStart(2, '0')}:00`, [{ name: 'תורות', val: String(v) }], b.left + b.width / 2, b.top); });
      c.addEventListener('pointerleave', hideTip);
      g.appendChild(c);
    });
  });
  wrap.appendChild(g);
  host.appendChild(wrap);
  const r = el('div', 'hramp'); r.append(el('span', null, 'פחות'), el('i'), el('span', null, 'יותר')); host.appendChild(r);
}

// ---------- סשנים (Session Dynamics) ----------
const BUCKETS = [['1', 1, 1], ['2–3', 2, 3], ['4–7', 4, 7], ['8–15', 8, 15], ['16+', 16, Infinity]];
function renderSess() {
  const host = $('sess'); host.textContent = '';
  const ss = [...A.sess.values()].filter((s) => s.n > 0);
  if (!ss.length) return empty(host);
  const counts = BUCKETS.map(([, lo, hi]) => ss.filter((s) => s.n >= lo && s.n <= hi).length);
  const mx = Math.max(...counts), ns = ss.map((s) => s.n).sort((a, b) => a - b);
  const wrap = el('div', 'sess'), hist = el('div', 'hist');
  hist.setAttribute('role', 'img'); hist.setAttribute('aria-label', 'התפלגות תורות בסשן');
  BUCKETS.forEach(([label], i) => {
    const col = el('div', 'hcol'), bar = el('div', 'bar'); bar.style.setProperty('--i', i);
    col.append(el('b', null, String(counts[i])), bar, el('small', null, label));
    hist.appendChild(col);
    const h = (counts[i] / mx * 100) * 0.8 + '%';
    if (reduce) bar.style.height = h; else requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.height = h; }));
  });
  const facts = el('dl', 'facts');
  const multi = ss.filter((s) => s.models.size > 1).length;
  [['סשנים', String(ss.length)], ['ממוצע תורות', (A.T.turns / ss.length).toFixed(1)], ['חציון', String(ns[Math.floor(ns.length / 2)])],
    ['הארוך ביותר', String(ns[ns.length - 1]) + ' תורות'], ['עלות ממוצעת', fmtUsd(A.T.cost / ss.length)], ['החליפו מודל', fmtPct(multi / ss.length)]]
    .forEach(([k, v], i) => { const d = el('div'); d.style.setProperty('--i', i); d.append(el('dt', null, k), el('dd', null, v)); facts.appendChild(d); });
  wrap.append(hist, facts); host.appendChild(wrap);
  host.appendChild(el('p', 'fn', 'מספר התורות בשיחות ישנות (שלפני היומן) מחושב מאורך השיחה.'));
}

// ---------- טבלה (Telemetry Data Table) ----------
function renderTable() {
  const host = $('table'); host.textContent = '';
  if (!A.provs.length) return empty(host);
  const cols = ['ספק', 'תורות', 'סשנים', 'קלט', 'פלט', 'מטמון', 'עלות', 'משך ממוצע'];
  const t = el('table'), hr = el('tr');
  cols.forEach((c) => hr.appendChild(el('th', null, c)));
  t.appendChild(el('thead')).appendChild(hr);
  const tb = el('tbody');
  A.provs.forEach((p, i) => {
    const o = A.prov.get(p), tr = el('tr'); tr.style.setProperty('--i', i);
    const first = el('td'), k = el('span', 'key'); k.style.background = pColor(p); first.append(k, pName(p));
    tr.appendChild(first);
    const costText = o.cost ? '\u2066' + (o.est >= o.cost * 0.5 ? '~' : '') + fmtUsd(o.cost) + '\u2069' : (normProv(p) === 'local' ? 'חינם' : '—');
    [fmtN(o.turns), fmtN(o.sess.size), fmtN(o.i), fmtN(o.o), fmtN(o.cr), costText, o.durN ? fmtDur(o.dur / o.durN) : '—']
      .forEach((v) => tr.appendChild(el('td', null, v)));
    tb.appendChild(tr);
  });
  t.appendChild(tb); host.appendChild(t);
}

// ---------- תובנות והערה ----------
const CHIP_ICONS = {
  'שעת שיא': '⚡',
  'היום העמוס': '📅',
  'ספק מוביל': '👑',
  'היום היקר': '💎'
};

function renderChips() {
  const host = $('chips'); host.textContent = '';
  const hours = new Array(24).fill(0), wd = new Array(7).fill(0);
  A.heat.forEach((r, d) => r.forEach((v, h) => { hours[h] += v; wd[d] += v; }));
  const chips = [];
  if (Math.max(...hours) > 0) {
    const h = hours.indexOf(Math.max(...hours)), d = wd.indexOf(Math.max(...wd));
    chips.push(['שעת שיא', `${String(h).padStart(2, '0')}:00`], ['היום העמוס', `יום ${DAYS_HE[d]}`]);
  }
  const top = A.provs.slice().sort((a, b) => A.prov.get(b).turns - A.prov.get(a).turns)[0];
  if (top && A.T.turns) chips.push(['ספק מוביל', `${pName(top)} · ${fmtPct(A.prov.get(top).turns / A.T.turns)} מהתורות`]);
  let best = null;
  for (const [k, d] of A.daily) if (d.all.cost > 0 && (!best || d.all.cost > best[1])) best = [k, d.all.cost];
  if (best) chips.push(['היום היקר', `${dayLabel(best[0])} · ${fmtUsd(best[1])}`]);
  chips.forEach(([k, v], i) => {
    const c = el('span', 'chip'); c.style.setProperty('--i', i);
    const ic = el('span', 'chip-ic', CHIP_ICONS[k] || '✦');
    c.append(ic, k + ': ', el('b', null, v));
    host.appendChild(c);
  });
}

function renderNote() {
  const legacy = ALL.some((r) => r.g);
  $('note').textContent = (SINCE ? `פירוט טוקנים, משכים ושעות נאסף מאז ${new Date(SINCE).toLocaleDateString('he-IL')}. ` : '')
    + (legacy ? 'שיחות מלפני כן נספרות בעלות ובתורות בלבד.' : '');
}

// ---------- חיווט ----------
const RENDER = { timeline: renderTimeline, donut: renderDonut, models: renderModels, heat: renderHeat, sess: renderSess, table: renderTable };
const shown = new Set();
function redraw() {
  A = aggregate();
  renderNote(); renderChips(); renderKpis(); renderProvCards();
  for (const k of shown) RENDER[k]();
}
const io = 'IntersectionObserver' in window ? new IntersectionObserver((es) => {
  for (const e of es) if (e.isIntersecting && !shown.has(e.target.dataset.r)) {
    e.target.classList.add('in'); shown.add(e.target.dataset.r); if (A) RENDER[e.target.dataset.r](); io.unobserve(e.target);
  }
}, { threshold: 0.12 }) : null;
document.querySelectorAll('.reveal').forEach((c) => (io ? io.observe(c) : (c.classList.add('in'), shown.add(c.dataset.r))));

function seg(id, attr, set) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    $(id).querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    set(b.dataset[attr]); redraw();
  });
}
seg('rangeSeg', 'range', (v) => { range = +v; });
seg('metricSeg', 'metric', (v) => { metric = v; });

let rt = 0, lastW = 0;
new ResizeObserver(() => {
  clearTimeout(rt);
  rt = setTimeout(() => { const w = $('timeline').clientWidth; if (A && shown.has('timeline') && w !== lastW) { lastW = w; renderTimeline(false); } }, 120);
}).observe($('timeline'));

// ---------- בורר ערכות נושא (Theme Toggle) ----------
const themeBtn = $('themeToggle');
if (themeBtn) {
  themeBtn.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('sol-theme', next); } catch {}
  });
}

async function load() {
  try {
    const savedTheme = localStorage.getItem('sol-theme');
    if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);
  } catch {}

  try {
    const j = await (await fetch('/api/stats', { cache: 'no-store' })).json();
    if (!j.ok) throw new Error('stats');
    ALL = j.rows; SINCE = j.rows.some((r) => !r.g) ? j.since : 0;
    if (j.theme && !localStorage.getItem('sol-theme')) document.documentElement.setAttribute('data-theme', j.theme);
    redraw();
  } catch { $('note').textContent = 'לא הצלחתי לטעון את הנתונים מהשרת.'; }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
load();
})();
