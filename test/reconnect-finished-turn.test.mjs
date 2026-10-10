/**
 * חזרה אחרי ניתוק כשהתור הסתיים בזמן שהמכשיר לא היה מחובר.
 *   node test/reconnect-finished-turn.test.mjs
 *
 * מקרה אמיתי (10.10.2026, שיחה mv1auorltv4sr): הטלפון נותק באמצע תור (המסך
 * כבה), התור הסתיים בשרת כשאף מכשיר לא היה מנוי — ולכן אף אחד לא כתב אותו
 * לדיסק. היומן (3000 פריימים) כבר חתך את user_msg של התור, ה-reset חזר עם
 * frames:0, והלקוח הסיק מ"אין תור רץ" ש"השרת עלה מחדש" ושמר חצי תשובה עם
 * כרטיס server_restart. גם רענון לא הציג את התשובה.
 *
 * כאן: (1) הלוגיקה של השרת — היומן שומר את התור שלא נשמר, ה-reset משלים
 * אותו גם כשהוא כבר לא רץ; (2) הלקוח — חיתוך הזנב מהדיסק לפני ההשלמה (בלי
 * כפילות) ו"השרת עלה מחדש" רק כשמזהה ההפעלה השתנה; (3) שרת אמיתי שעולה פעמיים
 * מחזיר מזהה הפעלה שונה.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runner, slice } from './harness.mjs';

const require = createRequire(import.meta.url);
const { resetReplaySince, unsavedLost, trimCount } = require('../lib/subscribe-replay.js');

const t = runner('חזרה אחרי ניתוק — תור שהסתיים בזמן שהמכשיר היה מנותק');

// ---------------------------------------------------------------- שרת (מדומה)
/** אותם כללים כמו emit/setRunning/PUT ב-server.js, על סשן בזיכרון. */
function makeSession(max = 3000, hard = 60000) {
  const s = { seq: 0, log: [], running: false, unsavedFrom: null, endSeq: 0, subs: 1 };
  s.emit = (f) => {
    s.seq++;
    const out = { ...f, seq: s.seq };
    s.log.push(out);
    const start = s.log.find((x) => x.kind === 'user_msg' && x.seq === s.unsavedFrom);
    if (out.kind === 'user_msg' && (s.unsavedFrom == null || !start)) s.unsavedFrom = out.seq;
    if (out.kind === 'busy' && !out.running) s.endSeq = out.seq;
    const cut = trimCount(s.log, max, s.unsavedFrom, hard);
    if (cut) s.log.splice(0, cut);
  };
  s.turn = (text, deltas) => {
    if (s.subs && s.unsavedFrom == null) s.log.length = 0;
    s.emit({ kind: 'user_msg', text, nonce: 'n-' + text });
    s.running = true; s.emit({ kind: 'busy', running: true });
    for (let i = 0; i < deltas; i++) s.emit({ kind: 'event', evt: { type: 'stream_event', i } });
    s.emit({ kind: 'event', evt: { type: 'result', subtype: 'success' } });
    s.running = false; s.emit({ kind: 'busy', running: false });
  };
  s.put = (seenSeq) => {
    if (!s.running && s.unsavedFrom != null && s.endSeq >= s.unsavedFrom && seenSeq >= s.endSeq) s.unsavedFrom = null;
  };
  return s;
}

t.section('תור ארוך מהיומן שהסתיים כשאף מכשיר לא היה מחובר');
{
  const s = makeSession();
  s.turn('ראשון', 10); s.put(s.seq);            // תור קודם שנשמר כרגיל
  s.subs = 0;                                    // הטלפון כבה באמצע התור הבא
  s.turn('תשאיר הכל', 3300);                     // ~3300 פריימים, כמו במקרה האמיתי
  const since = resetReplaySince(s);
  const first = s.log.find((f) => f.seq > since);
  t.ok('ה-reset משלים מהיומן (לא frames:0)', since != null);
  t.eq('ההשלמה מתחילה בהודעת המשתמש של התור', first && first.kind, 'user_msg');
  t.eq('…של התור שלא נשמר', first && first.text, 'תשאיר הכל');
  t.ok('ההשלמה כוללת את ה-result', s.log.some((f) => f.seq > since && f.evt && f.evt.type === 'result'));
  t.eq('לא מסומן כאבוד', unsavedLost(s), false);
  // אחרי שהמכשיר ראה את הסוף וכתב — ה-reset הבא נשען על הדיסק (בלי כפילות)
  s.subs = 1; s.put(s.seq);
  t.eq('אחרי שמירה: אין השלמה ב-reset', resetReplaySince(s), null);
  s.turn('הבא', 1);
  t.eq('אחרי שמירה: התור הבא מאפס את היומן כרגיל', s.log[0].text, 'הבא');
}

t.section('כתיבה של מכשיר שלא ראה את הסוף לא מסמנת את התור כשמור');
{
  const s = makeSession(); s.subs = 0;
  s.turn('שאלה', 50);
  s.put(10);                                      // לקוח ישן שכתב חצי תשובה
  t.ok('עדיין משלימים מהיומן', resetReplaySince(s) != null);
}

t.section('תור שנשמר כרגיל — אין השלמה (רגרסיית הכפילות ברענון)');
{
  const s = makeSession();
  s.turn('שלום', 20); s.put(s.seq);
  t.eq('reset אחרי תור שמור מדלג על היומן', resetReplaySince(s), null);
}

t.section('תור שחרג מהתקרה הקשיחה — מדווח כאבוד, לא "השרת עלה מחדש"');
{
  const s = makeSession(100, 500); s.subs = 0;
  s.turn('ענק', 2000);
  t.eq('אין ממה להשלים', resetReplaySince(s), null);
  t.eq('lost', unsavedLost(s), true);
  s.subs = 1; s.turn('הבא', 5);
  t.eq('תור חדש מתחיל ספירה מחדש', unsavedLost(s), false);
}

