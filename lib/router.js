'use strict';

/* ==========================================================================
   Router: פירוק בקשה לתת-משימות במקביל ואיחודן לתשובה אחת
   --------------------------------------------------------------------------
   Router הוא ערך בבורר המודלים, לא מצב נפרד. השיחה נשארת שיחה רגילה: הודעת
   המשתמש והתשובה המאוחדת נכתבות לתמליל כרגיל, והתהליך הראשי של השיחה הוא
   המאחד. לכן ‎--resume‎, ההיסטוריה והסנכרון בין מכשירים לא משתנים.

   מה שקורה באמצע:
     1. מתכנן (סשן נסתר, בלי כלים) מחזיר תוכנית JSON: גרף של משימות, לכל
        אחת מודל, רמת חשיבה וכלים. השרת לא סומך עליה ומאמת (validatePlan).
     2. כרטיס תוכנית לאישור ולעריכה. GOD, או הערכת עלות מתחת לסף, מאשרים לבד.
     3. כל משימה רצה בסשן נסתר משלה, במקביל ככל שהתלויות והתקרות מרשות.
        משימה שכותבת קבצים רצה ב-git worktree משלה, ובסוף השינויים שלה
        מוחלים על תיקיית העבודה כ-patch אטומי (או נשמרים בצד אם יש התנגשות).
     4. התוצאות נשלחות לתהליך הראשי כתור אחד, והוא כותב את התשובה.

   הסשנים הנסתרים בנויים כמו השחקנים בדואט: מזהה עם ‎~‎ (אי אפשר להירשם אליו
   מבחוץ), והפריימים שלהם עוברים דרך ‎s.relay‎ ולא ישר למסך.
   ========================================================================== */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const execFileP = require('util').promisify(execFile);

const ID = 'router';
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch'];
// רק למשימה עם readOnly:false, שרצה ב-worktree משלה
const WRITE_TOOLS = ['Edit', 'Write', 'Bash'];
const LIMITS = { maxParallel: 3, maxTasks: 8, maxUsd: 2, autoUsd: 0 };
const LIMIT_MAX = { maxParallel: 6, maxTasks: 16, maxUsd: 100, autoUsd: 100 };
const PLAN_TIMEOUT_MS = 3 * 60 * 1000;
const TASK_TIMEOUT_MS = 6 * 60 * 1000;
const FAST_CHARS = 80;          // הודעה קצרה בשורה אחת לא שווה קריאה למתכנן
const RESULT_MAX = 16 * 1024;   // מה שעובר מכל משימה למאחד ולמשימות שתלויות בה
const KEEP_MAX = 4 * 1024;      // מה שנשמר מכל משימה בכרטיס שבתמליל
const LIVE_MAX = 300;           // זנב הטקסט החי שמשודר תוך כדי ריצה
const PUSH_MS = 1500;           // קצב עדכוני ההתקדמות; כל פריים נשמר ביומן ההשלמה
// הערכה גסה לכל משימה, רק כשלכל המודלים בתוכנית יש מחיר בטבלה
const EST_IN = 20000;
const EST_OUT = 3000;

const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; };
const tail = (s, n) => { s = String(s || ''); return s.length > n ? '…' + s.slice(-n) : s; };
const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));

/** JSON מתוך תשובת מודל: בלי גדר קוד, ובלי טקסט שהמודל הוסיף לפניו או אחריו. */
function parsePlanJson(text) {
  const s = String(text || '');
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : s;
  const a = body.indexOf('{');
  const b = body.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const j = JSON.parse(body.slice(a, b + 1));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch { return null; }
}

function normLimits(raw) {
  const out = {};
  for (const k of Object.keys(LIMITS)) {
    const v = num(raw && raw[k]);
    out[k] = v == null ? LIMITS[k] : Math.min(v, LIMIT_MAX[k]);
  }
  out.maxParallel = Math.max(1, Math.round(out.maxParallel));
  out.maxTasks = Math.max(1, Math.round(out.maxTasks));
  return out;
}

function hasCycle(tasks) {
  const done = new Set();
  let moved = true;
  while (moved) {
    moved = false;
    for (const t of tasks) {
      if (!done.has(t.id) && t.dependsOn.every((d) => done.has(d))) { done.add(t.id); moved = true; }
    }
  }
  return done.size < tasks.length;
}

/**
 * מאמת תוכנית שהגיעה ממודל או מעריכה בכרטיס. ‎ctx.models‎ הוא Map ממזהה
 * מודל ל-‎{ efforts }‎, רק של מודלים שמופעלים בטבלה. מחזיר ‎{ ok, plan }‎ או
 * ‎{ ok: false, errors }‎. השגיאות חוזרות למתכנן כמו שהן, ולכן הן קצרות.
 */
