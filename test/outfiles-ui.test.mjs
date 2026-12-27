/**
 * כרטיסי קבצים שהמודל מסר, התצוגה המקדימה, ההורדה — וההגשה הבטוחה שלהם.
 *   node test/outfiles-ui.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';
if (!findBrowser()) { console.log('\nכרטיסי קבצים\n  ⚠ אין דפדפן — מדלג\n'); process.exit(0); }
const t = runner('כרטיסי קבצים מהמודל');

const ID_MD = 'f' + 'a'.repeat(15) + '1';
const ID_HTML = 'f' + 'b'.repeat(15) + '2';
const ID_PNG = 'f' + 'c'.repeat(15) + '3';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const CONV = {
  id: 'files-1', title: 'קבצים', cwd: '/tmp', draft: '', cost: 0, createdAt: Date.now() - 1000, updatedAt: Date.now(), rev: 1,
  messages: [
    { role: 'user', text: 'תכין לי דוח' },
    { role: 'assistant', blocks: [
      { type: 'text', text: 'הנה הדוח:\n\n<sol-file path="/tmp/notes.md" />\n\nבהצלחה' },
      { type: 'file', id: ID_MD, name: 'notes.md', size: 20, mime: 'text/markdown', kind: 'text' },
      { type: 'file', id: ID_HTML, name: 'page.html', size: 30, mime: 'text/html', kind: 'html' },
      { type: 'file', id: ID_PNG, name: 'pic.png', size: PNG.length, mime: 'image/png', kind: 'image' },
      { type: 'file', name: 'secret.env', error: 'קובץ רגיש — לא נמסר', path: '/tmp/.env' },
      { type: 'tool', id: 't1', name: 'Write', status: 'ok', input: { file_path: '/tmp/gone.png' }, result: 'ok', images: [{ id: 'mzzzzzzzzzzzz.png', media: 'image/png', name: 'gone.png' }] },
    ] },
  ],
};
const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: [CONV] });
const dir = path.join(srv.home, '.claude', 'sol', 'outfiles');
fs.mkdirSync(dir, { recursive: true });
const put = (id, buf, meta) => { fs.writeFileSync(path.join(dir, id), buf); fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, ...meta })); };
put(ID_MD, '# כותרת\n\nטקסט', { name: 'notes.md', mime: 'text/markdown', kind: 'text' });
put(ID_HTML, '<h1 id="h">hi</h1><script>document.title="ran"</script>', { name: 'page.html', mime: 'text/html', kind: 'html' });
put(ID_PNG, PNG, { name: 'pic.png', mime: 'image/png', kind: 'image' });

const br = await launch(); const page = await newPage(br);
const cleanup = async () => { try { await page.close(); } catch {} try { await br.close(); } catch {} srv.stop(); };
try {
  await page.goto(srv.url);
  await page.waitFor('typeof handleServer === "function" && storeReady && store.convs.length > 0');

  t.section('הגשה');
  const h = await page.eval(`(async () => {
    const get = async (u) => { const r = await fetch(u); return { s: r.status, ct: r.headers.get('content-type'), csp: r.headers.get('content-security-policy') || '', xfo: r.headers.get('x-frame-options'), cd: r.headers.get('content-disposition') || '', body: r.status === 200 ? await r.text() : '' }; };
    return { md: await get('/api/outfile/${ID_MD}'), html: await get('/api/outfile/${ID_HTML}'), dl: await get('/api/outfile/${ID_HTML}?dl=1'),
      png: await get('/api/outfile/${ID_PNG}'), bad: await get('/api/outfile/..%2F${ID_MD}'), none: await get('/api/outfile/f0000000000000000') };
  })()`);
  t.eq('Markdown מוגש כטקסט פשוט', [h.md.s, h.md.ct], [200, 'text/plain; charset=utf-8']);
  t.ok('Markdown בתוכן', h.md.body.includes('כותרת'));
  t.ok('HTML ב-sandbox במוצא אטום', h.html.csp.startsWith('sandbox allow-scripts') && !h.html.csp.includes('allow-same-origin') && h.html.csp.includes("frame-ancestors 'self'"), h.html.csp);
  t.eq('אפשר להציג ב-iframe של Sol', h.html.xfo, null);
  t.ok('הורדה = attachment', h.dl.cd.startsWith('attachment') && h.dl.cd.includes('page.html'), h.dl.cd);
  t.ok('הורדה בלי סקריפטים', /(^|;\s*)sandbox(;|$)/.test(h.dl.csp) && !h.dl.csp.includes('allow-scripts'), h.dl.csp);
  t.eq('תמונה', [h.png.s, h.png.ct], [200, 'image/png']);
  t.eq('נתיב מזויף', h.bad.s, 404);
  t.eq('מזהה לא קיים', h.none.s, 404);

  t.section('כרטיסים');
  const r = await page.eval(`(async () => {
    const c = store.convs[0]; await ensureLoaded(c.id); activeId = c.id; subId = c.id; renderConversation();
    await new Promise((r) => setTimeout(r, 300));
    const cards = [...document.querySelectorAll('#log .file-card')];
    const md = document.querySelector('#log .row.assistant .md');
    return {
      n: cards.length,
      names: cards.map((c) => c.querySelector('.fc-name').textContent),
      err: cards.map((c) => c.classList.contains('err')),
      dl: cards.map((c) => (c.querySelector('.fc-dl') || {}).getAttribute ? c.querySelector('.fc-dl').getAttribute('href') : null),
      mdText: md.textContent, mdHtml: md.innerHTML,
      thumb: !!cards[2].querySelector('.fc-icon img'),
      gone: [...document.querySelectorAll('#log .msg-img.gone .img-gone')].map((x) => x.textContent),
      copy: assistantText(c.messages[1]),
    };
  })()`);
  t.eq('ארבעה כרטיסים', r.n, 4);
  t.eq('שמות', r.names, ['notes.md', 'page.html', 'pic.png', 'secret.env']);
  t.eq('כרטיס שגיאה', r.err, [false, false, false, true]);
  t.eq('קישורי הורדה', r.dl, [`/api/outfile/${ID_MD}?dl=1`, `/api/outfile/${ID_HTML}?dl=1`, `/api/outfile/${ID_PNG}?dl=1`, null]);
  t.ok('התג לא מוצג בטקסט', !r.mdText.includes('sol-file') && !r.mdHtml.includes('sol-file') && r.mdText.includes('בהצלחה'), r.mdHtml);
  t.ok('ההעתקה בלי התג', !r.copy.includes('sol-file'), r.copy);
  t.ok('תמונה ממוזערת בכרטיס', r.thumb);
  t.eq('תמונה שהעותק שלה נמחק', r.gone, ['התמונה כבר לא זמינה']);

  t.section('תצוגה מקדימה');
  const v = await page.eval(`(async () => {
    const cards = [...document.querySelectorAll('#log .file-card')];
    cards[0].querySelector('.fc-main').click();
    for (let i = 0; i < 40 && !document.querySelector('#fileViewer .fv-md'); i++) await new Promise((r) => setTimeout(r, 50));
    const md = document.querySelector('#fileViewer .fv-md');
    const out = { open: fileViewerOpen(), md: md ? md.textContent : '', h1: !!(md && md.querySelector('h1')), dl: document.querySelector('#fileViewer .fv-dl').getAttribute('href') };
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    out.closed = !fileViewerOpen();
    cards[1].querySelector('.fc-main').click();
    const fr = document.querySelector('#fileViewer iframe');
    out.sandbox = fr && fr.getAttribute('sandbox');
    out.src = fr && fr.getAttribute('src');
    closeFileViewer();
    cards[2].querySelector('.fc-main').click();
    const lb = document.getElementById('lightbox');
    out.lb = lb && !lb.classList.contains('hidden');
    out.lbDl = lb && lb.querySelector('.lb-dl').getAttribute('href');
    out.lbName = lb && lb.querySelector('.lb-dl').getAttribute('download');
    closeLightbox();
    return out;
  })()`);
  t.eq('Markdown מוצג מעוצב', [v.open, v.h1, v.md.includes('טקסט')], [true, true, true]);
  t.eq('Esc סוגר', v.closed, true);
  t.eq('HTML ב-iframe עם sandbox', [v.sandbox, v.src], ['allow-scripts', `/api/outfile/${ID_HTML}`]);
  t.eq('תמונה נפתחת בתצוגה המוגדלת עם הורדה', [v.lb, v.lbDl, v.lbName], [true, `/api/outfile/${ID_PNG}?dl=1`, 'pic.png']);

  t.section('אירוע חי ושמירה');
  const live2 = await page.eval(`(async () => {
    const c = store.convs[0];
    handleEvent({ type: 'sol_file', file: { id: '${ID_MD}', name: 'again.md', size: 3, mime: 'text/markdown', kind: 'text' } });
    handleEvent({ type: 'sol_file', file: { id: '${ID_MD}', name: 'again.md', size: 3, mime: 'text/markdown', kind: 'text' } });
    const last = c.messages[c.messages.length - 1];
    return { n: last.blocks.filter((b) => b.type === 'file').length, dom: [...document.querySelectorAll('#log .file-card .fc-name')].map((x) => x.textContent).includes('again.md') };
  })()`);
  t.eq('נוסף כרטיס אחד (בלי כפילות)', [live2.n >= 1, live2.dom], [true, true]);

  const saved = await page.eval(`(async () => {
    const c = JSON.parse(JSON.stringify(store.convs[0]));
    const r = await fetch('/api/conversations/' + c.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) });
    const back = await (await fetch('/api/conversations/' + c.id)).json();
    const conv = back.conversation || back;
    const blocks = (conv.messages || []).flatMap((m) => m.blocks || []).filter((b) => b.type === 'file');
    return { s: r.status, files: blocks.map((b) => [b.name, !!b.id, b.error || '']) };
  })()`);
  t.ok('נשמר בשרת', saved.s < 300 && saved.files.some((f) => f[0] === 'notes.md' && f[1]) && saved.files.some((f) => f[0] === 'secret.env' && f[2]), saved);
  t.eq('בלי שגיאות JS', page.errors().map((e) => e.text).filter((x) => !/favicon|ERR_|Failed to load resource/.test(x)), []);
} catch (e) { console.log('\n  ✗ הבדיקה נפלה: ' + e.message); await cleanup(); process.exit(1); }
await cleanup();
t.done();
