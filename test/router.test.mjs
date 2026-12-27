/**
 * Router (`lib/router.js`): אימות התוכנית שהמודל מחזיר, הגרף, וזרימת ריצה
 * מלאה מול שכבת תהליכים מזויפת: מתכנן → עובדים במקביל → מסירה לתהליך הראשי.
 *
 * התהליכים המזויפים עונים על כל הודעה ב-result, כמו ה-CLI. כך נבדק מה שבאמת
 * שביר כאן: מה עובר לאן, באיזה סדר, ומה קורה כשהמודל מחזיר זבל.
 */
import { runner } from './harness.mjs';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const createRouter = require('../lib/router.js');
const { parsePlanJson, validatePlan, settle, estimate, synthPrompt, sanitizeTable, sanitizeBlock } = createRouter;

const t = runner('Router');

const models = new Map([['a', { efforts: ['low', 'high'] }], ['b', { efforts: [] }]]);
const limits = { maxTasks: 4, maxParallel: 2, maxUsd: 2, autoUsd: 0 };
const task = (id, extra) => ({ id, title: id, prompt: 'do ' + id, model: 'a', ...extra });

// ---------------------------------------------------------------------------
t.section('פענוח JSON מתשובת מודל');
{
  t.eq('בתוך גדר קוד', parsePlanJson('הנה:\n```json\n{"route":"direct"}\n```'), { route: 'direct' });
  t.eq('עם טקסט לפני ואחרי', parsePlanJson('Sure! {"route":"direct"} hope it helps'), { route: 'direct' });
  t.eq('לא JSON', parsePlanJson('אין כאן כלום'), null);
  t.eq('מערך אינו תוכנית', parsePlanJson('[1,2]'), null);
}

t.section('אימות תוכנית');
{
  const ok = validatePlan({ route: 'decompose', tasks: [task('t1'), task('t2', { dependsOn: ['t1'] })] }, { models, limits });
  t.ok('תוכנית תקינה עוברת', ok.ok, ok.errors);
  t.eq('גרף התלויות נשמר', ok.plan.tasks[1].dependsOn, ['t1']);

  const bad = (raw) => validatePlan(raw, { models, limits });
  t.ok('מעגל נדחה', bad({ route: 'decompose', tasks: [task('t1', { dependsOn: ['t2'] }), task('t2', { dependsOn: ['t1'] })] }).errors.some((e) => /cycle/.test(e)));
  t.ok('תלות במשימה שלא קיימת', bad({ route: 'decompose', tasks: [task('t1', { dependsOn: ['zz'] })] }).errors.some((e) => /unknown/.test(e)));
  t.ok('מזהה כפול', bad({ route: 'decompose', tasks: [task('t1'), task('t1')] }).errors.some((e) => /duplicate/.test(e)));
  t.ok('מודל מחוץ לטבלה', bad({ route: 'decompose', tasks: [task('t1', { model: 'nope' })] }).errors.some((e) => /not in the table/.test(e)));
  t.ok('כתיבה נדחית בשלב הזה', bad({ route: 'decompose', tasks: [task('t1', { readOnly: false })] }).errors.some((e) => /read-only/.test(e)));
  t.ok('יותר משימות מהתקרה', bad({ route: 'decompose', tasks: [1, 2, 3, 4, 5].map((i) => task('t' + i)) }).errors.some((e) => /more than/.test(e)));
  t.ok('route לא מוכר', !bad({ route: 'maybe', tasks: [task('t1')] }).ok);

  const fixed = validatePlan({ route: 'decompose', tasks: [task('t1', { effort: 'max', tools: ['Read', 'Bash', 'Edit', 'Grep'] })] }, { models, limits });
  t.eq('רמת חשיבה שהמודל לא מכיר יורדת', fixed.plan.tasks[0].effort, '');
  t.eq('רק כלי קריאה נשארים', fixed.plan.tasks[0].tools, ['Read', 'Grep']);

  const wm = new Map([['a', { efforts: [] }], ['cur', { efforts: [], write: false }]]);
  const w = validatePlan({ route: 'decompose', tasks: [task('t1', { readOnly: false, tools: ['Read', 'Edit', 'Bash'] })] }, { models: wm, limits, canWrite: true });
  t.eq('במאגר git: משימה כותבת עם כלי כתיבה', [w.ok, w.plan && w.plan.tasks[0].readOnly, w.plan && w.plan.tasks[0].tools], [true, false, ['Read', 'Edit', 'Bash', 'Write']]);
  t.eq('כותב בלי Edit מקבל אותו בכל זאת (מתכנן אמיתי שכח)', validatePlan({ route: 'decompose', tasks: [task('t1', { readOnly: false, tools: ['Read'] })] }, { models: wm, limits, canWrite: true }).plan.tasks[0].tools, ['Read', 'Edit', 'Write']);
  t.eq('כלי כתיבה למשימת קריאה נזרקים', validatePlan({ route: 'decompose', tasks: [task('t1', { tools: ['Edit', 'Read'] })] }, { models: wm, limits, canWrite: true }).plan.tasks[0].tools, ['Read']);
  t.ok('מודל שלא יכול לכתוב (Cursor) נדחה למשימה כותבת', /cannot run write/.test(validatePlan({ route: 'decompose', tasks: [task('t1', { model: 'cur', readOnly: false })] }, { models: wm, limits, canWrite: true }).errors));

  const d = validatePlan({ route: 'direct', direct: { model: 'zz', effort: 'high' } }, { models, limits });
  t.ok('direct עם מודל לא מוכר חוזר למתכנן לתיקון, לא נופל אליו בשקט', !d.ok && /not in the table/.test(d.errors));
  const q = validatePlan({ route: 'direct', direct: { model: 'a' }, missingInputs: [{ question: 'איזה סניף?', blocking: true }, { question: '' }] }, { models, limits });
  t.eq('שאלות חסרות: ריקה נזרקת', q.plan.missingInputs.length, 1);
  t.eq('blocking רק כשהוא true במפורש', validatePlan({ route: 'direct', direct: { model: 'a' }, missingInputs: [{ question: 'x', blocking: 'yes' }] }, { models, limits }).plan.missingInputs[0].blocking, false);
}

