/** «נסה שוב» בכרטיס שגיאה מחזיר גם את הצירופים של ההודעה, בלי כפילות, ומדווח על צירוף שאבד. */
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';
if (!findBrowser()) { console.log('\nצירופים בניסיון חוזר\n  ⚠ אין דפדפן — מדלג\n'); process.exit(0); }
const t = runner('צירופים בניסיון חוזר');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const CONV = { id: 'retry-1', title: 'ניסיון', cwd: '/tmp', draft: '', cost: 0, createdAt: Date.now() - 1000, updatedAt: Date.now(), rev: 1,
  messages: [{ role: 'user', text: 'עם תמונה', atts: [
    { kind: 'temp', name: 'ok.png', path: '/tmp/x/ok.png', media: 'image/png', id: 'missing-ok', data: PNG },
    { kind: 'temp', name: 'gone.png', path: '/tmp/x/gone.png', media: 'image/png', id: 'missing-gone' },
  ] }] };
const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: [CONV] });
const br = await launch(); const page = await newPage(br);
const cleanup = async () => { try { await page.close(); } catch {} try { await br.close(); } catch {} srv.stop(); };
try {
  await page.goto(srv.url);
  await page.waitFor('typeof handleServer === "function" && storeReady && store.convs.length > 0');
  const r = await page.eval(`(async () => {
    const c = store.convs[0]; await ensureLoaded(c.id); activeId = c.id; subId = c.id; renderConversation();
    const card = renderHaltCard({ reason: 'auth_expired', title: 'x' });
    document.body.appendChild(card);
    const btn = [...card.querySelectorAll('.halt-btn')].find((b) => b.textContent === 'נסה שוב');
    btn.click(); btn.click();
    for (let i = 0; i < 50 && (pendingAtts.some((a) => a.status !== 'ready')); i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300));
    return { text: document.getElementById('input').value, atts: pendingAtts.map((a) => [a.name, a.status, !!a.data]),
      toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent) };
  })()`);
  t.eq('הטקסט חזר', r.text, 'עם תמונה');
  t.eq('צירוף אחד חזר, פעם אחת, מוכן לשליחה', r.atts, [['ok.png', 'ready', true]]);
  t.ok('טוסט על הצירוף שאבד', r.toasts.some((x) => x.includes('gone.png')), r.toasts);
} catch (e) { console.log('\n  ✗ הבדיקה נפלה: ' + e.message); await cleanup(); process.exit(1); }
await cleanup();
t.done();
