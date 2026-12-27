/**
 * Router בדפדפן אמיתי: הערך בבורר, בחירת המתכנן, כרטיס התוכנית (אישור ועריכה),
 * ההתקדמות החיה, העלות שנספרת פעם אחת, והכרטיס השמור בתמליל.
 *   node test/router-card.test.mjs
 */
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

if (!findBrowser()) {
  console.log('\nכרטיס Router\n  ⚠ אין דפדפן מבוסס-Chromium — מדלג\n');
  process.exit(0);
}

const t = runner('כרטיס Router');
const CONV = {
  id: 'rt-seed', title: 'ראוטר', cwd: '/tmp', draft: '', cost: 1, createdAt: Date.now() - 5000, updatedAt: Date.now(), rev: 1,
  messages: [
    { role: 'user', text: 'שאלה ישנה' },
    { role: 'assistant', model: 'router', blocks: [
      { type: 'router', id: 'rold', state: 'synth', planner: 'claude-haiku-4-5-20251001', note: 'אושר', cost: { usd: 0.2, in: 1, out: 1 }, costAdded: true,
        tasks: [{ id: 't1', title: 'סקירה ישנה', model: 'claude-haiku-4-5-20251001', status: 'ok', out: '**ממצא** ישן', prompt: 'p', usd: 0.1, ms: 3000, dependsOn: [], tools: [] }] },
      { type: 'text', text: 'התשובה המאוחדת' },
    ] },
  ],
};
const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: [CONV] });
const br = await launch({ width: 1280, height: 900 });
const page = await newPage(br);
process.on('exit', () => srv.stop());

const H = 'claude-haiku-4-5-20251001';
const task = (id, status, extra) => ({ id, title: 'משימה ' + id, model: H, effort: '', dependsOn: [], tools: ['Read'], status, usd: 0, ms: 0, error: '', out: '', ...extra });
const frame = (run) => `handleServer({ kind: 'router', convId: 'rt-seed', seq: ++window.__seq, run: ${JSON.stringify(run)} })`;

