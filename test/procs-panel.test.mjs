/**
 * לוח תהליכי הסשן: סשן נוסף במקביל, ותצוגת תהליכי הילד.
 *   node test/procs-panel.test.mjs
 */
import fs from 'node:fs';
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

if (!findBrowser()) {
  console.log('\nלוח תהליכי סשן\n  ⚠ אין דפדפן מבוסס-Chromium — מדלג\n');
  process.exit(0);
}

const t = runner('לוח תהליכי הסשן');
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
  await page.waitFor(`!$('modal').classList.contains('hidden') && $('modalBody').textContent.includes('סשן נוסף')`);
  const opened = await page.eval(`(() => {
    const body = $('modalBody').textContent;
    return {
      title: $('modalTitle').textContent,
      hasBtn: !!document.querySelector('#modal .rm-btn.primary'),
      empty: body.includes('אין סשן חי') || body.includes('כשסשן ירוץ'),
    };
  })()`);
  t.eq('כותרת', opened.title, 'תהליכי הסשן');
  t.ok('כפתור סשן נוסף', opened.hasBtn);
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
      servers: text.includes('שרתים שהסשן הקים'),
      cmd: text.includes('פקודות') && text.includes('npm test'),
      via: text.includes('@playwright/mcp'),
      parallel: text.includes('2 סשנים חיים'),
      chip: chip.textContent.replace(/\\s+/g, ' ').trim(),
      chipHidden: chip.classList.contains('hidden'),
    };
  })()`);
  t.ok('Blender', shown.blender, shown.text);
  t.ok('Playwright', shown.playwright);
  t.ok('קבוצת שרתים', shown.servers);
  t.ok('פקודה', shown.cmd);
  t.ok('דרך החבילה', shown.via);
  t.ok('שני סשנים', shown.parallel);
  t.ok('הצ׳יפ מציג תהליכים וסשן נוסף', !shown.chipHidden && shown.chip.includes('תהליכ') && shown.chip.includes('עוד סשן'), shown.chip);

  const shot = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/tmp/procs-panel.png', Buffer.from(shot.data, 'base64'));

  t.section('סשן נוסף לא מוחק את הקיים');
  await page.click('#modal .rm-btn.primary');
  await page.waitFor(`$('modal').classList.contains('hidden')`);
  const after = await page.eval(`(() => ({
    n: store.convs.length,
    active: activeId,
    seed: store.convs.some((c) => c.id === 'proc-seed'),
    empty: (activeConv().messages || []).length === 0,
  }))()`);
  t.eq('שתי שיחות', after.n, 2);
  t.ok('השיחה הקודמת נשארת', after.seed);
  t.ok('החדשה היא הפעילה וריקה', after.active !== 'proc-seed' && after.empty, after);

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
