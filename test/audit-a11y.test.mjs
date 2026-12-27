/**
 * תיקוני ביקורת הממשק: נגישות מקלדת, שכבות, דיאלוג, כיווניות ומצב חיבור — בדפדפן אמיתי.
 *   node test/audit-a11y.test.mjs
 *
 * כל אחד מהסעיפים כאן נמצא בביקורת כבאג שנראה רק במנוע אמיתי (סדר Tab, שכבות
 * חזותיות, כיוון מחושב). jsdom לא יודע לענות על אף אחד מהם.
 */
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

if (!findBrowser()) {
  console.log('\nתיקוני ביקורת\n  ⚠ אין דפדפן מבוסס-Chromium — מדלג\n');
  process.exit(0);
}

const t = runner('תיקוני ביקורת בדפדפן');

const mk = (id, title, text) => ({
  id, title, cwd: '/tmp/Sol', draft: '', cost: 0, createdAt: Date.now() - 1000, updatedAt: Date.now(), rev: 1,
  messages: [{ role: 'user', text }],
});
const CONVS = [mk('aud-1', 'שיחה ראשונה', 'שלום'), mk('aud-2', 'שיחה שנייה', 'היי')];

const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: CONVS });
const br = await launch({ width: 1280, height: 800 });
const page = await newPage(br);
const cleanup = async () => { try { await page.close(); } catch {} try { await br.close(); } catch {} srv.stop(); };
process.on('exit', () => srv.stop());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const desktop = async () => {
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'fine' }, { name: 'hover', value: 'hover' }] });
};

