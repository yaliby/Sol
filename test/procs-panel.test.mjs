/**
 * חלון «מה רץ עכשיו»: סשנים פעילים, ותהליכי הרקע של כל אחת עם ניהול.
 *   node test/procs-panel.test.mjs
 */
import fs from 'node:fs';
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

if (!findBrowser()) {
  console.log('\nלוח תהליכי סשן\n  ⚠ אין דפדפן מבוסס-Chromium — מדלג\n');
  process.exit(0);
}

const t = runner('חלון מה רץ עכשיו');
const CONV = {
  id: 'proc-seed', title: 'גיטרה', cwd: '/tmp/Sol', draft: '',
  cost: 0, createdAt: Date.now() - 5000, updatedAt: Date.now(), rev: 1,
  messages: [{ role: 'user', text: 'שלום' }],
};
const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: [CONV] });
const br = await launch({ width: 1280, height: 800 });
const page = await newPage(br);
const cleanup = async () => { try { await page.close(); } catch {} try { await br.close(); } catch {} srv.stop(); };
process.on('exit', () => srv.stop());

try {
  await page.goto(srv.url);
  await page.waitFor('typeof openProcs === "function" && storeReady && store.convs.length > 0');
  await page.eval(`(async () => {
    const c = store.convs.find((x) => x.id === 'proc-seed');
    await ensureLoaded(c.id); activeId = c.id; renderConversation(); renderConvList();
  })()`);

  t.section('פתיחה');
  await page.click('#openProcs');
  await page.waitFor(`!$('modal').classList.contains('hidden') && $('modalBody').textContent.includes('שום דבר לא רץ')`);
  const opened = await page.eval(`(() => {
    const body = $('modalBody').textContent;
    return {
      title: $('modalTitle').textContent,
      empty: body.includes('שום דבר לא רץ'),
    };
  })()`);
  t.eq('כותרת', opened.title, 'מה רץ עכשיו');
  t.ok('מצב ריק מוסבר', opened.empty, opened);

  t.section('עץ תהליכים');
  const shown = await page.eval(`(() => {
    procSnap = { max: 6, sessions: [
      { convId: activeId, running: true, alive: true, pid: 2368668, cwd: '/media/proj', model: '', agent: 'claude', title: 'גיטרה', children: [
        { pid: 11, kind: 'mcp', label: 'Blender', state: 'S', depth: 0, via: '', ageMs: 120000, cmd: 'blender-mcp' },
        { pid: 14, kind: 'mcp', label: 'Playwright', state: 'S', depth: 0, via: '@playwright/mcp', ageMs: 90000, cmd: 'playwright-mcp' },
        { pid: 20, kind: 'shell', label: 'npm test', state: 'R', depth: 0, via: '', ageMs: 5000, cmd: 'bash -lc npm test' },
      ]},
      { convId: 'other-live', title: 'סשן שני', running: false, alive: true, pid: 90, cwd: '/tmp/y', model: '', agent: 'claude', children: [] },
    ]};
    syncProcChip();
    renderProcs(document.querySelector('#modalBody .remote-wrap'));
    const text = $('modalBody').innerText;
    const chip = $('procChip');
    return {
      text,
      blender: text.includes('Blender'),
      playwright: text.includes('Playwright'),
      cmd: text.includes('npm test'),
      stop: document.querySelectorAll('#modalBody .dock-btn.stop').length,
      go: [...document.querySelectorAll('#modalBody .rm-btn')].some((b) => b.textContent === 'עבור לשיחה'),
      parallel: text.includes('2 סשנים פעילים'),
      chip: chip.textContent.replace(/\\s+/g, ' ').trim(),
      chipHidden: chip.classList.contains('hidden'),
    };
  })()`);
  t.ok('Blender', shown.blender, shown.text);
  t.ok('Playwright', shown.playwright);
  t.ok('פקודה', shown.cmd);
  t.eq('כפתור עצירה לכל תהליך', shown.stop, 3);
  t.ok('אין קישור לשיחה שאינה קיימת', !shown.go);
  t.ok('שני סשנים', shown.parallel);
  t.ok('הצ׳יפ מציג תהליכים וסשן נוסף', !shown.chipHidden && shown.chip.includes('תהליכ') && shown.chip.includes('עוד סשן'), shown.chip);

  const stable = await page.eval(`(() => {
    const row = document.querySelector('#modalBody .dock-row[data-pid="20"]');
    const btn = row.querySelector('.dock-btn.stop');
    btn.id = 'stop-sentinel';
    const wrap = document.querySelector('#modalBody .remote-wrap');
    const prev = wrap._sig;
    procSnap.sessions[0].children.find((c) => c.pid === 20).ageMs = 130000;
    if (prev !== procPanelSig()) renderProcs(wrap);
    else patchProcAges(wrap);
    const now = document.querySelector('#modalBody .dock-row[data-pid="20"]');
    return {
      same: document.getElementById('stop-sentinel') === btn,
      age: !!(now && now.innerText.includes('2 דק')),
    };
  })()`);
  t.ok('גיל התהליך לא מוחק את כפתור העצירה', stable.same && stable.age, stable);

  const shot = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/tmp/procs-panel.png', Buffer.from(shot.data, 'base64'));

  t.section('טלפון');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  const phone = await page.eval(`(() => {
    syncProcChip();
    const chip = $('procChip');
    const long = getComputedStyle(chip.querySelector('.proc-long')).display;
    const short = getComputedStyle(chip.querySelector('.proc-short')).display;
    const b = chip.getBoundingClientRect();
    return { long, short, h: Math.round(b.height), w: Math.round(b.width) };
  })()`);
  t.eq('בטלפון הנוסח הארוך מוסתר', phone.long, 'none');
  t.ok('המספר גלוי', phone.short !== 'none', phone);
  t.ok('יעד מגע', phone.h >= 44 && phone.w >= 44, phone);

  const errs = page.errors().map((e) => e.text).filter((x) => x && !/favicon/.test(x));
  t.eq('בלי שגיאות בדף', errs, []);
} finally {
  await cleanup();
}

t.done();
