/**
 * מכשיר שעבר לשיחה אחרת אינו נעול על התור של השיחה שעזב.
 *   node test/device-freedom.test.mjs
 *
 * שני מכשירים חולקים שרת אחד. מה שנבדק כאן הוא צד המסך: תור שרץ בשיחה א׳
 * לא משאיר את המסך «עובד» אחרי מעבר לשיחה ב׳, והרענון הבא נפתח על השיחה
 * שהמכשיר הזה עזב עליה — לא על activeId שנכתב לדיסק ממכשיר אחר.
 */
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

if (!findBrowser()) {
  console.log('\nחופש בין שיחות\n  ⚠ אין דפדפן מבוסס-Chromium — מדלג\n');
  process.exit(0);
}

const t = runner('חופש בין שיחות במכשירים מקושרים');
const now = Date.now();
const A = {
  id: 'conv-a', title: 'שיחה א', cwd: '/tmp', draft: 'טיוטת א',
  model: '', cost: 0, createdAt: now - 5000, updatedAt: now - 1000, rev: 1,
  messages: [{ role: 'user', text: 'מהשיחה הראשונה' }],
};
const B = {
  id: 'conv-b', title: 'שיחה ב', cwd: '/tmp', draft: '',
  model: '', cost: 0, createdAt: now - 4000, updatedAt: now - 2000, rev: 1,
  messages: [{ role: 'user', text: 'מהשיחה השנייה' }],
};

const PORT = freePort();
const srv = await startServer({
  port: PORT,
  conversations: [A, B],
  settings: { settings: {}, history: [], activeId: 'conv-a' },
});
const br = await launch({ width: 1280, height: 800 });
const page = await newPage(br);
const cleanup = async () => { try { await page.close(); } catch {} try { await br.close(); } catch {} srv.stop(); };
process.on('exit', () => srv.stop());

try {
  await page.goto(srv.url);
  await page.waitFor('storeReady && store.convs.length >= 2 && document.getElementById("sendBtn")');

  t.section('פתיחה');
  {
    // גוף השיחה נטען אסינכרונית אחרי storeReady — מחכים לו במקום למדוד מיד (תחרות תחת עומס)
    await page.waitFor(`/מהשיחה הראשונה/.test(document.getElementById('log').textContent)`).catch(() => {});
    const opened = await page.eval(`(() => ({ activeId, title: document.getElementById('log').textContent }))()`);
    t.eq('בלי זיכרון מקומי נפתחת השיחה מההגדרות', opened.activeId, 'conv-a');
    t.ok('התמליל של א', /מהשיחה הראשונה/.test(opened.title), opened.title);
  }

  t.section('מעבר לשיחה אחרת בזמן תור');
  {
    const moved = await page.eval(`(async () => {
      streamOwnerId = 'conv-a';
      setBusy(true);
      const before = {
        busy,
        working: !document.getElementById('working').classList.contains('hidden'),
      };
      await switchConv('conv-b');
      return {
        before,
        activeId,
        busy,
        streamOwnerId,
        bodyBusy: document.body.classList.contains('busy'),
        justDone: document.body.classList.contains('just-done'),
        stopping: document.getElementById('sendBtn').classList.contains('stopping'),
        working: !document.getElementById('working').classList.contains('hidden'),
        text: document.getElementById('log').textContent,
        remembered: localStorage.getItem('sol.deviceActiveId'),
      };
    })()`);
    t.eq('המסך עסוק לפני המעבר', moved.before.busy, true);
    t.ok('פס העבודה גלוי', moved.before.working);
    t.eq('יושבים על ב', moved.activeId, 'conv-b');
    t.eq('המסך אינו עסוק', moved.busy, false);
    t.eq('אין בעלים של תור על המסך', moved.streamOwnerId, null);
    t.ok('פס העבודה ירד', !moved.working && !moved.bodyBusy, moved);
    t.ok('לא הופיע «הסתיים»', !moved.justDone);
    t.ok('כפתור השליחה אינו עצירה', !moved.stopping);
    t.ok('התמליל הוא של ב', /מהשיחה השנייה/.test(moved.text), moved.text);
    t.eq('המכשיר זוכר את ב', moved.remembered, 'conv-b');
  }

  t.section('רענון לא קופץ לשיחה של המכשיר האחר');
  {
    await page.goto(srv.url);
    await page.waitFor('storeReady && activeId');
    const again = await page.eval(`(() => ({ activeId, text: document.getElementById('log').textContent }))()`);
    t.eq('נפתחת ב, לא activeId המשותף', again.activeId, 'conv-b');
    t.ok('התמליל של ב', /מהשיחה השנייה/.test(again.text || ''), again.text);
  }
} finally {
  await cleanup();
}

t.done();