t.section('גרף: מוכנות ודילוג בשרשרת');
{
  const tasks = [
    { id: 'a', dependsOn: [], status: 'failed' },
    { id: 'b', dependsOn: ['a'], status: 'pending' },
    { id: 'c', dependsOn: ['b'], status: 'pending' },
    { id: 'd', dependsOn: [], status: 'pending' },
    { id: 'e', dependsOn: ['d'], status: 'pending' },
  ];
  const ready = settle(tasks);
  t.eq('מוכנות: רק מה שכל התלויות שלו הצליחו', ready.map((x) => x.id), ['d']);
  t.eq('כישלון מדלג על כל השרשרת', tasks.filter((x) => x.status === 'skipped').map((x) => x.id), ['b', 'c']);
}

t.section('הערכת עלות');
{
  t.eq('בלי מחיר למודל אחד אין הערכה', estimate([{ model: 'a' }, { model: 'b' }], (m) => (m === 'a' ? { in: 3, out: 15 } : null)), null);
  t.eq('עם מחירים', estimate([{ model: 'a' }], () => ({ in: 3, out: 15 })), 0.105);
}

t.section('פרומפט האיחוד');
{
  const p = synthPrompt('שאלה מקורית', { synthesis: 'מזג' }, [
    { id: 't1', title: 'א', model: 'a', status: 'ok', result: 'תוצאה 1' },
    { id: 't2', title: 'ב', model: 'b', status: 'failed', error: 'נפל' },
  ], '');
  t.ok('לא מתחיל בטקסט של המשתמש (ההשלמה מקובץ הסשן מתאימה לפי התחלה)', p.startsWith('[Sol Router'));
  t.ok('כולל את הבקשה, תוצאה וכישלון', p.includes('שאלה מקורית') && p.includes('תוצאה 1') && p.includes('נפל'));
}

t.section('טבלה וכרטיס שמור');
{
  const tb = sanitizeTable({ models: { a: { on: 1, tags: 'מהיר', in: '3', out: -1 } }, limits: { maxParallel: 99, maxUsd: 'x' } });
  t.eq('on רק כ-true אמיתי, מחיר שלילי נזרק', tb.models.a, { on: false, tags: 'מהיר', in: 3, out: null });
  t.eq('תקרות: חיתוך לתקרה וברירת מחדל לערך שבור', [tb.limits.maxParallel, tb.limits.maxUsd], [6, 2]);
  const blk = sanitizeBlock({ id: 'r1', state: 'running', choices: [{ id: 'a' }], tasks: [{ id: 't1', out: 'x'.repeat(10000) }] });
  t.ok('אפשרויות העריכה לא נשמרות', !('choices' in blk));
  t.ok('פלט משימה נחתך', blk.tasks[0].out.length <= 4097);
}

