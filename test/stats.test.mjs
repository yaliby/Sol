/**
 * דף הסטטיסטיקות: יומן השימוש (lib/stats.js) ו-/stats.html בדפדפן אמיתי.
 *   node test/stats.test.mjs        (SOL_SHOTS=/תיקייה — שומר צילומי מסך)
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

const require = createRequire(import.meta.url);
const { priceRows, priceOf } = require('../lib/pricing.js');
const { providerOf, rowsFromResult, createLedger, legacyRows } = require('../lib/stats.js');
const t = runner('דף סטטיסטיקות');

t.section('ספק לפי מודל');
t.eq('בלי קידומת = Claude', providerOf('claude-opus-5-5'), 'claude');
t.eq('ברירת מחדל = Claude', providerOf(''), 'claude');
t.eq('cursor/', providerOf('cursor/auto'), 'cursor');
t.eq('codex/', providerOf('codex/gpt-5'), 'codex');
t.eq('local/', providerOf('local/qwen'), 'local');
t.eq('omniroute/', providerOf('omniroute/auto/glm'), 'omniroute');

t.section('שורות מ-result');
{
  const one = rowsFromResult({ usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }, total_cost_usd: 0.5, duration_ms: 900 }, { convId: 'a~router~t1', model: 'cursor/auto', actor: true, now: 7 });
  t.eq('שורה אחת מ-usage', one, [{ t: 7, c: 'a', e: 0, a: 1, m: 'cursor/auto', i: 10, o: 5, cr: 100, cw: 0, u: 0.5, p: 'cursor', d: 900, n: 1 }]);
  const two = rowsFromResult({ is_error: true, duration_ms: 50, modelUsage: {
    'claude-opus-5-5': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, costUSD: 1 },
    'claude-haiku-5-5': { inputTokens: 9, outputTokens: 9, costUSD: 0.1 },
  } }, { convId: 'b', model: '' });
  t.eq('שורה לכל מודל', two.map((r) => [r.m, r.i, r.u, r.n, r.d, r.e]), [['claude-opus-5-5', 1, 1, 1, 50, 1], ['claude-haiku-5-5', 9, 0.1, 0, 0, 1]]);
  t.eq('מזהה סשן נחתך מ-~', one[0].c, 'a');
}

t.section('יומן: הוספה וקריאה');
{
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sol-led-')), 'l.jsonl');
  const L = createLedger(f);
  t.eq('קובץ חסר = ריק', L.read(), []);
  L.record(rowsFromResult({ usage: { input_tokens: 1 } }, { convId: 'x', model: '' }));
  await new Promise((r) => setTimeout(r, 100));
  fs.appendFileSync(f, '{"t":1,"c":"cut'); // קריסה באמצע כתיבה
  t.eq('שורה קטועה מדולגת', L.read().length, 1);
}

t.section('מחירון');
{
  const base = { i: 1e6, o: 1e6, cr: 0, cw: 0, u: 0, c: 'a' };
  const [cur, loc, rep, free] = priceRows([{ ...base, m: 'cursor/gpt-5.6-sol' }, { ...base, m: 'local/qwen' }, { ...base, m: 'claude-opus-5-5', u: 2 }, { ...base, m: 'omniroute/oc/deepseek-v4-flash-free' }], '/nonexistent');
  t.eq('Cursor מוערך לפי משפחה ומסומן', [cur.u, cur.x], [11.25, 1]);
  t.eq('מקומי חינם', [loc.u, loc.x], [0, undefined]);
  t.eq('עלות מדווחת לא נדרסת', [rep.u, rep.x], [2, undefined]);
  t.eq('-free חינם', free.u, 0);
  t.eq('קלט מהמטמון = 10%', priceRows([{ ...base, i: 0, o: 0, cr: 1e6, m: 'claude-sonnet-5-5' }], '/x')[0].u, 0.3);
  t.eq('opus לפני gpt ולפני ברירת מחדל', [priceOf('cursor/claude-opus-5-5'), priceOf('mystery')], [[5, 25], [1.25, 10]]);
}

t.section('שורות ישנות');
{
  const led = [{ c: 'a', u: 1, n: 2 }];
  const out = legacyRows([{ id: 'a', cost: 3, msgCount: 10, model: 'cursor/auto', updatedAt: 5 }, { id: 'b', cost: 0, msgCount: 0 }], led);
  t.eq('מה שהיומן מכסה מנוכה; ריקות נשמטות', out.map((r) => [r.c, r.u, r.n, r.g, r.p]), [['a', 2, 3, 1, 'cursor']]);
}

if (!findBrowser()) { console.log('\n  ⚠ אין דפדפן — מדלג על בדיקות הדף'); t.done(); }

t.section('הדף בדפדפן');
const DAY = 864e5, now = Date.now();
const rows = [];
for (let d = 0; d < 20; d++) for (let k = 0; k < 6; k++) {
  const p = ['claude-opus-5-5', 'cursor/auto', 'local/qwen', 'codex/gpt-5'][(d + k) % 4];
  rows.push({ t: now - d * DAY - k * 3600e3, c: 's' + ((d * 2 + (k >> 2)) % 9), m: p, p: providerOf(p), i: 1000 * (k + 1), o: 400 * (d + 1), cr: 9000, cw: 0, u: p.startsWith('claude') ? 0.2 * (k + 1) : 0, d: 20000 + k * 5000, n: 1, e: d === 3 ? 1 : 0 });
}
const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: [
  { id: 'old1', title: 'ישנה', cwd: '/tmp', draft: '', cost: 4, model: 'claude-sonnet-5-5', createdAt: now - 40 * DAY, updatedAt: now - 30 * DAY, rev: 1, messages: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }] },
] });
fs.writeFileSync(path.join(srv.home, '.claude', 'sol', 'stats-ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const br = await launch({ width: 1280, height: 900 });
const page = await newPage(br);
process.on('exit', () => srv.stop());
const base = srv.url.replace(/\/$/, '');
const shot = async (name) => {
  if (!process.env.SOL_SHOTS) return;
  const r = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  fs.writeFileSync(path.join(process.env.SOL_SHOTS, name + '.png'), Buffer.from(r.data, 'base64'));
};
try {
  await page.goto(base + '/stats.html');
  const api = await page.eval(`fetch('/api/stats').then((r) => r.json())`);
  t.ok('ה-API מחזיר יומן + שורות ישנות', api.ok && api.rows.length === rows.length + 1 && api.rows.some((r) => r.g));
  await page.waitFor('document.querySelectorAll(".kpi").length === 6');
  // גוללים כדי שכל הכרטיסים ייחשפו (IntersectionObserver)
  await page.eval(`(async () => { for (let y = 0; y < document.body.scrollHeight; y += 300) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); } scrollTo(0, 0); })()`);
  await page.waitFor('document.querySelectorAll(".reveal.in").length === 6');
  const q = (s) => page.eval(`document.querySelectorAll(${JSON.stringify(s)}).length`);
  t.eq('שישה KPI', await q('.kpi'), 6);
  t.eq('כרטיס לכל ספק', await q('.pcard'), 4);
  t.ok('ל-Cursor מחיר מוערך ותג הערכה', await page.eval(`(() => { const c = [...document.querySelectorAll('.pcard')].find((x) => x.textContent.includes('Cursor')); return !!c && c.querySelector('.p-badge') && c.querySelector('.p-v').textContent !== '—'; })()`));
  t.ok('מקומי מוצג כחינם', await page.eval(`[...document.querySelectorAll('.pcard')].some((x) => x.textContent.includes('מקומי') && x.querySelector('.p-v').textContent === 'חינם')`));
  t.ok('עמודות בציר הזמן', (await q('#timeline .seg-b')) >= 20);
  t.eq('קשת לכל ספק', await q('#donut .arc'), 4);
  t.eq('מפת חום 7×24', await q('#heat .hc'), 168);
  t.ok('שורות מודל', (await q('#models .mrow')) >= 4);
  t.eq('שורת טבלה לכל ספק', await q('#table tbody tr'), 4);
  t.ok('אין חריגה אופקית בדסקטופ', await page.eval('document.documentElement.scrollWidth <= innerWidth'));
  await new Promise((r) => setTimeout(r, 1800));
  t.ok('ספירת ה-KPI מסתיימת בערך אמיתי', await page.eval('document.querySelector(".kpi .k-v").textContent !== "0"'));
  await shot('desktop');

  const before = await page.eval('document.querySelector("#donut .big").textContent');
  await page.click('#metricSeg [data-metric="cost"]');
  const after = await page.eval('document.querySelector("#donut .big").textContent');
  t.ok('מעבר למדד עלות מצייר מחדש', before !== after && after.startsWith('$'), { before, after });
  t.eq('בעלות: כל הספקים בתשלום בטבעת (בלי מקומי)', await q('#donut .arc'), 3);
  await page.click('#rangeSeg [data-range="7"]');
  t.ok('טווח 7 ימים: ציר הזמן מתקצר', (await q('#timeline .hit')) === 7);

  await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
  await new Promise((r) => setTimeout(r, 600));
  t.ok('אין חריגה אופקית בטלפון (360)', await page.eval('document.documentElement.scrollWidth <= innerWidth'), await page.eval('document.documentElement.scrollWidth'));
  await page.click('#metricSeg [data-metric="tokens"]');
  await page.click('#rangeSeg [data-range="30"]');
  await new Promise((r) => setTimeout(r, 1500));
  await shot('mobile');
  t.eq('אין שגיאות קונסולה', page.errors(), []);
} catch (e) {
  console.log('  ✗ חריגה:', e.message); process.exitCode = 1;
} finally {
  await page.close(); await br.close(); srv.stop();
}
t.done();