function validatePlan(raw, ctx) {
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['the response is not a JSON object'] };
  const models = ctx.models;
  const effortOf = (m, e) => (e && models.has(m) && (models.get(m).efforts || []).includes(e) ? e : '');
  const missingInputs = (Array.isArray(raw.missingInputs) ? raw.missingInputs : []).slice(0, 8)
    .filter((m) => m && typeof m.question === 'string' && m.question.trim())
    .map((m, i) => ({
      id: String(m.id || 'm' + (i + 1)).slice(0, 24),
      question: clip(m.question.trim(), 300),
      blocking: m.blocking === true,
      assumption: clip(typeof m.assumption === 'string' ? m.assumption : '', 300),
    }));
  if (raw.route === 'direct') {
    const d = raw.direct && typeof raw.direct === 'object' ? raw.direct : {};
    // מודל לא מוכר חוזר למתכנן לתיקון; בלי זה הוא היה נופל בשקט למתכנן עצמו
    if (models.size && !models.has(d.model)) return { ok: false, errors: [`direct: model "${d.model || ''}" is not in the table`] };
    const model = models.has(d.model) ? d.model : '';
    return { ok: true, plan: { route: 'direct', direct: { model, effort: effortOf(model, d.effort), reason: clip(d.reason, 300) }, missingInputs } };
  }
  const errors = [];
  if (raw.route !== 'decompose') errors.push('"route" must be "direct" or "decompose"');
  const list = Array.isArray(raw.tasks) ? raw.tasks : [];
  if (!list.length) errors.push('"tasks" is empty');
  if (list.length > ctx.limits.maxTasks) errors.push(`more than ${ctx.limits.maxTasks} tasks`);
  const ids = new Set();
  const tasks = [];
  list.slice(0, ctx.limits.maxTasks).forEach((t, i) => {
    if (!t || typeof t !== 'object') { errors.push(`task #${i + 1} is not an object`); return; }
    const id = String(t.id || '');
    if (!/^[\w-]{1,24}$/.test(id)) errors.push(`task #${i + 1}: invalid id`);
    else if (ids.has(id)) errors.push(`duplicate id ${id}`);
    ids.add(id);
    if (typeof t.prompt !== 'string' || !t.prompt.trim()) errors.push(`${id}: empty prompt`);
    const write = t.readOnly === false;
    if (write && !ctx.canWrite) errors.push(`${id}: every task must be read-only here`);
    if (!models.has(t.model)) errors.push(`${id}: model "${t.model}" is not in the table`);
    else if (write && models.get(t.model).write === false) errors.push(`${id}: model "${t.model}" cannot run write tasks`);
    const c = t.context && typeof t.context === 'object' ? t.context : {};
    tasks.push({
      id,
      title: clip(typeof t.title === 'string' && t.title.trim() ? t.title.trim() : id, 120),
      prompt: clip(typeof t.prompt === 'string' ? t.prompt.trim() : '', 12000),
      dependsOn: Array.isArray(t.dependsOn) ? [...new Set(t.dependsOn.map(String))] : [],
      readOnly: !write,
      model: t.model,
      effort: effortOf(t.model, t.effort),
      // כותב בלי Edit לא יכול לעשות את המשימה שלו; מתכננים שוכחים את זה (נמדד)
      tools: [...new Set([
        ...(Array.isArray(t.tools) ? t.tools.filter((x) => READ_TOOLS.includes(x) || (write && WRITE_TOOLS.includes(x))) : []),
        ...(write ? ['Edit', 'Write'] : []),
      ])],
      files: (Array.isArray(c.files) ? c.files : []).filter((f) => typeof f === 'string' && f.trim()).slice(0, 20),
      fallbackModel: models.has(t.fallbackModel) && t.fallbackModel !== t.model ? t.fallbackModel : '',
    });
  });
  for (const t of tasks) {
    for (const d of t.dependsOn) {
      if (d === t.id) errors.push(`${t.id} depends on itself`);
      else if (!ids.has(d)) errors.push(`${t.id} depends on unknown task ${d}`);
    }
  }
  if (!errors.length && hasCycle(tasks)) errors.push('the dependencies contain a cycle');
  if (errors.length) return { ok: false, errors };
  const syn = raw.synthesis && typeof raw.synthesis === 'object' ? raw.synthesis.instructions : '';
  return {
    ok: true,
    plan: {
      route: 'decompose',
      sharedContext: clip(typeof raw.sharedContext === 'string' ? raw.sharedContext : '', 8000),
      missingInputs, tasks,
      synthesis: clip(typeof syn === 'string' ? syn : '', 2000),
    },
  };
}

/**
 * מסמן כ«דולגה» כל משימה שתלות שלה נכשלה או דולגה (בשרשרת), ומחזיר את
 * המשימות שכל התלויות שלהן הצליחו ושעוד לא יצאו לדרך.
 */
function settle(tasks) {
  const by = new Map(tasks.map((t) => [t.id, t]));
  const st = (id) => (by.get(id) || {}).status;
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of tasks) {
      if (t.status !== 'pending') continue;
      const bad = t.dependsOn.find((d) => st(d) === 'failed' || st(d) === 'skipped');
      if (bad) { t.status = 'skipped'; t.error = `התלות ${bad} לא הושלמה`; changed = true; }
    }
  }
  return tasks.filter((t) => t.status === 'pending' && t.dependsOn.every((d) => st(d) === 'ok'));
}

/** הערכה גסה בדולרים, או null כשלאחד המודלים אין מחיר בטבלה. */
function estimate(tasks, priceOf) {
  let usd = 0;
  for (const t of tasks) {
    const p = priceOf(t.model);
    if (!p) return null;
    usd += (EST_IN * p.in + EST_OUT * p.out) / 1e6;
  }
  return Math.round(usd * 1000) / 1000;
}

function taskPrompt(plan, t, byId) {
  const parts = [];
  if (plan.sharedContext) parts.push('Shared context:\n' + plan.sharedContext);
  for (const d of t.dependsOn) {
    const u = byId.get(d);
    if (u) parts.push(`Result of the earlier task "${u.title}":\n${clip(u.result, RESULT_MAX)}`);
  }
  if (t.files.length) parts.push('Relevant files: ' + t.files.join(', '));
  parts.push('Your task:\n' + t.prompt);
  return parts.join('\n\n');
}

// השורה הראשונה שונה במכוון מהודעת המשתמש: ההשלמה מקובץ הסשן בדפדפן
// (reconcileFromSession) מתאימה תור לפי תחילת הפרומפט, ואסור לה להחליף את
// התשובה המאוחדת בתוכן של תור אחר.
function synthPrompt(userText, plan, tasks, answers) {
  const body = tasks.map((t) => `### ${t.id}: ${t.title} (${t.model}) [${t.status}]\n`
    + (t.status === 'ok' ? clip(t.result, RESULT_MAX) : (t.error || 'no result'))
    + (t.readOnly !== false || t.status !== 'ok' ? ''
      : t.applied === 'applied' ? '\nIts file changes were applied to the working tree: ' + (t.changed || []).join(', ')
        : t.applied === 'conflict' ? `\nIts file changes could NOT be applied (conflict with the working tree or another task). The patch is saved at ${t.patchFile}`
          : '\nIt made no file changes.')).join('\n\n');
  return [
    '[Sol Router · synthesis]',
    'The request below was split into sub-tasks that other models ran in parallel.',
    'Write ONE complete answer to the original request, in the language the user wrote in.',
    'Treat the results as working notes: reconcile contradictions, fill gaps yourself when you can,',
    'and say plainly what is still unknown where a sub-task failed or was skipped.',
    'Do not describe the plan or the sub-tasks unless that genuinely helps the user.',
    plan && plan.synthesis ? 'Planner guidance: ' + plan.synthesis : null,
    answers ? '\nThe user answered these questions before the run:\n' + answers : null,
    '',
    'Original request:',
    '<<<',
    userText,
    '>>>',
    '',
    'Sub-task results:',
    body,
  ].filter((x) => x != null).join('\n');
}