// ---------------------------------------------------------------------------
// ריצה מלאה מול תהליכים מזויפים
// ---------------------------------------------------------------------------
function harness({ plan, failTask, cwd, writer, plannerStatus } = {}) {
  const sessions = new Map();
  const log = { starts: [], frames: [], runTurn: [], writes: [], answers: [], texts: {}, open: 0, maxActive: 0 };
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'router-'));
  const reply = (s, payload) => setImmediate(() => {
    if (!s.relay || !s.child) return;
    const isPlan = s.id.endsWith('~plan');
    if (isPlan && plan == null) return;   // מתכנן שלא עונה לעולם
    // ספק שדוחה: ה-CLI מדווח api_retry וממשיך לנסות (כאן — לנצח)
    if (isPlan && plannerStatus) { s.relay({ kind: 'event', evt: { type: 'system', subtype: 'api_retry', attempt: 1, error_status: plannerStatus, error: 'not_found' } }); return; }
    const text = typeof payload.message.content === 'string' ? payload.message.content : '';
    if (!isPlan && writer && s.child.opts.permissionMode === 'acceptEdits') writer(s.id.split('~').pop(), s.child.opts.cwd);
    if (!isPlan && failTask && s.id.endsWith('~' + failTask)) {
      s.relay({ kind: 'event', evt: { type: 'result', subtype: 'error_during_execution', is_error: true, result: '' } });
      return;
    }
    const result = isPlan ? plan : 'RESULT(' + s.id.split('~').pop() + ') saw: ' + text.slice(0, 400);
    s.relay({ kind: 'event', evt: { type: 'result', subtype: 'success', result, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } } });
  });
  const D = {
    sessions,
    newSession: (id) => { const s = { id, child: null, pendingPerms: new Map(), running: false }; sessions.set(id, s); return s; },
    startChild: (s, opts) => { s.child = { opts }; log.starts.push({ id: s.id, opts }); return true; },
    killChild: (s) => { s.child = null; s.running = false; },
    writeStdin: (s, payload) => { log.writes.push(s.id); log.texts[s.id] = payload.message.content; reply(s, payload); return true; },
    emit: (s, frame) => { log.frames.push(frame); },
    setRunning: (s, v) => {
      s.running = v;
      const active = [...sessions.values()].filter((x) => x.running && x.id.includes('~t')).length;
      log.maxActive = Math.max(log.maxActive, active);
    },
    runTurn: (s, msg) => { log.runTurn.push(msg); return true; },
    openTurn: () => { log.open += 1; },
    drainQueue: () => {},
    models: () => [{ id: 'router' }, { id: 'a', name: 'A', group: 'D', efforts: ['low'] }, { id: 'b', name: 'B', group: 'D', efforts: [] }, { id: 'p', name: 'P', group: 'X', efforts: [] }],
    directGroup: 'D', storeDir: store, atomicWriteSync: (f, d) => fs.writeFileSync(f, d),
    isGodMode: (m) => m === 'god', dbg: () => {}, resolveDir: () => cwd || store, toast: () => {}, cursorPrefix: 'cursor/',
    answerPermission: (s, msg) => { log.answers.push({ s: s && s.id, ...msg }); return true; },
    maxLive: 6, liveCount: () => [...sessions.values()].filter((x) => x.child).length,
  };
  const r = createRouter(D);
  const main = D.newSession('c1');
  return { r, D, log, main };
}
const until = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) return false; await new Promise((res) => setTimeout(res, 5)); }
  return true;
};
const LONG = 'נתח את שלושת המודולים של הפרויקט ותן לי סיכום מאוחד של הסיכונים בכל אחד מהם, כולל המלצות מעשיות לתיקון';
const PLAN = JSON.stringify({
  route: 'decompose', sharedContext: 'ctx-shared',
  tasks: [
    { id: 't1', title: 'אחד', prompt: 'P1', model: 'a', effort: 'low', tools: ['Read'] },
    { id: 't2', title: 'שתיים', prompt: 'P2', model: 'b' },
    { id: 't3', title: 'שלוש', prompt: 'P3', model: 'a', dependsOn: ['t1'] },
  ],
  synthesis: { instructions: 'מזג' },
});

