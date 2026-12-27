/**
 * ניהול תהליכי ילד מקצה לקצה: שרת אמיתי, CLI מדומה שמקים תהליכים אמיתיים,
 * ואותות אמיתיים (SIGSTOP / SIGCONT / SIGTERM / SIGKILL) שנבדקים דרך /proc.
 *   node test/proc-signal.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const t = runner('ניהול תהליכי ילד (אותות אמיתיים)');

const PORT = Number(process.env.SIM_PROC_PORT || 4927);
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-procsig-'));
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const _warn = process.emitWarning;
process.emitWarning = (w, ...r) => { if (!String(w).includes('NODE_TLS_REJECT_UNAUTHORIZED')) _warn.call(process, w, ...r); };
const ROOT = new URL('..', import.meta.url).pathname;
const secure = fs.existsSync(path.join(ROOT, 'certs', 'cert.pem'));
const BASE = `${secure ? 'https' : 'http'}://127.0.0.1:${PORT}`;
const WSURL = `${secure ? 'wss' : 'ws'}://127.0.0.1:${PORT}`;

const BIN = path.join(HOME, 'bin');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'claude'), `#!${process.execPath}
const { spawn } = require('child_process');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (!args.includes('stream-json')) process.exit(0);
try { require('fs').appendFileSync(require('path').join(process.env.HOME, 'claude.pids'), process.pid + '\\n'); } catch {}
const sid = 'fake-' + process.pid;
const out = (o) => process.stdout.write(JSON.stringify({ session_id: sid, ...o }) + '\\n');
let started = false;
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  if (started || buf.indexOf('\\n') < 0) return;
  started = true;
  // כך Claude Code מריץ פקודת Bash: מעטפת עם snapshot ו-eval
  spawn('/bin/bash', ['-c', "source /nonexistent/snap.sh 2>/dev/null || true && eval 'sleep 611 & wait' && pwd -P >| /dev/null"], { stdio: 'ignore' });
  spawn('sleep', ['612'], { stdio: 'ignore' });
  spawn('sleep', ['613'], { stdio: 'ignore' });
  out({ type: 'system', subtype: 'init', cwd: process.cwd() });
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  setInterval(() => {}, 1000);
});
`, { mode: 0o755 });

const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: {
    ...process.env, HOME, PATH: BIN + path.delimiter + process.env.PATH,
    PORT: String(PORT), REMOTE_PORT: String(PORT + 1),
    OMNIROUTE_BASE_URL: '', LOCAL_BASE_URL: 'http://127.0.0.1:9999/v1', CCR_GATEWAY_URL: '', CURSOR_SESSION_TOKEN: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvOut = '';
srv.stdout.on('data', (b) => { srvOut += b; });
srv.stderr.on('data', (b) => { srvOut += b; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws = null;
// ה-claude המדומה ורשימת ילדיו שורדים את הריגת השרת אם הוא נהרג ב-SIGKILL;
// כך נשארו שבעה תהליכים יתומים בני ימים. רושמים אותם ומחסלים בסוף.
const killFakes = () => {
  let pids = [];
  try { pids = fs.readFileSync(path.join(HOME, 'claude.pids'), 'utf8').split('\n').filter(Boolean).map(Number); } catch {}
  for (const pid of pids) {
    let kids = [];
    try { kids = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(/\s+/).filter(Boolean).map(Number); } catch {}
    for (const k of [...kids, pid]) { try { process.kill(k, 'SIGKILL'); } catch {} }
  }
};
const cleanup = () => {
  try { ws && ws.close(); } catch {}
  killFakes();
  try { process.kill(srv.pid); } catch {}
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
};
process.on('exit', cleanup);

let up = false;
for (let k = 0; k < 100 && !up; k++) {
  try { up = (await fetch(BASE + '/api/store')).ok; } catch {}
  if (!up) await sleep(100);
}
if (!up) { console.error('השרת לא עלה:\n' + srvOut); cleanup(); process.exit(1); }

const procState = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(')')[1].trim()[0]; } catch { return ''; } };
const alive = (pid) => { const s = procState(pid); return !!s && s !== 'Z' && s !== 'X'; };
const report = async () => (await (await fetch(BASE + '/api/procs')).json()).sessions;
const post = (body) => fetch(BASE + '/api/procs/signal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function until(fn, ms = 4000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(60); }
}

const work = fs.mkdtempSync(path.join(HOME, 'work-'));
ws = new WebSocket(WSURL, { rejectUnauthorized: false });
await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'sigconv' }));
await sleep(200);
ws.send(JSON.stringify({ type: 'user', text: 'start', cwd: work, permissionMode: 'god' }));

t.section('התהליכים מופיעים');
const rows = await until(async () => {
  const s = (await report()).find((x) => x.convId === 'sigconv');
  const c = s && s.children;
  return c && c.length >= 3 ? c : null;
});
t.ok('שלושה תהליכי ילד', !!rows, rows);
const byCmd = (n) => rows && rows.find((c) => new RegExp('sleep ' + n + '\\b').test(c.cmd));
const wrapped = byCmd(611);
t.ok('פקודת Bash עטופה מוצגת כפקודה עצמה, בלי snapshot', !!wrapped && !/snap\.sh|source /.test(wrapped.label + wrapped.cmd), wrapped);
const a = byCmd(612);
const b = byCmd(613);
t.ok('נמצאו תהליכי sleep', !!(a && b));

if (a && b) {
  t.section('השהיה והמשך');
  let r = await post({ convId: 'sigconv', pid: a.pid, action: 'pause' });
  t.eq('השהיה התקבלה', r.status, 200);
  t.ok('התהליך הושהה בפועל', !!(await until(() => procState(a.pid) === 'T')), procState(a.pid));
  const seen = (await report()).find((x) => x.convId === 'sigconv').children.find((c) => c.pid === a.pid);
  t.eq('הדוח מציג מושהה', seen && seen.state, 'T');
  r = await post({ convId: 'sigconv', pid: a.pid, action: 'resume' });
  t.ok('המשך שחרר את התהליך', !!(await until(() => procState(a.pid) !== 'T' && alive(a.pid))));

  t.section('עצירה והרגה');
  r = await post({ convId: 'sigconv', pid: a.pid, action: 'stop' });
  t.eq('עצירה התקבלה', r.status, 200);
  t.ok('התהליך נסגר', !!(await until(() => !alive(a.pid))));
  r = await post({ convId: 'sigconv', pid: b.pid, action: 'kill' });
  t.ok('הרגה סגרה את התהליך', !!(await until(() => !alive(b.pid))));
  const left = await until(async () => {
    const c = (await report()).find((x) => x.convId === 'sigconv').children;
    return c.every((x) => x.pid !== a.pid && x.pid !== b.pid) ? c : null;
  });
  t.ok('התהליכים שנסגרו נעלמים מהרשימה', !!left);
  t.eq('הפעולה השנייה על תהליך שכבר הלך', (await post({ convId: 'sigconv', pid: a.pid, action: 'kill' })).status, 404);
}

t.section('הגנה');
t.eq('לא נוגעים בתהליך זר', (await post({ convId: 'sigconv', pid: process.pid, action: 'kill' })).status, 404);
t.ok('התהליך הזר שרד', alive(process.pid));
t.eq('לא ניתן לפגוע בשורש הסשן', (await post({ convId: 'sigconv', pid: srv.pid, action: 'kill' })).status, 404);
t.eq('פעולה לא מוכרת', (await post({ convId: 'sigconv', pid: 5, action: 'rm' })).status, 400);

try { for (const c of (await report()).find((x) => x.convId === 'sigconv').children) process.kill(c.pid, 'SIGKILL'); } catch {}
t.done();