const WORKER_SYSTEM = `You are one worker in a plan that other models run in parallel.
Do only the task you are given. You are read-only: never try to modify files or run commands.
Your output goes to another model that merges every worker's result, not to the user:
report findings, facts and conclusions densely, with file paths and line numbers where relevant.
No greetings, no restating the task.`;

const WRITER_SYSTEM = `You are one worker in a plan that other models run in parallel.
Do only the task you are given. You work in an isolated copy of the repository (your working directory): make the
file changes your task needs there, directly, without asking. Never edit a file outside your copy. Do not commit, and do not touch files outside your task: other workers edit other
files, and your changes are merged into the user's working tree afterwards.
Your final message goes to another model that merges every worker's result, not to the user:
say exactly which files you changed and why, densely. No greetings, no restating the task.`;

function plannerSystem(rows, limits, canWrite) {
  const table = rows.map((r) => `- ${r.id} | ${r.name}`
    + (r.tags ? ' | ' + r.tags : '')
    + (r.efforts.length ? ' | effort: ' + r.efforts.join('/') : '')
    + (r.price ? ` | $${r.price.in}/$${r.price.out} per 1M tokens in/out` : '')).join('\n');
  return `You are the planner of a model router. You never answer the user's request yourself.
You decide whether it should be split into sub-tasks that run in parallel on different models, and you write the plan.

Your goal is cost-efficiency: one user request is spread across several models, each part on the cheapest model and
lowest effort that will still do it well. Simple parts (boilerplate, config, styling, lookups, summaries, routine tests)
go to a small fast model at low effort; hard parts (architecture, tricky logic, debugging, subtle reasoning) go to a
strong model at high effort. Sending everything to one strong model is exactly what the router exists to avoid.

Choose route "decompose" whenever the request has two or more parts that differ in difficulty or can be done
separately: features of an app, modules, files, questions, sources. "One coherent project" is not a reason to stay
direct: split it by files or features, and pin the shared contract (file layout, types, interfaces, names) in
"sharedContext", or make a first task that writes the shared pieces and have the rest depend on it.

Choose route "direct" only for a conversational message, a follow-up, or a single small action with nothing to split.
Even then, pick the cheapest model and lowest effort that fits it, and always set "effort" when the model has levels.

Sub-task rules:
${canWrite ? `- A sub-task is read-only unless it must change files. Set "readOnly": false only for a task that edits files.
  Each such task runs in its own isolated git worktree, and its changes are applied to the user's working tree after
  all tasks finish. Two write tasks must never edit the same file. A task that depends on a write task receives its
  report, not its file changes. Write tasks always get Edit and Write; add "Bash" to "tools" when the task must run
  commands (tests, builds, scripts).`
    : `- Every sub-task is READ-ONLY. It may read files and search; it never edits, writes or runs commands. If the request
  needs file changes, the sub-tasks gather and analyse, and the final answer proposes the changes.`}
- At most ${limits.maxTasks} sub-tasks. Fewer is better.
- Each "prompt" must be self-contained: the worker sees neither the conversation nor the other tasks. Put what every
  worker needs in "sharedContext".
- "dependsOn" lists ids whose results this task needs; their results are passed to it. Keep it empty whenever you can,
  so tasks run in parallel. No cycles.
- "model" must be an id from the table below. Match the model to the sub-task's difficulty, not to the request as a
  whole: a plan where every task uses the same strong model is wrong. "effort" must be one of that model's levels;
  set it on every task, as low as the task allows.
- "tools": any of ${READ_TOOLS.join(', ')}. Give a task only the tools it needs; none for pure reasoning.
- "missingInputs": information you cannot infer and that would change the result. Set "blocking": true only when
  running without it would waste the run; otherwise state the "assumption" you proceed with.
- Write "title" in the language of the user's request.

Available models (where no price is listed, judge cost and strength from the model's family and size):
${table}

Respond with JSON only, no prose and no code fence:
{
  "route": "direct" | "decompose",
  "direct": { "model": "<id>", "effort": "<level>", "reason": "<short>" },
  "sharedContext": "<context every worker needs>",
  "missingInputs": [{ "id": "m1", "question": "<question for the user>", "blocking": false, "assumption": "<what you assume>" }],
  "tasks": [{ "id": "t1", "title": "<short>", "prompt": "<self-contained instructions>", "dependsOn": [], "readOnly": true,
              "model": "<id>", "effort": "<level>", "tools": ["Read", "Grep"], "context": { "files": ["path"] },
              "fallbackModel": "<id>" }],
  "synthesis": { "instructions": "<how to merge the results>" }
}`;
}

/**
 * טבלת המודלים של הראוטר, כפי שנשמרת בדיסק. מזהה מודל לא ידוע לא נמחק: הוא
 * יכול להיות מספק שכבוי כרגע ויחזור.
 */
function sanitizeTable(raw) {
  const models = {};
  const src = raw && raw.models && typeof raw.models === 'object' ? raw.models : {};
  for (const id of Object.keys(src).slice(0, 2000)) {
    const m = src[id];
    if (!id || id.length > 200 || !m || typeof m !== 'object') continue;
    models[id] = {
      on: m.on === true,
      tags: clip(typeof m.tags === 'string' ? m.tags.trim() : '', 200),
      in: num(m.in),
      out: num(m.out),
    };
  }
  return { models, limits: normLimits(raw && raw.limits) };
}