try {
  await page.goto(srv.url);
  await page.waitFor('typeof onRouterFrame === "function" && storeReady && store.convs.length > 0 && CONFIG.models.length > 0 && lastBoot && !syncing');
  await page.eval(`(async () => {
    await ensureLoaded('rt-seed'); activeId = 'rt-seed'; renderConversation(); renderConvList();
    window.__seq = subSeq; window.__sent = [];
    ws.send = (raw) => { window.__sent.push(JSON.parse(raw)); };
  })()`);

  t.section('הבורר');
  const picker = await page.eval(`(() => ({
    inMain: [...$('model').options].some((o) => o.value === 'router'),
    group: ([...$('model').options].find((o) => o.value === 'router') || {}).parentElement.label,
    inRouterSel: (() => { const s = document.createElement('select'); fillModelOptions(s); return [...s.options].some((o) => o.value === 'router'); })(),
  }))()`);
  t.ok('Router מופיע בבורר הראשי', picker.inMain);
  t.ok('בקבוצה משלו', /^Router/.test(picker.group), picker.group);
  t.ok('לא בבוררים אחרים (תזמון, דואט, מתכנן)', !picker.inRouterSel);

  const chosen = await page.eval(`(() => {
    openModelPicker($('model'));
    pickModel(mpState.items.findIndex((x) => x.value === 'router'));
    const second = mpState && mpState.sel === routerSel;
    pickModel(mpState.items.findIndex((x) => x.value === '${H}'));
    return { second, model: $('model').value, planner: activeConv().routerModel, label: $('model')._mpBtn.textContent,
      payload: turnPayloadExtras().routerModel };
  })()`);
  t.ok('בחירה ב-Router פותחת מיד את בחירת המתכנן', chosen.second);
  t.eq('המתכנן נשמר על השיחה ונשלח עם ההודעה', [chosen.model, chosen.planner, chosen.payload], ['router', H, H]);
  t.ok('הכפתור מראה גם את המתכנן', /Router · .*Haiku/.test(chosen.label), chosen.label);

  t.section('כרטיס תוכנית: אישור ועריכה');
  await page.eval(`(() => {
    streamOwnerId = 'rt-seed'; subId = 'rt-seed'; live = null; setBusy(true);
    ${frame({ id: 'r1', rev: 1, state: 'planning', planner: H, note: '', est: null, cost: { usd: 0, in: 0, out: 0 }, missing: [], warnings: [], tasks: [] })};
    ${frame({ id: 'r1', rev: 1, state: 'awaiting', planner: H, note: '', est: 0.05, cost: { usd: 0.01, in: 0, out: 0 },
      missing: [{ id: 'm1', question: 'איזה סניף?', blocking: true, assumption: '' }], warnings: ['משימה t2: הקובץ x.js לא נמצא'],
      choices: [{ id: H, name: 'Haiku', efforts: [] }, { id: 'claude-opus-5-5', name: 'Opus', efforts: ['high'] }],
      tasks: [task('t1', 'pending', { prompt: 'P1' }), task('t2', 'pending', { prompt: 'P2', dependsOn: ['t1'] })] })};
  })()`);
  const card = await page.eval(`(() => {
    const c = document.querySelectorAll('.router-card[data-router-id="r1"]');
    const el = c[0];
    return { count: c.length, state: el.querySelector('.router-state').textContent, rows: el.querySelectorAll('.router-task').length,
      selects: el.querySelectorAll('.rt-model').length, warn: el.querySelector('.router-warn').textContent,
      q: !!el.querySelector('[data-q="m1"]'), btns: [...el.querySelectorAll('.perm-actions button')].map((b) => b.textContent),
      first: live.contentEl.firstElementChild === el, est: el.querySelector('.router-meta').textContent };
  })()`);
  t.eq('כרטיס אחד, מוחלף ולא משוכפל', card.count, 1);
  t.eq('מצב ומשימות', [card.state, card.rows, card.selects], ['ממתין לאישור', 2, 2]);
  t.ok('אזהרה ושאלה חוסמת עם שדה תשובה', /x\.js/.test(card.warn) && card.q);
  t.eq('כפתורים', card.btns, ['הרץ את התוכנית', 'בטל', 'טבלת מודלים']);
  t.ok('בראש התשובה', card.first);
  t.ok('הערכת עלות מוצגת', /הערכה/.test(card.est), card.est);

  const sent = await page.eval(`(() => {
    const el = document.querySelector('.router-card[data-router-id="r1"]');
    el.querySelector('[data-q="m1"]').value = 'main';
    const r2 = el.querySelector('.router-task[data-task="t2"]');
    r2.querySelector('.rt-model').value = 'claude-opus-5-5';
    r2.querySelector('.rt-prompt').value = 'P2 ערוך';
    el.querySelector('.router-task[data-task="t1"] .rt-on').checked = false;
    el.querySelector('.perm-actions .pbtn.allow').click();
    return window.__sent.filter((m) => m.type === 'router_approve').pop();
  })()`);
  t.eq('האישור שולח את העריכות, התשובות וה-rev', sent && sent.cfg, {
    runId: 'r1', rev: 1,
    tasks: [{ id: 't1', skip: true, model: H, prompt: 'P1' }, { id: 't2', skip: false, model: 'claude-opus-5-5', prompt: 'P2 ערוך' }],
    answers: { m1: 'main' },
  });

  t.section('התקדמות חיה ועלות');
  const progress = await page.eval(`(() => {
    const before = activeConv().cost;
    document.querySelector('.router-task[data-task="t2"]').open = true;
    ${frame({ id: 'r1', rev: 2, state: 'running', planner: H, note: 'אושר', est: 0.05, cost: { usd: 0.02, in: 0, out: 0 }, missing: [], warnings: [],
      tasks: [task('t2', 'running', { out: 'חלק מהתשובה…', ms: 4000 })] })};
    const el = document.querySelector('.router-card[data-router-id="r1"]');
    const b = live.msgObj.blocks.find((x) => x.type === 'router');
    return { state: el.querySelector('.router-state').textContent, open: el.querySelector('.router-task[data-task="t2"]').open,
      prompt: b.tasks[0].prompt, cost: activeConv().cost - before, editors: el.querySelectorAll('.rt-prompt').length };
  })()`);
  t.eq('מצב רץ, בלי עורכים', [progress.state, progress.editors], ['מריץ משימות', 0]);
  t.ok('משימה שפתחת נשארת פתוחה', progress.open);
  t.eq('הפרומפט נשמר מהפריים הקודם', progress.prompt, 'P2');
  t.eq('אין חיוב עלות באמצע', progress.cost, 0);

  const done = await page.eval(`(() => {
    const before = activeConv().cost;
    const fin = ${JSON.stringify({ id: 'r1', rev: 2, state: 'synth', planner: H, note: 'אושר', est: 0.05, cost: { usd: 0.3, in: 0, out: 0 }, missing: [], warnings: [],
      tasks: [task('t2', 'ok', { out: '## ממצא\\nהכול **תקין**', prompt: 'P2', usd: 0.2, ms: 9000, readOnly: false, applied: 'conflict', changed: ['b.txt'], patchFile: '/p/r1-t2.patch', auto: 2 })] })};
    handleServer({ kind: 'router', convId: 'rt-seed', seq: ++window.__seq, run: fin });
    handleServer({ kind: 'router', convId: 'rt-seed', seq: ++window.__seq, run: fin });
    const el = document.querySelector('.router-card[data-router-id="r1"]');
    return { added: Math.round((activeConv().cost - before) * 100), md: !!el.querySelector('.rt-body .md strong'),
      status: el.querySelector('.rt-status').textContent, busy, meta: el.querySelector('.rt-meta').textContent,
      applied: el.querySelector('.rt-body .router-warn') && el.querySelector('.rt-body .router-warn').textContent,
      tokens: el.querySelector('.router-meta').textContent };
  })()`);
  t.ok('משימה כותבת מסומנת, עם אישורים לפי חוק', /כותב קבצים/.test(done.meta) && /2 אישורים/.test(done.meta), done.meta);
  t.ok('התנגשות מוצגת עם הקבצים וה-patch', /התנגשות/.test(done.applied) && /b\.txt/.test(done.applied) && /r1-t2\.patch/.test(done.applied), done.applied);
  t.eq('העלות של המתכנן והעובדים נספרת פעם אחת', done.added, 30);
  t.ok('הפלט מרונדר כ-markdown', done.md);
  t.eq('סטטוס משימה', done.status, '✓ הושלם');
  t.ok('התור עוד פתוח: האיחוד זורם אחרי הכרטיס', done.busy);

  t.section('ביטול סוגר את התור על המסך');
  const cancelled = await page.eval(`(() => {
    live = null;
    ${frame({ id: 'r2', rev: 1, state: 'cancelled', planner: H, note: 'בוטל', est: null, cost: { usd: 0, in: 0, out: 0 }, missing: [], warnings: [], tasks: [task('t1', 'skipped', { error: 'בוטל' })] })};
    return { busy, card: !!document.querySelector('.router-card[data-router-id="r2"]') };
  })()`);
  t.eq('כרטיס בוטל ואין עוד «עובד…»', [cancelled.card, cancelled.busy], [true, false]);

  t.section('תמליל שמור וטבלת המודלים');
  const hist = await page.eval(`(() => {
    live = null; streamOwnerId = null; renderConversation();
    const el = document.querySelector('.router-card[data-router-id="rold"]');
    return { shown: !!el, buttons: el.querySelectorAll('.perm-actions').length, title: el.querySelector('.rt-title').textContent };
  })()`);
  t.eq('כרטיס שמור מצויר בלי כפתורים', [hist.shown, hist.buttons, hist.title], [true, 0, 'סקירה ישנה']);

  await page.eval('openRouterTable()');
  await page.waitFor(`!$('modal').classList.contains('hidden') && document.querySelectorAll('.router-models tbody tr').length > 0`);
  const tbl = await page.eval(`(() => {
    const rows = [...document.querySelectorAll('.router-models tbody tr')];
    const haiku = rows.find((r) => r.dataset.id === '${H}');
    return { n: rows.length, hasRouter: rows.some((r) => r.dataset.id === 'router'), haikuOn: haiku && haiku.querySelector('.rm-on').checked,
      limits: document.querySelectorAll('.router-limits input').length };
  })()`);
  t.ok('שורה לכל מודל, בלי Router עצמו', tbl.n > 0 && !tbl.hasRouter);
  t.ok('החיבור הישיר פעיל כברירת מחדל', tbl.haikuOn);
  t.eq('ארבע תקרות', tbl.limits, 4);
  const saved = await page.eval(`(async () => {
    const haiku = document.querySelector('.router-models tr[data-id="${H}"]');
    haiku.querySelector('.rm-tags').value = 'מהיר וזול';
    haiku.querySelector('.rm-in').value = '1';
    haiku.querySelector('.rm-out').value = '5';
    document.querySelector('.router-limits input[data-k="autoUsd"]').value = '0.25';
    document.querySelector('.router-table .pbtn.allow').click();
    for (let i = 0; i < 100 && !$('modal').classList.contains('hidden'); i++) await new Promise((r) => setTimeout(r, 20));
    return (await fetch('/api/router/table')).json();
  })()`);
  t.eq('נשמר בשרת', [saved.models[H], saved.limits.autoUsd], [{ on: true, tags: 'מהיר וזול', in: 1, out: 5 }, 0.25]);
  t.ok('רק מה שהשתנה נכתב', Object.keys(saved.models).length === 1, Object.keys(saved.models));

  t.eq('אין שגיאות בקונסול', page.errors().map((e) => e.text || e), []);
} finally {
  try { await page.close(); } catch {}
  try { await br.close(); } catch {}
  srv.stop();
}
t.done();