try {
  await desktop();
  await page.goto(srv.url);
  await page.waitFor('typeof renderConversation === "function" && storeReady && store.convs.length > 1');
  await page.eval(`(async () => { const c = store.convs.find((x) => x.id === 'aud-1'); await ensureLoaded(c.id); activeId = c.id; renderConversation(); renderConvList(); })()`);

  t.section('מצב חיבור — הפסיל אדום כשאין חיבור');
  {
    const r = await page.eval(`(() => {
      const pill = document.getElementById('statusPill');
      const col = () => getComputedStyle(pill).color;
      pill.style.transition = 'none';   // אחרת getComputedStyle מחזיר ערך באמצע מעבר ה-.2s
      setStatus('on', 'מחובר'); const on = { st: pill.dataset.state, c: col() };
      setStatus('', 'מנותק'); const off = { st: pill.dataset.state, c: col(), txt: pill.textContent };
      setStatus('', 'שגיאת חיבור'); const err = pill.dataset.state;
      document.body.classList.add('busy'); setStatus('', 'מנותק');
      const offBusy = getComputedStyle(pill).color;
      document.body.classList.remove('busy');
      setStatus('on', 'מחובר'); pill.style.transition = '';
      return { on, off, err, offBusy };
    })()`);
    t.eq('מחובר → on', r.on.st, 'on');
    t.eq('מנותק → off', r.off.st, 'off');
    t.eq('שגיאת חיבור → off', r.err, 'off');
    t.ok('צבע הניתוק שונה מצבע המחובר', r.on.c !== r.off.c, r);
    t.eq('ניתוק גובר גם על busy', r.offBusy, r.off.c);
  }

  t.section('אייקון ההתרעות — לא גוש שחור');
  {
    const r = await page.eval(`(() => {
      const chip = document.getElementById('notifyChip'); chip.classList.remove('hidden');
      const s = getComputedStyle(chip.querySelector('svg'));
      const out = { fill: s.fill, stroke: s.stroke };
      chip.classList.add('hidden'); return out;
    })()`);
    t.eq('fill none', r.fill, 'none');
    t.ok('יש קו', r.stroke && r.stroke !== 'none', r.stroke);
  }

  t.section('שורות שיחה — ממוקדות, עם תפקיד ו-aria-current');
  {
    const r = await page.eval(`(() => {
      const rows = [...document.querySelectorAll('#convList .conv')];
      const mains = rows.map((r) => r.querySelector('.c-main'));
      const del = document.querySelector('#convList .c-del');
      return {
        n: rows.length,
        allButtons: mains.every((m) => m && m.tagName === 'BUTTON'),
        current: [...document.querySelectorAll('#convList [aria-current="true"]')].map((e) => e.textContent.trim().slice(0, 12)),
        delLabel: del && del.getAttribute('aria-label'),
        nested: !!document.querySelector('#convList button button'),
      };
    })()`);
    t.ok('יש שתי שורות', r.n === 2, r);
    t.ok('כל שורה היא כפתור', r.allButtons);
    t.eq('רק הפעילה מסומנת aria-current', r.current.length, 1);
    t.ok('לכפתור המחיקה שם נגיש', /מחק שיחה/.test(r.delLabel || ''), r.delLabel);
    t.ok('אין כפתור בתוך כפתור', !r.nested);
    // Tab מגיע לשורה ו-Enter פותח אותה
    await page.eval(`(() => { document.activeElement && document.activeElement.blur(); document.getElementById('convSearch').focus(); })()`);
    const seen = [];
    for (let i = 0; i < 4; i++) {
      await page.key('Tab');
      seen.push(await page.eval(`(() => { const e = document.activeElement; return e && e.className ? String(e.className).split(' ')[0] : ''; })()`));
    }
    t.ok('Tab מגיע לכפתור פתיחה של שיחה', seen.includes('c-main'), seen);
    await page.eval(`(() => { const rows = [...document.querySelectorAll('#convList .conv .c-main')]; rows[rows.length - 1].focus(); })()`);
    const target = await page.eval(`(() => { const a = document.activeElement; return a.textContent.trim().slice(0, 10); })()`);
    await page.key('Enter');
    await sleep(400);
    const act = await page.eval(`(() => store.convs.find((c) => c.id === activeId).title)()`);
    t.ok('Enter מחליף שיחה', target.length > 0 && act.startsWith(target.slice(0, 4)), { target, act });
    // כפתור המחיקה נחשף בפוקוס מקלדת
    const op = await page.eval(`(() => { const d = document.querySelector('#convList .c-del'); d.focus(); return getComputedStyle(d).opacity; })()`);
    t.eq('כפתור מחיקה גלוי בפוקוס', op, '1');
  }

  t.section('מגע בשיחה — העתקת מזהה ושינוי שם');
  {
    // Stub only the clipboard boundary; exercise the actual sidebar handlers.
    await page.eval(`(() => {
      window.__copies = [];
      window.__clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async (text) => { window.__copies.push(text); },
      } });
      window.__touchActive = activeId;
      window.__touchTarget = store.convs.find((c) => c.id !== activeId).id;
      window.__touchMain = () => [...document.querySelectorAll('#convList .c-main')]
        .find((e) => e.closest('.conv').querySelector('.c-title').textContent === convById(window.__touchTarget).title);
      window.__touchPointer = (type, x = 10) => window.__touchMain().dispatchEvent(
        new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', clientX: x, clientY: 10 }));
      window.__touchPointer('pointerdown');
    })()`);
    try {
      await page.waitFor('window.__copies.length === 1');
      await page.eval(`window.__touchPointer('pointerup'); window.__touchMain().click();`);
      await sleep(350);
      const held = await page.eval(`({ copied: window.__copies, target: window.__touchTarget,
        active: activeId, before: window.__touchActive, renaming: !!document.querySelector('.c-rename') })`);
      t.eq('לחיצה ארוכה מעתיקה את מזהה השיחה', held.copied, [held.target]);
      t.eq('השחרור אינו פותח שיחה אחרת', held.active, held.before);
      t.ok('לחיצה ארוכה אינה משנה שם', !held.renaming);

      await page.eval(`window.__touchPointer('pointerdown'); window.__touchPointer('pointermove', 40); window.__touchPointer('pointerup', 40);`);
      await sleep(600);
      t.eq('גלילת הרשימה מבטלת העתקה', await page.eval('window.__copies.length'), 1);

      await page.eval(`(() => {
        for (let i = 0; i < 2; i++) {
          window.__touchPointer('pointerdown'); window.__touchPointer('pointerup'); window.__touchMain().click();
        }
      })()`);
      await page.waitFor('!!document.querySelector(".c-rename")');
      t.eq('הקשה כפולה פותחת שינוי שם', await page.eval('document.querySelector(".c-rename").value'),
        await page.eval('convById(window.__touchTarget).title'));
      await page.key('Escape');
      t.ok('Escape מבטל שינוי שם', await page.eval('!document.querySelector(".c-rename")'));
    } finally {
      await page.eval(`(() => {
        if (window.__clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', window.__clipboardDescriptor);
        else delete navigator.clipboard;
      })()`);
    }
  }

  t.section('שדה חיפוש — טבעת מיקוד ממשית');
  {
    const r = await page.eval(`(() => { const i = document.getElementById('convSearch'); i.focus(); const s = getComputedStyle(i);
      return { style: s.outlineStyle, w: parseFloat(s.outlineWidth) }; })()`);
    t.ok('יש outline', r.style !== 'none' && r.w >= 2, r);
  }

  t.section('שמות נגישים');
  {
    const r = await page.eval(`(() => {
      const name = (e) => (e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || e.textContent || e.title || '').trim();
      const unnamed = [...document.querySelectorAll('button, input:not([type=hidden]), textarea, select')]
        .filter((e) => !e.closest('.hidden') && !e.hidden && !name(e) && !(e.labels && e.labels.length) && !e.placeholder)
        .map((e) => e.id || e.className);
      const inp = document.getElementById('input');
      const log = document.getElementById('log');
      const cwdLabel = document.querySelector('label[for="cwd"]');
      return { unnamed, inputLabel: inp.getAttribute('aria-label'), enter: inp.getAttribute('enterkeyhint'),
        role: log.getAttribute('role'), live: log.getAttribute('aria-live'),
        exp: document.getElementById('sideToggle').getAttribute('aria-expanded'),
        cwd: cwdLabel && cwdLabel.textContent.trim() };
    })()`);
    t.eq('תיבת הכתיבה עם aria-label', r.inputLabel, 'הודעה ל-Claude');
    t.eq('enterkeyhint=send', r.enter, 'send');
    t.eq('התמליל role=log', r.role, 'log');
    t.eq('התמליל לא אזור חי', r.live, 'off');
    t.ok('אין פקדים בלי שם', r.unnamed.length === 0, r.unnamed);
    t.eq('תווית תיקייה לא כוללת את «עיין»', r.cwd, 'תיקיית עבודה');
    t.ok('aria-expanded על כפתור התפריט', r.exp === 'true' || r.exp === 'false', r.exp);
  }

  t.section('aria-busy והכרזת סיום');
  {
    const r = await page.eval(`(async () => {
      const log = document.getElementById('log');
      setBusy(true); const during = log.getAttribute('aria-busy');
      setBusy(false); const after = log.getAttribute('aria-busy');
      await new Promise((r) => setTimeout(r, 120));
      return { during, after, said: document.getElementById('srAnnounce').textContent };
    })()`);
    t.eq('aria-busy בזמן תור', r.during, 'true');
    t.eq('aria-busy אחרי', r.after, 'false');
    t.ok('הכרזת סיום', /הושלמה/.test(r.said), r.said);
  }

  t.section('סרגל מכווץ — לא במסלול ה-Tab');
  {
    await page.eval(`(() => { toggleSide(); })()`);
    await sleep(350);
    const r = await page.eval(`(() => {
      const side = document.getElementById('sidebar');
      return { inert: side.inert, vis: getComputedStyle(side).visibility, exp: document.getElementById('sideToggle').getAttribute('aria-expanded') };
    })()`);
    t.ok('הסרגל inert', r.inert, r);
    t.eq('וגם hidden', r.vis, 'hidden');
    t.eq('aria-expanded=false', r.exp, 'false');
    await page.eval(`document.activeElement && document.activeElement.blur(); document.body.focus()`);
    let leaked = 0;
    for (let i = 0; i < 25; i++) {
      await page.key('Tab');
      leaked += await page.eval(`document.activeElement && document.activeElement.closest('#sidebar') ? 1 : 0`);
    }
    t.eq('אף Tab לא נוחת בסרגל המכווץ', leaked, 0);
    await page.eval(`(() => { toggleSide(); })()`);
    await sleep(350);
    const back = await page.eval(`document.getElementById('sidebar').inert`);
    t.ok('הרחבה מחזירה את הסרגל לפעולה', back === false);
  }

  t.section('פס סמלים (opt-in) — נשאר נגיש כשמכווצים');
  {
    const r = await page.eval(`(async () => {
      store.settings.sideRail = true; applySideRail(); toggleSide();
      await new Promise((r) => setTimeout(r, 350));
      const side = document.getElementById('sidebar');
      const w = Math.round(side.getBoundingClientRect().width);
      const rows = [...document.querySelectorAll('.side-nav .nav-row')];
      const out = { w, inert: side.inert, vis: getComputedStyle(side).visibility, titled: rows.every((b) => b.title),
        box: rows.map((b) => { const r = b.getBoundingClientRect(); return Math.round(Math.min(r.width, r.height)); }),
        searchHidden: getComputedStyle(document.querySelector('.side-search')).display === 'none' };
      toggleSide(); store.settings.sideRail = false; applySideRail();
      return out;
    })()`);
    t.eq('רוחב 56px', r.w, 56);
    t.ok('לא inert ולא מוסתר', !r.inert && r.vis === 'visible', r);
    t.ok('לכל סמל תיאור כלי', r.titled);
    t.ok('יעדי לחיצה לפחות 44px', r.box.every((x) => x >= 44), r.box);
    t.ok('החיפוש והשיחות מוסתרים בפס', r.searchHidden);
  }

  t.section('toast מעל חלונית פתוחה');
  {
    const r = await page.eval(`(() => {
      openModal('בדיקה', document.createElement('div'));
      toast('שגיאה בזמן שחלונית פתוחה', true);
      const tt = document.querySelector('#toasts .toast:last-child');
      const b = tt.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      const z = (id) => Number(getComputedStyle(document.getElementById(id)).zIndex);
      const out = { onTop: !!(hit && hit.closest('.toast')), zt: z('toasts'), zm: z('modal'), zp: z('palette'), zd: z('dialog'), zu: z('usageModal'),
        focus: document.activeElement && document.activeElement.className, appInert: document.querySelector('.app').inert };
      closeModal();
      return out;
    })()`);
    t.ok('ההודעה נקלטת מעל החלונית', r.onTop, r);
    t.ok('toast מעל כל שכבה בסולם', r.zt > Math.max(r.zm, r.zp, r.zd, r.zu), r);
    t.ok('הפוקוס נוחת על הכרטיס ולא על ✕', /modal-card/.test(r.focus || ''), r.focus);
    t.ok('האפליקציה inert בזמן חלונית', r.appInert === true);
    const after = await page.eval(`document.querySelector('.app').inert`);
    t.ok('ושוחררה בסגירה', after === false);
  }

  t.section('לוח פקודות — Tab לא דולף');
  {
    const r = await page.eval(`(() => { openPalette(); return document.activeElement.id; })()`);
    t.eq('הפוקוס בשדה הלוח', r, 'paletteInput');
    let outside = 0;
    for (let i = 0; i < 8; i++) {
      await page.key('Tab');
      outside += await page.eval(`document.activeElement && document.activeElement.closest('#palette') ? 0 : 1`);
    }
    t.eq('כל ה-Tab נשארו בלוח', outside, 0);
    await page.key('Escape');
    const closed = await page.eval(`document.getElementById('palette').classList.contains('hidden')`);
    t.ok('Escape סוגר', closed);
  }

  t.section('דיאלוג אישור/הנחיה');
  {
    await page.eval(`{ window.__p1 = confirmDialog({ title: 'למחוק?', body: 'פירוט', danger: true, confirmLabel: 'מחק' }); 0 }`);
    await sleep(80);
    const o = await page.eval(`(() => ({
      hidden: document.getElementById('dialog').classList.contains('hidden'),
      focus: document.activeElement.id, title: document.getElementById('dialogTitle').textContent,
      role: document.getElementById('dialog').getAttribute('role'),
      z: Number(getComputedStyle(document.getElementById('dialog')).zIndex),
      ok: document.getElementById('dialogOk').textContent,
    }))()`);
    t.ok('נפתח', !o.hidden, o);
    t.eq('ברירת מחדל בהרסני: ביטול', o.focus, 'dialogCancel');
    t.eq('alertdialog בהרסני', o.role, 'alertdialog');
    t.eq('כותרת', o.title, 'למחוק?');
    // מלכודת Tab
    let out = 0;
    for (let i = 0; i < 6; i++) { await page.key('Tab'); out += await page.eval(`document.activeElement.closest('#dialog') ? 0 : 1`); }
    t.eq('Tab נשאר בדיאלוג', out, 0);
    await page.key('Escape');
    const v1 = await page.eval(`window.__p1`);
    t.eq('Escape → false', v1, false);
    t.ok('נסגר', await page.eval(`document.getElementById('dialog').classList.contains('hidden')`));

    await page.eval(`{ window.__p2 = confirmDialog({ title: 'להמשיך?' }); 0 }`);
    await sleep(60);
    t.eq('לא-הרסני: הפוקוס על אישור', await page.eval(`document.activeElement.id`), 'dialogOk');
    await page.click('#dialogOk');
    t.eq('אישור → true', await page.eval(`window.__p2`), true);

    await page.eval(`{ window.__p3 = promptDialog({ title: 'שם', value: 'ישן' }); 0 }`);
    await sleep(60);
    t.eq('הנחיה: הפוקוס בשדה', await page.eval(`document.activeElement.id`), 'dialogInput');
    await page.eval(`(() => { const i = document.getElementById('dialogInput'); i.value = 'חדש'; })()`);
    await page.key('Enter');
    t.eq('Enter מחזיר את הערך', await page.eval(`window.__p3`), 'חדש');
    await page.eval(`{ window.__p4 = promptDialog({ title: 'שם' }); 0 }`);
    await sleep(60);
    await page.key('Escape');
    t.eq('ביטול הנחיה → null', await page.eval(`window.__p4`), null);

    // תור: שני דיאלוגים ברצף, לא שניים יחד
    await page.eval(`{ window.__a = confirmDialog({ title: 'א' }); window.__b = confirmDialog({ title: 'ב' }); 0 }`);
    await sleep(60);
    t.eq('הראשון מוצג', await page.eval(`document.getElementById('dialogTitle').textContent`), 'א');
    await page.click('#dialogOk'); await sleep(60);
    t.eq('השני אחרי הראשון', await page.eval(`document.getElementById('dialogTitle').textContent`), 'ב');
    await page.key('Escape'); await sleep(40);
    // הפוקוס חוזר
    await page.eval(`document.getElementById('input').focus()`);
    await page.eval(`{ window.__c = confirmDialog({ title: 'ג' }); 0 }`);
    await sleep(60); await page.key('Escape'); await sleep(40);
    t.eq('הפוקוס חוזר למי שהיה', await page.eval(`document.activeElement.id`), 'input');

    // מעל חלונית: Escape סוגר את הדיאלוג בלבד
    await page.eval(`{ openModal('חלונית', document.createElement('div')); window.__d = confirmDialog({ title: 'מעל' }); 0 }`);
    await sleep(60); await page.key('Escape'); await sleep(40);
    const st = await page.eval(`({ modal: document.getElementById('modal').classList.contains('hidden'), dlg: document.getElementById('dialog').classList.contains('hidden') })`);
    t.ok('הדיאלוג נסגר והחלונית נשארה', st.dlg && !st.modal, st);
    await page.eval(`closeModal()`);
    {
      const src = (await import('node:fs')).readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');   // בלי הערות
      t.ok('אין confirm()/prompt()/alert() מקוריים בקוד', !/(?<![.\w])(?:confirm|prompt|alert)\(/.test(code));
    }
  }

  t.section('כיווניות — רשימות, נתיבים, שמות מודלים');
  {
    const r = await page.eval(`(() => {
      const box = document.createElement('div'); box.className = 'md';
      box.innerHTML = '<ol><li>Second item עם עברית</li></ol><blockquote>quote</blockquote>';
      enhance(box);
      const b = document.createElement('div'); appendBidiText(b, 'ראו קובץ: /home/yali/Downloads/Sol/test/x.js וגם ~/.claude/sol/sol.log או --flag');
      return {
        li: box.querySelector('li').getAttribute('dir'), bq: box.querySelector('blockquote').getAttribute('dir'),
        bdis: [...b.querySelectorAll('bdi')].map((x) => x.textContent), dirs: [...b.querySelectorAll('bdi')].every((x) => x.dir === 'ltr'),
        same: b.textContent === 'ראו קובץ: /home/yali/Downloads/Sol/test/x.js וגם ~/.claude/sol/sol.log או --flag',
      };
    })()`);
    t.eq('li dir=auto', r.li, 'auto');
    t.eq('blockquote dir=auto', r.bq, 'auto');
    t.ok('הנתיבים והדגל עטופים', r.bdis.includes('/home/yali/Downloads/Sol/test/x.js') && r.bdis.includes('~/.claude/sol/sol.log') && r.bdis.includes('--flag'), r.bdis);
    t.ok('כולם ltr', r.dirs);
    t.ok('textContent לא השתנה', r.same);

    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.waitFor('document.querySelector("#model") && document.querySelector("#model").options.length > 2');
    const m = await page.eval(`(() => {
      openModelPicker(document.getElementById('model'));
      const row = [...document.querySelectorAll('.mp-cols .pl-item')].find((e) => /[A-Za-z]{6,}/.test(e.querySelector('.mp-name').textContent));
      const n = row.querySelector('.mp-name');
      n.textContent = 'Very Long Latin Model Name That Cannot Possibly Fit In The Column Width Alpha-Beta-Gamma';
      const rg = document.createRange(); rg.selectNodeContents(n);
      const ink = rg.getBoundingClientRect(), box = n.getBoundingClientRect();
      const out = { dir: n.getAttribute('dir'), cs: getComputedStyle(n).direction, overflow: n.scrollWidth > n.clientWidth,
        startVisible: ink.left >= box.left - 1 && ink.left <= box.left + 2, ta: getComputedStyle(n).textAlign };
      closeModelPicker();
      return out;
    })()`);
    t.eq('dir=auto על שם המודל', m.dir, 'auto');
    t.eq('שם לטיני → ltr', m.cs, 'ltr');
    t.ok('שם ארוך גולש', m.overflow, m);
    t.ok('תחילת השם גלויה (הקטיעה בסוף)', m.startVisible, m);
  }

  t.section('שורת ניווט מגירה בטלפון');
  {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }, { name: 'hover', value: 'none' }] });
    await sleep(300);
    const r0 = await page.eval(`(() => ({ inert: document.getElementById('sidebar').inert, main: document.querySelector('.main').inert,
      pillShown: getComputedStyle(document.getElementById('statusPill')).display !== 'none' }))()`);
    t.ok('מגירה סגורה: הסרגל inert', r0.inert === true, r0);
    t.ok('בטלפון בלי ניתוק הפסיל מוסתר', r0.pillShown === false, r0);
    const r1 = await page.eval(`(() => { toggleSide(); return { main: document.querySelector('.main').inert, side: document.getElementById('sidebar').inert,
      focus: document.activeElement.id, exp: document.getElementById('sideToggle').getAttribute('aria-expanded') }; })()`);
    t.ok('פתוחה: main inert והסרגל פעיל', r1.main === true && r1.side === false, r1);
    t.eq('הפוקוס נכנס למגירה', r1.focus, 'newChat');
    t.eq('aria-expanded=true', r1.exp, 'true');
    await page.key('Escape'); await sleep(350);
    const r2 = await page.eval(`(() => ({ main: document.querySelector('.main').inert, focus: document.activeElement.id,
      exp: document.getElementById('sideToggle').getAttribute('aria-expanded') }))()`);
    t.ok('נסגרה: main פעיל והפוקוס חזר לכפתור', r2.main === false && r2.focus === 'sideToggle' && r2.exp === 'false', r2);
    const off = await page.eval(`(() => { setStatus('', 'מנותק'); const d = getComputedStyle(document.getElementById('statusPill')).display; setStatus('on', 'מחובר'); return d; })()`);
    t.ok('בניתוק הפסיל מופיע גם בטלפון', off !== 'none', off);
  }

  t.section('יעדי מגע ופס שלושה-באחד');
  {
    const r = await page.eval(`(() => {
      const mk = (id, vis) => { const e = document.getElementById(id); e.classList.toggle('hidden', !vis); };
      mk('anonBar', true); mk('limitBar', true);
      return new Promise((res) => setTimeout(() => {
        const stacked = document.body.classList.contains('bars-stacked');
        mk('anonBar', false); mk('limitBar', false);
        setTimeout(() => res({ stacked, after: document.body.classList.contains('bars-stacked') }), 30);
      }, 30));
    })()`);
    t.ok('שני פסים → bars-stacked', r.stacked);
    t.ok('בלי פסים → נעלם', r.after === false);
  }

  t.eq('אין שגיאות קונסולה', page.errors().length, 0);
  if (page.errors().length) console.log(page.errors());
} finally {
  await cleanup();
}

t.done();