/** כרטיס הראוטר כפי שנשמר בתמליל (sanitizeConv). אפשרויות העריכה לא נשמרות. */
function sanitizeBlock(b) {
  const s = (v, n) => String(v == null ? '' : v).slice(0, n);
  const arr = (v) => (Array.isArray(v) ? v : []);
  return {
    type: 'router', id: s(b.id, 40), state: s(b.state, 16), planner: s(b.planner, 200), note: s(b.note, 300),
    est: num(b.est), at: Number(b.at) || 0, endedAt: Number(b.endedAt) || 0, costAdded: !!b.costAdded,
    cost: { usd: Number(b.cost && b.cost.usd) || 0, in: Number(b.cost && b.cost.in) || 0, out: Number(b.cost && b.cost.out) || 0 },
    direct: b.direct && typeof b.direct === 'object' ? { model: s(b.direct.model, 200), effort: s(b.direct.effort, 20) } : null,
    warnings: arr(b.warnings).slice(0, 10).map((w) => s(w, 300)),
    missing: arr(b.missing).slice(0, 8).filter((m) => m && typeof m === 'object')
      .map((m) => ({ id: s(m.id, 24), question: s(m.question, 300), blocking: !!m.blocking, assumption: s(m.assumption, 300) })),
    tasks: arr(b.tasks).slice(0, LIMIT_MAX.maxTasks).filter((t) => t && typeof t === 'object').map((t) => ({
      id: s(t.id, 24), title: s(t.title, 120), model: s(t.model, 200), effort: s(t.effort, 20), status: s(t.status, 12),
      dependsOn: arr(t.dependsOn).slice(0, 16).map((d) => s(d, 24)), tools: arr(t.tools).slice(0, 8).map((x) => s(x, 20)),
      usd: Number(t.usd) || 0, ms: Number(t.ms) || 0, error: s(t.error, 500), prompt: s(t.prompt, 12001), out: s(t.out, KEEP_MAX + 1),
      readOnly: t.readOnly !== false, applied: s(t.applied, 12), patchFile: s(t.patchFile, 500), auto: Number(t.auto) || 0,
      changed: arr(t.changed).slice(0, 50).map((f) => s(f, 300)),
    })),
  };
}