t.section('ריצה מלאה ב-GOD: אישור אוטומטי, תלויות, מקביליות ומסירה');
{
  const { r, log, main, D } = harness({ plan: PLAN });
  r.start(main, { text: LONG, model: 'router', routerModel: 'a', permissionMode: 'god', cwd: '/x' }, null);
  t.eq('הודעת המשתמש שודרה פעם אחת', log.open, 1);
  t.ok('הסשן הראשי מסומן כעסוק', main.running);
  const done = await until(() => log.runTurn.length === 1);
  t.ok('המסירה לתהליך הראשי קרתה', done);
  const turn = log.runTurn[0] || {};
  t.eq('האיחוד רץ על המתכנן, עם דגל פנימי', [turn.model, turn._router], ['a', true]);
  t.ok('האיחוד רואה את שלוש התוצאות', ['RESULT(t1)', 'RESULT(t2)', 'RESULT(t3)'].every((x) => String(turn.text).includes(x)));
  const t3 = log.starts.find((x) => x.id.endsWith('~t3'));
  const t3Prompt = String((log.runTurn[0] || {}).text).split('RESULT(t3) saw: ')[1] || '';
  t.ok('t3 קיבלה את התוצאה של t1', t3Prompt.includes('RESULT(t1)'));
  t.ok('t3 לא רצה לפני ש-t1 הסתיימה (ולכן לא שלוש במקביל)', !!t3 && log.maxActive <= 2);
  const t1 = log.starts.find((x) => x.id.endsWith('~t1'));
  t.ok('לכל עובד רק חלקו מהתקרה (היתרה חלקי מספר המקבילים)', log.starts.filter((x) => /~t\d/.test(x.id)).every((x) => x.opts.maxBudgetUsd <= 2 / 3 + 1e-9), log.starts.map((x) => x.opts.maxBudgetUsd));
  t.eq('עובד: מצב plan, רק הכלים שלו, בלי MCP, חד-פעמי', [t1.opts.permissionMode, t1.opts.tools, t1.opts.mcp, t1.opts.ephemeral], ['plan', ['Read'], [], true]);
  t.eq('עובד בלי כלים מקבל noTools', log.starts.find((x) => x.id.endsWith('~t2')).opts.noTools, true);
  t.eq('המתכנן רץ בלי כלים', log.starts.find((x) => x.id.endsWith('~plan')).opts.noTools, true);
  const last = log.frames.filter((f) => f.kind === 'router').pop().run;
  t.eq('הכרטיס האחרון: מאחד, ארבע קריאות בעלות', [last.state, Math.round(last.cost.usd * 100)], ['synth', 4]);
  t.eq('כל הסשנים הנסתרים נסגרו והריצה שוחררה', [[...D.sessions.keys()], r.has('c1')], [['c1'], false]);
  t.ok('ההערה מסבירה למה לא חיכה לאישור', /GOD/.test(log.frames.filter((f) => f.kind === 'router').find((f) => f.run.state === 'running').run.note));
}

t.section('אישור ידני עם עריכה, ומכשיר שני שמאשר מאוחר');
{
  const { r, log, main } = harness({ plan: PLAN });
  r.start(main, { text: LONG, model: 'router', routerModel: 'a', permissionMode: 'default', cwd: '/x' }, null);
  await until(() => log.frames.some((f) => f.kind === 'router' && f.run.state === 'awaiting'));
  const aw = log.frames.find((f) => f.kind === 'router' && f.run.state === 'awaiting').run;
  t.eq('ממתין לאישור, עם בחירת מודלים מהטבלה', aw.choices.map((c) => c.id), ['a', 'b']);
  t.ok('אף עובד לא הופעל לפני האישור', !log.starts.some((x) => /~t\d/.test(x.id)));
  t.eq('rev ישן נדחה', r.approve('c1', { runId: aw.id, rev: 0, tasks: [] }), 'התוכנית השתנתה במכשיר אחר');
  t.ok('מודל מחוץ לטבלה נדחה בעריכה', /not in the table/.test(r.approve('c1', { runId: aw.id, rev: aw.rev, tasks: [{ id: 't2', model: 'evil' }] })));
  t.eq('אישור עם דילוג ועריכה', r.approve('c1', { runId: aw.id, rev: aw.rev, tasks: [{ id: 't1', skip: true }, { id: 't2', prompt: 'P2-edited' }] }), null);
  t.eq('אישור שני (מכשיר אחר) נדחה', r.approve('c1', { runId: aw.id, rev: aw.rev, tasks: [] }), 'התוכנית כבר לא ממתינה לאישור');
  await until(() => log.runTurn.length === 1);
  const turn = String((log.runTurn[0] || {}).text);
  t.ok('הפרומפט הערוך הגיע לעובד', turn.includes('P2-edited'));
  t.ok('t1 שדולגה לא רצה, ו-t3 שתלויה בה רצה בלי התלות', !log.starts.some((x) => x.id.endsWith('~t1')) && turn.includes('RESULT(t3)'));
}