// ---------------------------------------------------------------- לקוח
const SRC = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const code = slice('function reconnectOutcome(', '\n}\n', SRC) + '\n}\n'
  + slice('function trimReplayedTail(', '\n}\n', SRC) + '\n}\n'
  + 'return { reconnectOutcome, trimReplayedTail };';
const { reconnectOutcome, trimReplayedTail } = new Function(code)();

t.section('הלקוח: מה מוצג בחזרה');
{
  // המקרה האמיתי: reset, אין תור רץ, אותו שרת, השרת משלים מהיומן
  t.eq('אותו שרת, תור הסתיים → settle (לא restart)', reconnectOutcome({ running: false, bootChanged: false, lost: false }), 'settle');
  t.eq('תור עדיין רץ → live', reconnectOutcome({ running: true, bootChanged: false }), 'live');
  t.eq('מזהה הפעלה השתנה → restart', reconnectOutcome({ running: false, bootChanged: true }), 'restart');
  t.eq('תור שאבד בלי אתחול → lost (הודעה כנה)', reconnectOutcome({ running: false, bootChanged: false, lost: true }), 'lost');
  t.ok('app.js: server_restart רק דרך outcome===restart',
    /outcome === 'restart'\) closeTurnAfterServerBack\('server_restart'\)/.test(SRC)
    && !/awaitingServer && m\.mode === 'reset'\) closeTurnAfterServerBack\(\)/.test(SRC));
}

t.section('הלקוח: חיתוך הזנב מהדיסק לפני ההשלמה — בלי כפילויות');
{
  const disk = [
    { role: 'user', text: 'א' }, { role: 'assistant', blocks: [] },
    { role: 'user', text: 'תשאיר הכל' }, { role: 'assistant', blocks: [{ type: 'halt', reason: 'server_restart' }] },
  ];
  trimReplayedTail(disk, 'תשאיר הכל');
  t.eq('נשארת רק ההיסטוריה שלפני התור', disk.map((m) => m.text || 'A'), ['א', 'A']);
  // ההשלמה מוסיפה את התור פעם אחת
  disk.push({ role: 'user', text: 'תשאיר הכל' }, { role: 'assistant', blocks: [{ type: 'text' }] });
  t.eq('תור אחד בלבד אחרי ההשלמה', disk.filter((m) => m.text === 'תשאיר הכל').length, 1);
  const none = [{ role: 'user', text: 'x' }];
  trimReplayedTail(none, 'לא בדיסק');
  t.eq('תור שלא בדיסק כלל — לא נוגעים', none.length, 1);
}

// ---------------------------------------------------------------- שרת אמיתי: מזהה הפעלה
t.section('שרת אמיתי: מזהה הפעלה יציב בהתחברות מחדש ומשתנה באתחול');
{
  const require2 = createRequire(import.meta.url);
  const WebSocket = require2('ws');
  const PORT = Number(process.env.SIM_RC_PORT || 4931);
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-sim-rc-'));
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const _warn = process.emitWarning;
  process.emitWarning = (w, ...r) => { if (!String(w).includes('NODE_TLS_REJECT_UNAUTHORIZED')) _warn.call(process, w, ...r); };
  const ROOT = new URL('..', import.meta.url).pathname;
  const secure = fs.existsSync(path.join(ROOT, 'certs', 'cert.pem'));
  const BASE = `${secure ? 'https' : 'http'}://127.0.0.1:${PORT}`;
  const WSURL = `${secure ? 'wss' : 'ws'}://127.0.0.1:${PORT}`;
  const boot = async () => {
    const srv = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, HOME, PORT: String(PORT), REMOTE_PORT: String(PORT + 1), OMNIROUTE_BASE_URL: '', LOCAL_BASE_URL: 'http://127.0.0.1:9999/v1', CCR_GATEWAY_URL: '', CURSOR_SESSION_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let up = false;
    for (let k = 0; k < 100 && !up; k++) {
      try { up = (await fetch(BASE + '/api/store')).ok; } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 100));
    }
    return { srv, up };
  };
  const syncBoot = () => new Promise((res, rej) => {
    const ws = new WebSocket(WSURL, { rejectUnauthorized: false });
    const to = setTimeout(() => { ws.terminate(); rej(new Error('no sync')); }, 3000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'rcboot1', sinceSeq: 0 })));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.kind === 'sync') { clearTimeout(to); ws.close(); res(m.boot); }
    });
    ws.on('error', rej);
  });
  const stop = (srv) => new Promise((r) => { srv.once('exit', r); try { process.kill(srv.pid); } catch { r(); } setTimeout(r, 2000); });
  let a = await boot();
  process.on('exit', () => { try { process.kill(a.srv.pid); } catch {} });
  t.ok('השרת עלה', a.up);
  const b1 = await syncBoot();
  const b2 = await syncBoot();
  t.ok('sync מחזיר מזהה הפעלה', typeof b1 === 'string' && b1.length > 0);
  t.eq('התחברות מחדש לאותו שרת — אותו מזהה', b2, b1);
  t.eq('…ולכן אין כרטיס "השרת עלה מחדש"', reconnectOutcome({ running: false, bootChanged: !!(b2 && b1 && b2 !== b1) }), 'settle');
  await stop(a.srv);
  a = await boot();
  const b3 = await syncBoot();
  t.ok('אתחול אמיתי — מזהה חדש', b3 && b3 !== b1);
  t.eq('…ורק אז כרטיס "השרת עלה מחדש"', reconnectOutcome({ running: false, bootChanged: !!(b3 && b1 && b3 !== b1) }), 'restart');
  await stop(a.srv);
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}

t.done();