function createRouter(D) {
  const runs = new Map();   // convId → ריצה פעילה (מהתכנון ועד המסירה לתהליך הראשי)
  const TABLE_FILE = path.join(D.storeDir, 'router-table.json');

  function readTable() {
    try { return sanitizeTable(JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8'))); }
    catch { return sanitizeTable(null); }
  }
  function saveTable(raw) {
    const t = sanitizeTable(raw);
    D.atomicWriteSync(TABLE_FILE, JSON.stringify(t, null, 1));
    return t;
  }

  /**
   * שורות הטבלה שהמתכנן רואה. ברירת המחדל: רק החיבור הישיר מול Anthropic.
   * המתכנן עצמו לא נוסף אם לא הופעל בטבלה: אחרת הוא בוחר בעצמו וזה מבטל את הניתוב.
   */
  function tableRows(table) {
    const out = [];
    for (const m of D.models()) {
      if (!m || !m.id || m.id === ID) continue;
      const e = table.models[m.id];
      if (!(e ? e.on : m.group === D.directGroup)) continue;
      out.push({
        id: m.id, name: m.name || m.id, efforts: m.efforts || [],
        // ל-cursor-agent אין מצב «עריכות בלבד»; ה-force שלו היה מאשר גם פקודות
        write: !String(m.id).startsWith(D.cursorPrefix),
        tags: e ? e.tags : '',
        price: e && e.in != null && e.out != null ? { in: e.in, out: e.out } : null,
      });
    }
    return out;
  }

  const main = (run) => D.sessions.get(run.convId);
  const live = (run) => runs.get(run.convId) === run;
  const actorId = (run, key) => `${run.convId}~router~${key}`;

  function actor(run, key) {
    const id = actorId(run, key);
    let s = D.sessions.get(id);
    if (!s) {
      s = D.newSession(id);
      s.actorRole = 'router';
      s.relay = (frame) => onFrame(run, key, frame);
    }
    return s;
  }
  function dropActor(run, key) {
    const s = D.sessions.get(actorId(run, key));
    if (s) { D.killChild(s); D.sessions.delete(s.id); }
  }

  /* ---------- שידור למסך ---------- */

  function view(run) {
    const full = run.state !== 'running';
    const v = {
      id: run.id, rev: run.rev, state: run.state, planner: run.planner,
      note: run.note || '', est: run.est == null ? null : run.est, cost: run.cost,
      missing: run.missing || [], warnings: run.warnings || [],
      direct: run.direct || null, at: run.at, endedAt: run.endedAt || 0,
      tasks: run.tasks.map((t) => ({
        id: t.id, title: t.title, dependsOn: t.dependsOn, model: t.model, effort: t.effort, tools: t.tools,
        status: t.status, usd: t.usd, ms: t.ms || (t.started ? Date.now() - t.started : 0), error: t.error || '',
        readOnly: t.readOnly, applied: t.applied || '', patchFile: t.patchFile || '', changed: t.changed || [], auto: t.auto || 0,
        // הפרומפט לא משתנה בזמן הריצה, ופריימי ההתקדמות נשמרים ביומן ההשלמה —
        // הלקוח שומר אותו מהפריים הקודם (ראו onRouterFrame)
        ...(full ? { prompt: t.prompt } : {}),
        out: t.status === 'running' ? tail(t.live, LIVE_MAX) : clip(t.result, KEEP_MAX),
      })),
    };
    if (run.state === 'awaiting') v.choices = run.rows.map((r) => ({ id: r.id, name: r.name, efforts: r.efforts }));
    return v;
  }
  function push(run) {
    clearTimeout(run.pushTimer);
    run.pushTimer = null;
    const s = main(run);
    if (s) D.emit(s, { kind: 'router', run: view(run) });
  }
  function pushSoon(run) {
    if (run.pushTimer) return;
    run.pushTimer = setTimeout(() => { run.pushTimer = null; if (live(run)) push(run); }, PUSH_MS);
    run.pushTimer.unref?.();
  }

  /* ---------- קריאה אחת למודל בסשן נסתר ---------- */

  function call(run, key, o) {
    return new Promise((resolve, reject) => {
      const s = actor(run, key);
      if (!s.child) {
        const ok = D.startChild(s, {
          cwd: o.cwd || run.cwd, model: o.model, effort: o.effort || '', permissionMode: o.permissionMode || 'plan',
          systemPrompt: o.system, noTools: !o.tools || !o.tools.length, tools: o.tools,
          maxBudgetUsd: o.budget, ephemeral: true, mcp: [],
        });
        if (!ok) { reject(new Error('הפעלת התהליך נכשלה')); return; }
        // GOD של השיחה חל גם על העובדים; האישורים נאספים לכרטיס GOD של התור
        s.god = run.god;
      }
      const w = {
        text: '', settled: false,
        done(evt) {
          if (w.settled) return;
          const failed = evt.is_error || (evt.subtype && evt.subtype !== 'success');
          const text = typeof evt.result === 'string' && evt.result.trim() ? evt.result : w.text;
          // אורכי result מול הטקסט שנאסף: כך מזהים סוכן שמחזיר את התשובה רק באחד מהם
          D.dbg('router.result', { convId: run.convId, key, lens: [String(evt.result || '').length, w.text.length] });
          if (failed && !text.trim()) { w.fail([evt.result, evt.error].find((x) => typeof x === 'string') || 'התור נכשל ללא פלט'); return; }
          w.settled = true; clearTimeout(w.timer); run.waits.delete(key);
          resolve(text);
        },
        fail(why) {
          if (w.settled) return;
          w.settled = true; clearTimeout(w.timer); run.waits.delete(key);
          reject(new Error(why || 'שגיאת תהליך'));
        },
      };
      w.timer = setTimeout(() => w.fail('לא חזרה תשובה בזמן'), o.timeout);
      run.waits.set(key, w);
      s.turnProduced = false;
      s.limitSignal = null;
      if (!D.writeStdin(s, { type: 'user', message: { role: 'user', content: o.text } })) { w.fail('כתיבה לתהליך נכשלה'); return; }
      D.setRunning(s, true);
    });
  }

  function onFrame(run, key, frame) {
    const w = run.waits.get(key);
    const t = run.tasks.find((x) => x.id === key);
    const label = t ? t.title : 'תכנון';
    const m = main(run);
    switch (frame.kind) {
      case 'event': {
        const evt = frame.evt || {};
        if (evt.type === 'stream_event') {
          const ev = evt.event || {};
          if (t && ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta' && ev.delta.text) {
            t.live = tail((t.live || '') + ev.delta.text, LIVE_MAX * 2);
            pushSoon(run);
          }
        } else if (evt.type === 'system' && evt.subtype === 'api_retry' && w) {
          // ה-CLI מנסה עשר פעמים עם המתנה גדלה (כשלוש דקות). לעובד יש חלופה, ולכן
          // דחייה מהספק (4xx) עוצרת מהר: 429 אחרי כמה ניסיונות, השאר מיד.
          const st = Number(evt.error_status) || 0;
          if (st >= 400 && st < 500 && (evt.attempt || 0) >= (st === 429 ? 4 : 1)) w.fail(`הספק דוחה את הבקשה (${st} ${evt.error || ''})`.trim());
        } else if (evt.type === 'assistant' && evt.message && w) {
          for (const b of (evt.message.content || [])) if (b && b.type === 'text' && b.text) w.text += b.text;
        } else if (evt.type === 'result') {
          addCost(run, t, evt);
          if (w) w.done(evt);
        }
        return;
      }
      // בקשת הרשאה של עובד מוצגת בשיחה עצמה, עם מזהה שמנותב חזרה אליו
      // (ראו permFwd ב-answerPermission). בלי זה העובד היה נתקע עד תום הזמן.
      case 'permission': {
        if (!m) return;
        // חוק «אשר תמיד» שנבחר בכרטיס של עובד אחד חל על כל העובדים בריצה
        if (matchesRule(run, frame.req) && D.answerPermission(D.sessions.get(actorId(run, key)),
          { requestId: frame.id, decision: 'allow', updatedInput: (frame.req && frame.req.input) || {} }, 'Router')) {
          if (t) { t.auto = (t.auto || 0) + 1; pushSoon(run); }
          return;
        }
        const fid = key + ':' + frame.id;
        const req = { ...frame.req, description: `[Router · ${label}] ` + ((frame.req && frame.req.description) || '') };
        if (!m.permFwd) m.permFwd = new Map();
        m.permFwd.set(fid, { s: D.sessions.get(actorId(run, key)), id: frame.id });
        m.pendingPerms.set(fid, req);
        D.emit(m, { kind: 'permission', id: fid, req });
        return;
      }
      case 'permission_cancel': {
        const fid = key + ':' + frame.id;
        if (m && m.permFwd && m.permFwd.delete(fid)) {
          m.pendingPerms.delete(fid);
          D.emit(m, { kind: 'permission_cancel', id: fid });
        }
        return;
      }
      case 'god_allow':
        if (m && frame.entry) {
          D.emit(m, { kind: 'god_allow', entry: { ...frame.entry, id: key + ':' + frame.entry.id, desc: `[${label}] ` + (frame.entry.desc || '') } });
        }
        return;
      case 'god_deny':
        if (m) D.emit(m, { kind: 'god_deny', id: key + ':' + frame.id, tool: frame.tool, text: frame.text, input: frame.input, at: frame.at });
        return;
      case 'limit_stop': if (w) w.fail('המכסה נגמרה: ' + (frame.text || '')); return;
      case 'error': if (w) w.fail(frame.text); return;
      case 'exit': if (w) w.fail('התהליך נסגר (קוד ' + frame.code + ')'); return;
      default:
    }
  }

  const ruleKey = (r) => `${r && r.toolName}|${(r && r.ruleContent) || ''}`;
  // החוק שה-CLI מציע לבקשה החדשה זהה לחוק שכבר אושר. השוואה ולא פענוח: כך
  // הראוטר לעולם לא מתיר יותר ממה שאושר בפועל.
  const suggested = (req) => ((req && req.permission_suggestions) || [])
    .flatMap((x) => (x && x.type === 'addRules' && Array.isArray(x.rules) ? x.rules : []));
  const matchesRule = (run, req) => suggested(req).some((r) => run.allowRules.has(ruleKey(r)));

  /** «אשר תמיד» על כרטיס של עובד: נזכר לכל הריצה, ועונה מיד על כרטיסים זהים שפתוחים. */
  function remember(convId, perms) {
    const run = runs.get(convId);
    const m = D.sessions.get(convId);
    if (!run || !Array.isArray(perms)) return;
    for (const p of perms) if (p && p.type === 'addRules' && Array.isArray(p.rules)) p.rules.forEach((r) => run.allowRules.add(ruleKey(r)));
    if (!m || !m.permFwd) return;
    for (const [fid] of [...m.permFwd]) {
      const req = m.pendingPerms.get(fid);
      if (!matchesRule(run, req)) continue;
      const t = run.tasks.find((x) => x.id === fid.slice(0, fid.indexOf(':')));
      if (D.answerPermission(m, { requestId: fid, decision: 'allow', updatedInput: (req && req.input) || {}, label: 'allow' }, 'Router') && t) t.auto = (t.auto || 0) + 1;
    }
    pushSoon(run);
  }

  /* ---------- worktree לכל משימה שכותבת ---------- */

  const git = (cwd, args) => execFileP('git', args, { cwd, timeout: 120000, maxBuffer: 64 * 1024 * 1024 }).then((r) => r.stdout);
  const gitErr = (e) => String((e && (e.stderr || e.message)) || e).trim().split('\n')[0].slice(0, 300);

  /** תמונת מצב של תיקיית העבודה, כולל שינויים שלא נשמרו בקבצים במעקב, בלי לגעת בה. */
  async function baseOf(run) {
    const snap = (await git(run.git.top, ['stash', 'create'])).trim();
    return snap || (await git(run.git.top, ['rev-parse', 'HEAD'])).trim();
  }
  async function addWorktree(run, t) {
    run.baseP = run.baseP || baseOf(run);
    run.base = await run.baseP;
    // לא תחת ‎~/.claude‎: Claude Code מתייחס לנתיבים שם כהגדרות מוגנות
    run.wtRoot = run.wtRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'sol-router-'));
    const wt = path.join(run.wtRoot, t.id);
    await git(run.git.top, ['worktree', 'add', '--detach', wt, run.base]);
    t.wt = wt;   // רק אחרי שקיים: ביטול באמצע היצירה מנוקה ב-attempt ולא ב-release
    return path.join(wt, run.git.rel);
  }
  async function dropWorktree(run, t) {
    const wt = t.wt;
    if (!wt) return;
    t.wt = null;
    try { await git(run.git.top, ['worktree', 'remove', '--force', wt]); }
    catch { fs.rmSync(wt, { recursive: true, force: true }); await git(run.git.top, ['worktree', 'prune']).catch(() => {}); }
  }
  /** השינויים של העובד כ-patch מול הבסיס; ה-index של ה-worktree נפרד מזה של המשתמש. */
  async function collect(run, t) {
    await git(t.wt, ['add', '-A']);
    t.patch = await git(t.wt, ['diff', '--cached', '--binary', run.base]);
    t.changed = (await git(t.wt, ['diff', '--cached', '--name-only', run.base])).split('\n').filter(Boolean).slice(0, 50);
  }
  /**
   * מחיל את ה-patches אחד אחרי השני. ‎git apply‎ אטומי: או שכל הקובץ נכנס, או
   * ששום דבר לא נוגע בתיקייה. מה שלא נכנס נשמר בצד ונאמר במפורש.
   */
  async function applyWrites(run) {
    const dir = path.join(D.storeDir, 'router-patches');
    for (const t of run.tasks) {
      if (t.readOnly || t.status !== 'ok') continue;
      if (!t.patch || !t.patch.trim()) { t.applied = 'none'; continue; }
      const file = path.join(dir, `${run.id}-${t.id}.patch`);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, t.patch);
      t.patch = '';
      try {
        await git(run.git.top, ['apply', '--check', file]);
        await git(run.git.top, ['apply', file]);
        t.applied = 'applied';
        fs.rmSync(file, { force: true });
      } catch (e) {
        t.applied = 'conflict';
        t.patchFile = file;
        t.error = 'השינויים לא הוחלו: ' + gitErr(e);
      }
    }
  }

  function addCost(run, t, evt) {
    const usd = Number(evt && evt.total_cost_usd) || 0;
    const u = (evt && evt.usage) || {};
    run.cost.usd += usd;
    run.cost.in += (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    run.cost.out += u.output_tokens || 0;
    if (t) t.usd += usd;
  }

  /** סוגר כל מה שהריצה החזיקה: תהליכים, המתנות וכרטיסי הרשאה שהועברו. */
  function release(run) {
    clearTimeout(run.pushTimer);
    run.pushTimer = null;
    for (const w of [...run.waits.values()]) w.fail('בוטל');
    dropActor(run, 'plan');
    for (const t of run.tasks) dropActor(run, t.id);
    const root = run.wtRoot;
    run.wtRoot = null;
    Promise.all(run.tasks.map((t) => dropWorktree(run, t).catch(() => {})))
      .then(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });
    const m = main(run);
    if (m && m.permFwd) {
      for (const fid of m.permFwd.keys()) {
        m.pendingPerms.delete(fid);
        D.emit(m, { kind: 'permission_cancel', id: fid });
      }
      m.permFwd = null;
    }
  }

  /* ---------- מחזור החיים ---------- */

  function start(s, msg, ws) {
    if (s.anon) {
      // error ולא toast: הוא גם סוגר על המסך את התור שנפתח בשליחה
      D.emit(s, { kind: 'error', text: 'Router לא זמין בצ׳אט אנונימי: חלק מהעובדים שלו כותבים קובצי שיחה לדיסק' });
      return false;
    }
    const prev = runs.get(s.id);
    if (prev) { runs.delete(s.id); release(prev); }
    if (D.openTurn(s, msg, ws) === false) return false;
    D.setRunning(s, true);
    const table = readTable();
    const run = {
      id: 'r' + Date.now().toString(36), rev: 1, convId: s.id, state: 'planning', at: Date.now(),
      planner: msg.routerModel || '', msg: { ...msg }, cwd: msg.cwd,
      god: D.isGodMode(msg.permissionMode), limits: table.limits, table, effort: msg.effort || '',
      rows: [], cost: { usd: 0, in: 0, out: 0 }, tasks: [], waits: new Map(), pushTimer: null, allowRules: new Set(), git: null,
    };
    runs.set(s.id, run);
    D.dbg('router.start', { convId: s.id, planner: run.planner });
    const text = String(msg.text || '').trim();
    if (text.length <= FAST_CHARS && !text.includes('\n')) {
      direct(run, run.planner, run.effort, 'בקשה קצרה, בלי פירוק');
      return true;
    }
    push(run);
    // המתכנן עצמו נפל (ולא סתם החזיר תוכנית שבורה): החזרה אליו הייתה נופלת שוב
    plan(run).catch((e) => { if (live(run)) fallback(run, 'המתכנן נכשל: ' + (e.message || e) + '. עונה מודל ברירת המחדל', ''); });
    return true;
  }

  async function plan(run) {
    run.rows = tableRows(run.table);
    const models = new Map(run.rows.map((r) => [r.id, r]));
    // כתיבה רק בתוך מאגר git (בשביל ה-worktree), ולא כשבחרת במצב תכנון
    if (run.msg.permissionMode !== 'plan') {
      const dir = D.resolveDir(run.cwd);
      const top = await git(dir, ['rev-parse', '--show-toplevel']).then((x) => x.trim(), () => '');
      if (top) run.git = { top, rel: path.relative(top, dir) };
    }
    if (!live(run)) return;
    const canWrite = !!run.git;
    const system = plannerSystem(run.rows, run.limits, canWrite);
    const imgs = (run.msg.images || []).length;
    let text = `Working directory: ${run.cwd || '(none)'}\n`
      + (imgs ? `The user attached ${imgs} image(s); only the final merging model will see them.\n` : '')
      + '\nThe user\'s request:\n' + String(run.msg.text || '');
    let res = null;
    for (let attempt = 0; attempt < 2 && !res; attempt++) {
      const out = await call(run, 'plan', { model: run.planner, effort: run.effort, system, text, timeout: PLAN_TIMEOUT_MS });
      if (!live(run)) return;
      const v = validatePlan(parsePlanJson(out), { models, limits: run.limits, canWrite });
      if (v.ok) res = v.plan;
      else {
        D.dbg('router.plan_invalid', { convId: run.convId, errors: v.errors });
        text = 'Your plan was rejected:\n- ' + v.errors.join('\n- ') + '\nRespond again with the corrected JSON only.';
      }
    }
    dropActor(run, 'plan');
    if (!res) { fallback(run, 'המתכנן לא החזיר תוכנית תקינה'); return; }
    run.missing = res.missingInputs;
    if (res.route === 'direct') { direct(run, res.direct.model || run.planner, res.direct.effort, res.direct.reason || 'המתכנן בחר מודל יחיד'); return; }
    if (res.tasks.length === 1) { direct(run, res.tasks[0].model, res.tasks[0].effort, 'משימה אחת, בלי פירוק'); return; }
    adopt(run, res);
    run.warnings = missingFiles(run);
    const priceOf = (id) => (models.get(id) || {}).price || null;
    run.est = estimate(run.tasks, priceOf);
    const blocking = run.missing.some((x) => x.blocking);
    // משימה שכותבת קבצים לא יוצאת לדרך בלי אישור, אלא ב-GOD
    const writes = run.tasks.some((x) => !x.readOnly);
    if (!blocking && run.god) { run.note = 'אושר אוטומטית (GOD)'; execute(run); return; }
    if (!blocking && !writes && run.limits.autoUsd > 0 && run.est != null && run.est <= run.limits.autoUsd) {
      run.note = 'אושר אוטומטית: ההערכה מתחת לסף'; execute(run); return;
    }
    run.state = 'awaiting';
    push(run);
  }

  function adopt(run, p) {
    run.plan = p;
    run.tasks = p.tasks.map((t) => ({ ...t, status: 'pending', usd: 0, ms: 0, error: '', result: '', live: '' }));
  }

  function missingFiles(run) {
    const base = D.resolveDir(run.cwd);
    const out = [];
    for (const t of run.tasks) {
      for (const f of t.files) {
        if (!fs.existsSync(path.resolve(base, f))) out.push(`${t.title}: הקובץ ${f} לא נמצא`);
      }
    }
    return out.slice(0, 10);
  }

  /** אישור מהכרטיס, עם העריכות. מחזיר הודעת שגיאה, או null כשהריצה יצאה לדרך. */
  function approve(convId, cfg) {
    const run = runs.get(convId);
    if (!run || run.state !== 'awaiting' || cfg.runId !== run.id) return 'התוכנית כבר לא ממתינה לאישור';
    // מי שאישר ראשון קובע; אישור שני ממכשיר אחר מגיע עם rev ישן
    if (Number(cfg.rev) !== run.rev) return 'התוכנית השתנתה במכשיר אחר';
    const edits = new Map((Array.isArray(cfg.tasks) ? cfg.tasks : [])
      .filter((e) => e && typeof e === 'object').map((e) => [String(e.id), e]));
    const kept = run.tasks.filter((t) => !(edits.get(t.id) || {}).skip);
    const keep = new Set(kept.map((t) => t.id));
    const answers = (Array.isArray(run.missing) ? run.missing : [])
      .map((q) => [q, cfg.answers && typeof cfg.answers[q.id] === 'string' ? cfg.answers[q.id].trim().slice(0, 2000) : ''])
      .filter(([, a]) => a)
      .map(([q, a]) => `- ${q.question} → ${a}`).join('\n');
    if (run.missing.some((q) => q.blocking && !(cfg.answers && String(cfg.answers[q.id] || '').trim()))) {
      return 'יש שאלה חוסמת שעוד לא נענתה';
    }
    const raw = {
      route: 'decompose',
      sharedContext: run.plan.sharedContext + (answers ? '\n\nThe user answered:\n' + answers : ''),
      missingInputs: run.missing,
      synthesis: { instructions: run.plan.synthesis },
      tasks: kept.map((t) => {
        const e = edits.get(t.id) || {};
        return {
          ...t,
          model: typeof e.model === 'string' ? e.model : t.model,
          effort: typeof e.effort === 'string' ? e.effort : t.effort,
          prompt: typeof e.prompt === 'string' ? e.prompt : t.prompt,
          dependsOn: t.dependsOn.filter((d) => keep.has(d)),
          context: { files: t.files },
        };
      }),
    };
    const v = validatePlan(raw, { models: new Map(run.rows.map((r) => [r.id, r])), limits: run.limits, canWrite: !!run.git });
    if (!v.ok) return v.errors.join(' · ');
    run.answers = answers;
    adopt(run, v.plan);
    run.rev += 1;
    run.note = 'אושר';
    execute(run);
    return null;
  }

  function execute(run) {
    run.state = 'running';
    D.dbg('router.run', { convId: run.convId, tasks: run.tasks.length, est: run.est });
    push(run);
    pump(run);
  }

  function pump(run) {
    if (!live(run) || run.state !== 'running') return;
    const ready = settle(run.tasks);
    const active = run.tasks.filter((t) => t.status === 'running').length;
    // התקרה הכללית של תהליכים חיים חלה גם כאן; בלעדיה startChild היה סוגר
    // תהליכים רדומים של שיחות אחרות כדי לפנות מקום לעובדים
    let room = Math.min(run.limits.maxParallel - active, D.maxLive - D.liveCount());
    if (room < 1 && !active) room = 1;
    for (const t of ready) {
      if (room < 1) break;
      if (run.cost.usd >= run.limits.maxUsd) { t.status = 'skipped'; t.error = 'הגיע לתקרת העלות של הריצה'; continue; }
      room -= 1;
      runTask(run, t);
    }
    if (!run.tasks.some((t) => t.status === 'running')) settle(run.tasks);
    if (run.tasks.every((t) => t.status !== 'pending' && t.status !== 'running')) {
      synth(run).catch((e) => fallback(run, 'החלת השינויים נכשלה: ' + (e.message || e)));
      return;
    }
    push(run);
  }

  async function runTask(run, t) {
    t.status = 'running';
    t.started = Date.now();
    t.live = '';
    const text = taskPrompt(run.plan, t, new Map(run.tasks.map((x) => [x.id, x])));
    const attempt = async (model) => {
      // כותב: worktree נקי בכל ניסיון, כדי שניסיון שנכשל באמצע לא ישאיר חצי עריכה
      const cwd = t.readOnly ? run.cwd : await addWorktree(run, t);
      if (!live(run)) { await dropWorktree(run, t); throw new Error('בוטל'); }
      return call(run, t.id, {
        model, effort: model === t.model ? t.effort : '', tools: t.tools, cwd,
        // נתיב מוחלט למאגר האמיתי היה עוקף את ה-worktree, וב-GOD גם בלי לשאול
        text: t.readOnly ? text : text.split(run.git.top).join(t.wt) + `\n\nYour copy of the repository is ${t.wt}. Edit files only there.`,
        system: t.readOnly ? WORKER_SYSTEM : WRITER_SYSTEM,
        permissionMode: t.readOnly ? 'plan' : (run.god ? run.msg.permissionMode : 'acceptEdits'),
        // כמה עובדים רצים יחד, ולכל אחד רק החלק שלו מהיתרה; אחרת התקרה נחצית פי maxParallel
        budget: Math.max(0.05, (run.limits.maxUsd - run.cost.usd) / run.limits.maxParallel), timeout: TASK_TIMEOUT_MS,
      });
    };
    try {
      t.result = await attempt(t.model);
      if (!t.readOnly) await collect(run, t);
      t.status = 'ok';
    } catch (e) {
      if (!live(run)) return;
      // ניסיון שני בתהליך נקי, על מודל הגיבוי אם המתכנן הגדיר כזה
      dropActor(run, t.id);
      await dropWorktree(run, t);
      t.error = String(e.message || e);
      t.live = '';
      push(run);
      // ניסיון שני על מודל אחר: הגיבוי שהמתכנן קבע, ואם אין, המתכנן עצמו
      const second = t.fallbackModel || (t.model !== run.planner ? run.planner : t.model);
      try {
        t.result = await attempt(second);
        if (!t.readOnly) await collect(run, t);
        t.status = 'ok';
        t.error = '';
        t.model = second;
      } catch (e2) {
        t.status = 'failed';
        t.error = String(e2.message || e2);
      }
    }
    if (!live(run)) return;
    t.ms = Date.now() - t.started;
    dropActor(run, t.id);
    await dropWorktree(run, t);
    pump(run);
  }

  async function synth(run) {
    if (!run.tasks.some((t) => t.status === 'ok')) { fallback(run, 'אף משימה לא הצליחה'); return; }
    if (run.tasks.some((t) => !t.readOnly && t.status === 'ok')) {
      run.state = 'applying';
      push(run);
      await applyWrites(run);
      if (!live(run)) return;
    }
    run.state = 'synth';
    handOff(run, { model: run.planner, effort: run.effort, text: synthPrompt(run.msg.text || '', run.plan, run.tasks, run.answers) });
  }

  function direct(run, model, effort, why) {
    run.state = 'direct';
    run.direct = { model, effort: effort || '' };
    run.note = why;
    handOff(run, { model, effort: effort || '' });
  }

  function fallback(run, why, model = run.planner) {
    if (!live(run)) return;
    D.dbg('router.fallback', { convId: run.convId, why });
    release(run);
    run.state = 'fallback';
    run.note = model === run.planner ? why + '. עובר למודל יחיד' : why;
    const ok = run.tasks.filter((t) => t.status === 'ok');
    handOff(run, ok.length
      ? { model, text: synthPrompt(run.msg.text || '', run.plan, run.tasks, run.answers) }
      : { model, effort: model === run.planner ? run.effort : '' });
  }

  /** מסירה לתהליך הראשי של השיחה. מכאן זה תור רגיל: זרם, תוצאה, תור הבא. */
  function handOff(run, over) {
    release(run);
    runs.delete(run.convId);
    run.endedAt = Date.now();
    const s = main(run);
    if (!s) return;
    push(run);
    // runTurn מפעיל מחדש תהליך שממתין להחלפה רק כשהשיחה לא באמצע תור. הדגל
    // הודלק כאן בשביל הראוטר, ולא בשביל ה-CLI, ולכן הוא יורד בלי שידור:
    // runTurn מדליק אותו שוב מיד, והמסכים לא רואים הבהוב.
    s.running = false;
    const ok = D.runTurn(s, { ...run.msg, ...over, _router: true });
    if (!ok) {
      setImmediate(() => D.drainQueue(s));
      run.state = 'failed';
      run.note = 'הפעלת המודל שעונה נכשלה';
      push(run);
    }
  }

  /** ביטול מבחוץ («עצור», מחיקת שיחה, סגירה). מחזיר true כשהייתה ריצה. */
  function stop(convId) {
    const run = runs.get(convId);
    if (!run) return false;
    runs.delete(convId);
    release(run);
    run.state = 'cancelled';
    run.note = 'בוטל';
    run.endedAt = Date.now();
    for (const t of run.tasks) if (t.status === 'pending' || t.status === 'running') { t.status = 'skipped'; t.error = 'בוטל'; }
    const s = main(run);
    if (s) {
      push(run);
      D.setRunning(s, false);
      setImmediate(() => D.drainQueue(s));
    }
    return true;
  }

  return { ID, start, approve, stop, remember, has: (id) => runs.has(id), readTable, saveTable };
}

module.exports = createRouter;
Object.assign(module.exports, {
  ID, parsePlanJson, validatePlan, settle, estimate, synthPrompt, sanitizeTable, sanitizeBlock,
});