t.section('מסלול מהיר, תוכנית שבורה, כישלון וביטול');
{
  const fast = harness({ plan: PLAN });
  fast.r.start(fast.main, { text: 'מה השעה?', model: 'router', routerModel: 'b', cwd: '/x' }, null);
  t.eq('הודעה קצרה: ישר למתכנן, בלי עובדים', [fast.log.starts.length, fast.log.runTurn[0] && fast.log.runTurn[0].model], [0, 'b']);

  const broken = harness({ plan: 'not json at all' });
  broken.r.start(broken.main, { text: LONG, model: 'router', routerModel: 'a', cwd: '/x' }, null);
  await until(() => broken.log.runTurn.length === 1);
  const fb = broken.log.runTurn[0] || {};
  t.eq('תוכנית שבורה פעמיים: חזרה למודל יחיד עם הבקשה המקורית', [fb.text, fb.model], [LONG, 'a']);
  t.eq('המתכנן קיבל ניסיון שני באותו תהליך', [broken.log.starts.filter((x) => x.id.endsWith('~plan')).length, broken.log.writes.filter((x) => x.endsWith('~plan')).length], [1, 2]);

  const one = harness({ plan: JSON.stringify({ route: 'decompose', tasks: [{ id: 't1', title: 'x', prompt: 'p', model: 'b' }] }) });
  one.r.start(one.main, { text: LONG, model: 'router', routerModel: 'a', cwd: '/x' }, null);
  await until(() => one.log.runTurn.length === 1);
  t.eq('משימה אחת: בלי איחוד, ישר למודל שלה', (one.log.runTurn[0] || {}).model, 'b');

  const self = harness({ plan: JSON.stringify({ route: 'direct', direct: { model: 'b' } }) });
  self.r.start(self.main, { text: LONG, model: 'router', routerModel: 'p', cwd: '/x' }, null);
  await until(() => self.log.runTurn.length === 1);
  const sys = (self.log.starts.find((x) => x.id.endsWith('~plan')) || {}).opts.systemPrompt || '';
  t.ok('מתכנן שלא הופעל בטבלה לא מופיע בה, ולכן לא בוחר בעצמו', /- b \|/.test(sys) && !/- p \|/.test(sys));
  t.eq('direct מגיע למודל שנבחר', (self.log.runTurn[0] || {}).model, 'b');

  const dead = harness({ plan: PLAN, plannerStatus: 404 });
  const t0 = Date.now();
  dead.r.start(dead.main, { text: LONG, model: 'router', routerModel: 'a', cwd: '/x' }, null);
  await until(() => dead.log.runTurn.length === 1, 3000);
  const dt = dead.log.runTurn[0] || {};
  t.ok('מתכנן שהספק דוחה (404) נעצר מיד, בלי לחכות לעשרה ניסיונות', Date.now() - t0 < 2000);
  t.eq('והחזרה היא למודל ברירת המחדל, לא למתכנן המת', [dt.model, dt.text], ['', LONG]);
  t.ok('הכרטיס אומר למה', /המתכנן נכשל: הספק דוחה את הבקשה \(404/.test(dead.log.frames.filter((f) => f.kind === 'router').pop().run.note));

  const fail = harness({ plan: PLAN, failTask: 't2' });
  fail.r.start(fail.main, { text: LONG, model: 'router', routerModel: 'a', permissionMode: 'god', cwd: '/x' }, null);
  await until(() => fail.log.runTurn.length === 1);
  const ft = String((fail.log.runTurn[0] || {}).text);
  t.ok('משימה שנכשלה פעמיים מסומנת, והאיחוד ממשיך עם השאר', ft.includes('[failed]') && ft.includes('RESULT(t1)'));
  t.eq('הניסיון השני של משימה שנכשלה רץ על מודל המתכנן', fail.log.starts.filter((x) => x.id.endsWith('~t2')).map((x) => x.opts.model), ['b', 'a']);

  const slow = harness({ plan: null });
  slow.r.start(slow.main, { text: LONG, model: 'router', routerModel: 'a', cwd: '/x' }, null);
  t.eq('ביטול באמצע תכנון', slow.r.stop('c1'), true);
  const last = slow.log.frames.filter((f) => f.kind === 'router').pop().run;
  t.eq('הכרטיס מסומן כבוטל והשיחה פנויה', [last.state, slow.main.running], ['cancelled', false]);
  t.eq('אין מסירה אחרי ביטול', slow.log.runTurn.length, 0);
}

t.section('כתיבה מקבילית: worktree לכל כותב, החלה אטומית, התנגשות נשמרת בצד');
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'router-repo-'));
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a1\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b1\nb2\nb3\n');
  g('add', '.'); g('commit', '-qm', 'init');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a1 שלא נשמר\n');   // שינוי של המשתמש שלא נשמר
  const WPLAN = JSON.stringify({ route: 'decompose', tasks: [
    { id: 'w1', title: 'עריכה', prompt: `edit ${repo}/b.txt`, model: 'a', readOnly: false, tools: ['Edit'] },
    { id: 'w2', title: 'קובץ חדש', prompt: 'new c', model: 'a', readOnly: false, tools: ['Write'] },
    { id: 'w3', title: 'מתנגש', prompt: 'edit b too', model: 'a', readOnly: false, tools: ['Edit'] },
    { id: 'r1', title: 'קורא', prompt: 'read', model: 'b' },
  ] });
  const seen = {};
  const writer = (id, dir) => {
    seen[id] = fs.readFileSync(path.join(dir, 'a.txt'), 'utf8');
    if (id === 'w1') fs.writeFileSync(path.join(dir, 'b.txt'), 'b1\nB2 מ-w1\nb3\n');
    if (id === 'w2') fs.writeFileSync(path.join(dir, 'c.txt'), 'חדש\n');
    if (id === 'w3') fs.writeFileSync(path.join(dir, 'b.txt'), 'b1\nB2 מ-w3\nb3\n');
  };
  const { r, log, main } = harness({ plan: WPLAN, cwd: repo, writer });
  r.start(main, { text: LONG, model: 'router', routerModel: 'a', permissionMode: 'default', cwd: repo }, null);
  await until(() => log.frames.some((f) => f.kind === 'router' && f.run.state === 'awaiting'), 5000);
  const aw = log.frames.find((f) => f.kind === 'router' && f.run.state === 'awaiting');
  t.ok('תוכנית עם כתיבה ממתינה לאישור גם כשאין שאלות', !!aw);
  r.approve('c1', { runId: aw.run.id, rev: aw.run.rev, tasks: [] });
  await until(() => log.runTurn.length === 1, 10000);
  const fin = log.frames.filter((f) => f.kind === 'router').pop().run;
  const st = Object.fromEntries(fin.tasks.map((x) => [x.id, x.applied]));
  t.eq('w1 ו-w2 הוחלו, w3 שמתנגש נשמר בצד', [st.w1, st.w2, st.w3, st.r1], ['applied', 'applied', 'conflict', '']);
  t.eq('תיקיית העבודה: העריכה והקובץ החדש נכנסו', [fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), fs.readFileSync(path.join(repo, 'c.txt'), 'utf8')], ['b1\nB2 מ-w1\nb3\n', 'חדש\n']);
  t.eq('השינוי של המשתמש שלא נשמר לא נפגע', fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a1 שלא נשמר\n');
  t.eq('הכותבים התחילו מהמצב הנוכחי, כולל מה שלא נשמר', seen.w1, 'a1 שלא נשמר\n');
  t.eq('ה-index של המשתמש לא נגע', g('diff', '--cached', '--name-only'), '');
  const w3 = fin.tasks.find((x) => x.id === 'w3');
  t.ok('ה-patch של ההתנגשות קיים ואפשר להחיל אותו ידנית', fs.existsSync(w3.patchFile) && /B2 מ-w3/.test(fs.readFileSync(w3.patchFile, 'utf8')));
  t.ok('המאחד יודע מה הוחל ומה לא', /applied to the working tree: b\.txt/.test(log.runTurn[0].text) && /could NOT be applied/.test(log.runTurn[0].text));
  t.eq('עובדי קריאה במצב plan, כותבים ב-acceptEdits', [...new Set(log.starts.filter((x) => /~[wr]\d/.test(x.id)).map((x) => x.id.slice(-2)[0] + ':' + x.opts.permissionMode))].sort(), ['r:plan', 'w:acceptEdits']);
  await until(() => g('worktree', 'list').trim().split('\n').length === 1, 5000);
  t.eq('כל ה-worktrees הוסרו', g('worktree', 'list').trim().split('\n').length, 1);
  const w1Text = log.texts['c1~router~w1'] || '';
  t.ok('נתיב מוחלט למאגר האמיתי הוחלף בעותק של הכותב', !w1Text.includes(repo + '/') && /sol-router-[^/]+\/w1\/b\.txt/.test(w1Text), w1Text.slice(0, 200));
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(w3.patchFile), { recursive: true, force: true });
}

