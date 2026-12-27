/**
 * בוררי המחבר (הרשאות · מודל · מאמץ · MCP) לא חופפים את כפתור השליחה
 * ולא יוצרים גלילה אופקית בשום רוחב מחשב.
 *   node test/composer-dock-overlap.test.mjs
 *
 * הבאג: העוטף ‎.model-dock-trigger‎ הוא גם ‎.pill-wrap‎ (‎flex:none‎), וכלל
 * ה-‎display: contents‎ שלו נדרס — הבוררים גלשו מתחת ל"שלח". מנוע הפריסה
 * המזויף ב-harness לא רואה קסקדת CSS, ולכן הבדיקה הזאת רצה בדפדפן אמיתי.
 */
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

if (!findBrowser()) {
  console.log('\nבוררי המחבר\n  ⚠ אין דפדפן מבוסס-Chromium — מדלג\n');
  process.exit(0);
}

const t = runner('בוררי המחבר בדפדפן');

const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: [] });
const br = await launch({ width: 1280, height: 800 });
const page = await newPage(br);
const cleanup = async () => { try { await page.close(); } catch {} try { await br.close(); } catch {} srv.stop(); };
process.on('exit', () => srv.stop());

try {
  await page.goto(srv.url);
  await page.waitFor('typeof renderConversation === "function" && storeReady');

  for (const w of [1440, 1200, 1024, 900, 768]) {
    t.section(`רוחב ${w}`);
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'pointer', value: 'fine' }, { name: 'hover', value: 'hover' }],
    });
    // fitTopbar (ResizeObserver + rAF) מחשב ‎.tight‎ אחרי שינוי הרוחב; מדידה מיידית
    // תפסה את הסרגל העליון באמצע המעבר — גלישה חולפת שאינה קשורה למחבר.
    await new Promise((r) => setTimeout(r, 350));
    const r = await page.eval(`(() => {
      const boxes = [...document.querySelectorAll('.composer-bar button, .composer-bar select')]
        .filter((e) => e.offsetParent !== null)
        .map((e) => { const b = e.getBoundingClientRect(); return { id: e.id, l: b.left, r: b.right, t: b.top, b: b.bottom }; });
      const hit = [];
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], c = boxes[j];
        if (a.l < c.r - 1 && c.l < a.r - 1 && a.t < c.b - 1 && c.t < a.b - 1) hit.push(a.id + '×' + c.id);
      }
      return { hit, hscroll: document.documentElement.scrollWidth > innerWidth, n: boxes.length };
    })()`);
    t.ok('יש כפתורים למדוד', r.n >= 5, r.n);
    t.eq('אין חפיפה בשורת הכתיבה', r.hit.join(','), '');
    t.ok('אין גלילה אופקית', !r.hscroll);
  }
} finally {
  await cleanup();
}

t.done();
