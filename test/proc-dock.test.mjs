/**
 * כרטיס התהליכים בתוך השיחה: תצוגה, ניהול (עצירה/הרגה/השהיה) ואימות בשרת.
 *   node test/proc-dock.test.mjs
 */
import fs from 'node:fs';
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

if (!findBrowser()) {
  console.log('\nכרטיס תהליכים בשיחה\n  ⚠ אין דפדפן מבוסס-Chromium — מדלג\n');
  process.exit(0);
}

const t = runner('כרטיס תהליכים בשיחה');
const CONV = {
  id: 'dock-seed', title: 'גיטרה', cwd: '/tmp/Sol', draft: '',
  cost: 0, createdAt: Date.now() - 5000, updatedAt: Date.now(), rev: 1,
  messages: [{ role: 'user', text: 'שלום' }, { role: 'assistant', text: 'הרצתי את השרת', model: 'claude-sonnet-5-5' }],
};
const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: [CONV] });
const br = await launch({ width: 1280, height: 800 });
const page = await newPage(br);
const cleanup = async () => { try { await page.close(); } catch {} try { await br.close(); } catch {} srv.stop(); };
process.on('exit', () => srv.stop());

try {
  // Install before navigation so an initial poll cannot later overwrite the
  // fixture with the real test server's empty process list.
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__sent = []; window.__procSnapshot = { max: 6, sessions: [] };
    window.__realFetch = window.fetch.bind(window);
    window.fetch = async (u, o) => {
      if (String(u).includes('/api/procs/signal')) { window.__sent.push(JSON.parse(o.body)); return new Response('{"ok":true}', { status: 200 }); }
      if (String(u).includes('/api/procs')) return new Response(JSON.stringify(window.__procSnapshot), { status: 200 });
      return window.__realFetch(u, o);
    };
  ` });
  await page.goto(srv.url);
  await page.waitFor('typeof syncProcDock === "function" && storeReady && store.convs.length > 0');
  await page.eval(`(async () => {
    await ensureLoaded('dock-seed'); activeId = 'dock-seed'; renderConversation(); renderConvList();
    window.__procSnapshot = { max: 6, sessions: [{ convId: 'dock-seed', running: true, alive: true, pid: 5, cwd: '/tmp', model: '', agent: 'claude', title: 'x', children: [
      { pid: 11, kind: 'mcp', label: 'Blender', state: 'S', depth: 0, via: '', ageMs: 120000, cmd: 'uvx blender-mcp' },
      { pid: 20, kind: 'shell', label: 'npm run dev', state: 'R', depth: 0, via: '', ageMs: 5000, cmd: 'bash -lc npm run dev' },
    ]}]};
    await procFetch();
  })()`);

  t.section('תצוגה בתוך השיחה');
  const shown = await page.eval(`(() => {
    const log = $('log'); const d = document.querySelector('.proc-dock');
    return {
      inLog: !!d && d.parentElement === log, last: log.lastElementChild === d,
      title: d && d.querySelector('.dock-title').textContent,
      rows: d ? d.querySelectorAll('.dock-row').length : 0,
      btns: d ? [...d.querySelectorAll('.dock-row')[0].querySelectorAll('.dock-btn')].map((b) => b.textContent) : [],
    };
  })()`);
  t.ok('הכרטיס בתוך זרם השיחה', shown.inLog, shown);
  t.ok('בתחתית הזרם', shown.last);
  t.eq('כותרת', shown.title, '2 תהליכים רצים ברקע');
  t.eq('שורה לכל תהליך', shown.rows, 2);
  t.eq('כפתורי ניהול', shown.btns, ['עצור', 'השהה', 'הרוג', 'העתק פקודה']);

  t.section('ניהול');
  await page.eval(`document.querySelectorAll('.dock-row')[1].querySelector('.dock-btn.kill').click()`);
  await page.waitFor('window.__sent.length === 1 && procBusy.size === 0');
  const sent = await page.eval('window.__sent[0]');
  t.eq('הרוג נשלח עם PID נכון', sent, { convId: 'dock-seed', pid: 20, action: 'kill' });
  await page.eval(`document.querySelectorAll('.dock-row')[0].querySelector('.dock-btn').click()`);
  await page.waitFor('window.__sent.length === 2 && procBusy.size === 0');
  t.eq('עצור נשלח', (await page.eval('window.__sent[1]')).action, 'stop');

  t.section('השהיה → המשך');
  await page.eval(`(async () => { window.__procSnapshot.sessions[0].children[0].state = 'T'; await procFetch(); })()`);
  const paused = await page.eval(`(() => {
    const r = document.querySelectorAll('.dock-row')[0];
    return { cls: r.classList.contains('paused'), btn: r.querySelectorAll('.dock-btn')[1].textContent };
  })()`);
  t.ok('שורה מושהית מסומנת', paused.cls);
  t.eq('הכפתור הופך להמשך', paused.btn, 'המשך');

  t.section('שרד רינדור מחדש');
  await page.eval('renderConversation()');
  t.ok('הכרטיס חוזר לתחתית', await page.eval(`$('log').lastElementChild === document.querySelector('.proc-dock')`));

  t.section('קיפול והיעלמות');
  await page.eval(`document.querySelector('.dock-head').click()`);
  t.ok('קיפול מסתיר שורות', await page.eval(`document.querySelectorAll('.dock-row').length === 0 && !!document.querySelector('.proc-dock')`));
  await page.eval(`(async () => { window.__procSnapshot.sessions[0].children = []; await procFetch(); })()`);
  t.ok('בלי תהליכים אין כרטיס', await page.eval(`!document.querySelector('.proc-dock')`));

  await page.eval(`(async () => { window.__procSnapshot.sessions[0].children = [
    { pid: 11, kind: 'mcp', label: 'Blender', state: 'S', depth: 0, via: '', ageMs: 120000, cmd: 'uvx blender-mcp' },
    { pid: 20, kind: 'shell', label: 'npm run dev', state: 'T', depth: 0, via: '', ageMs: 300000, cmd: 'bash -lc npm run dev' }]; procDockOpen = true; await procFetch(); })()`);
  fs.writeFileSync('/tmp/proc-dock.png', Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  t.section('אימות בשרת');
  // שרת הבדיקה הוא HTTPS עם תעודה עצמית — הבקשות יוצאות מהדפדפן, שכבר סומך עליה
  const post = (b) => page.eval(`__realFetch('/api/procs/signal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(${JSON.stringify(b)}) }).then((r) => r.status)`)
    .then((status) => ({ status }));
  t.eq('פעולה לא מוכרת', (await post({ convId: 'x', pid: 99, action: 'rm' })).status, 400);
  t.eq('PID לא תקין', (await post({ convId: 'x', pid: 1, action: 'kill' })).status, 400);
  t.eq('שיחה בלי סשן חי', (await post({ convId: 'dock-seed', pid: process.pid, action: 'kill' })).status, 404);

  const errs = page.errors().map((e) => e.text).filter((x) => x && !/favicon/.test(x));
  t.eq('בלי שגיאות בדף', errs, []);
} finally {
  await cleanup();
}
t.done();