t.section('צ׳אט אנונימי');
{
  const { r, log, main } = harness({ plan: PLAN });
  main.anon = true;
  t.eq('נדחה', r.start(main, { text: LONG, model: 'router', cwd: '/x' }, null), false);
  t.ok('בפריים error שסוגר את התור על המסך, ובלי הודעת משתמש', log.frames.some((f) => f.kind === 'error') && log.open === 0);
}

t.section('«אשר תמיד» חל על כל העובדים בריצה');
{
  const { r, log, main, D } = harness({ plan: null });
  r.start(main, { text: LONG, model: 'router', routerModel: 'a', cwd: '/x' }, null);
  const rule = { toolName: 'Bash', ruleContent: 'npm test:*' };
  const req = { tool_name: 'Bash', input: { command: 'npm test' }, permission_suggestions: [{ type: 'addRules', rules: [rule] }] };
  await until(() => D.sessions.get('c1~router~plan'));
  const planner = D.sessions.get('c1~router~plan');
  planner.relay({ kind: 'permission', id: 'q1', req });
  planner.relay({ kind: 'permission', id: 'q2', req });
  t.eq('שני כרטיסים לפני החוק', log.frames.filter((f) => f.kind === 'permission').length, 2);
  r.remember('c1', [{ type: 'addRules', rules: [rule] }]);
  t.eq('החוק ענה על הכרטיסים הזהים שפתוחים', log.answers.map((a) => a.requestId).sort(), ['plan:q1', 'plan:q2']);
  planner.relay({ kind: 'permission', id: 'q3', req });
  t.ok('בקשה חדשה נענית בלי כרטיס', log.frames.filter((f) => f.kind === 'permission').length === 2 && log.answers.some((a) => a.requestId === 'q3' && a.s === 'c1~router~plan'));
  planner.relay({ kind: 'permission', id: 'q4', req: { ...req, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm:*' }] }] } });
  t.eq('חוק אחר עדיין מגיע ככרטיס', log.frames.filter((f) => f.kind === 'permission').length, 3);
  r.stop('c1');
}

t.section('הרשאה של עובד מוצגת בשיחה ומנותבת חזרה');
{
  const { r, log, main, D } = harness({ plan: null });
  r.start(main, { text: LONG, model: 'router', routerModel: 'a', cwd: '/x' }, null);
  await until(() => D.sessions.get('c1~router~plan'));
  const planner = D.sessions.get('c1~router~plan');
  planner.pendingPerms.set('q1', { tool_name: 'Read' });
  planner.relay({ kind: 'permission', id: 'q1', req: { tool_name: 'Read', input: { file_path: '/etc/x' } } });
  const p = log.frames.find((f) => f.kind === 'permission');
  t.eq('מזהה עם קידומת של העובד', p && p.id, 'plan:q1');
  t.ok('הבקשה רשומה בשיחה, כך שהיא שורדת רענון', main.pendingPerms.has('plan:q1') && main.permFwd.get('plan:q1').id === 'q1');
  r.stop('c1');
  t.ok('ביטול סוגר את הכרטיס', !main.pendingPerms.has('plan:q1') && log.frames.some((f) => f.kind === 'permission_cancel' && f.id === 'plan:q1'));
}

t.done();
