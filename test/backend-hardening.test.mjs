/**
 * הקשחת השרת (ממצאי ביקורת ה-backend): קריסות מחבילה בודדת, Host/Origin/סוג
 * תוכן, ReDoS ביומן, תקרת ניחושי קישור לפי כתובת, כותרות אבטחה, seq שלא חוזר,
 * והריגת תהליכי claude בכיבוי. שרת אמיתי + claude מדומה.
 *   node test/backend-hardening.test.mjs
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage } from './browser.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const createGuard = require('../lib/net-guard.js');
const createDeviceAuth = require('../lib/device-auth.js');
const { atomicWriteSync } = require('../lib/atomic-write.js');
const t = runner('הקשחת השרת');
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const _warn = process.emitWarning;
process.emitWarning = (w, ...r) => { if (!String(w).includes('NODE_TLS_REJECT_UNAUTHORIZED')) _warn.call(process, w, ...r); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- יחידות ---------- */
t.section('net-guard');
{
  const g = createGuard({ extraHosts: 'sol.example.net', hostname: () => 'Yali-PC' });
  for (const h of ['localhost:4173', '127.0.0.1:4173', '[::1]:4173', '192.168.1.150:4174', 'yali-pc:4174', 'yali-pc.local:4174', 'myphone', 'sol.example.net', undefined]) {
    t.ok('Host מותר: ' + h, g.hostAllowed(h));
  }
  for (const h of ['evil.example', 'evil.example:4173', 'a.b.c.com']) t.ok('Host נדחה: ' + h, !g.hostAllowed(h));
  t.ok('Origin זהה ל-Host', g.originAllowed('https://127.0.0.1:4173', '127.0.0.1:4173'));
  t.ok('אין Origin', g.originAllowed(undefined, '127.0.0.1:4173'));
  t.ok('Origin זר', !g.originAllowed('https://evil.example', '127.0.0.1:4173'));
  t.ok('Origin אותו מארח פורט אחר', !g.originAllowed('https://127.0.0.1:3000', '127.0.0.1:4173'));
  t.ok('Origin null', !g.originAllowed('null', '127.0.0.1:4173'));
  const req = (o) => ({ method: 'POST', url: '/api/x', socket: { remoteAddress: '192.168.1.5' }, headers: { host: 'localhost:1', ...o } });
  t.eq('POST text/plain עם גוף', g.check(req({ 'content-type': 'text/plain', 'content-length': '3' })).status, 415);
  t.eq('POST json', g.check(req({ 'content-type': 'application/json; charset=utf-8', 'content-length': '3' })), null);
  t.eq('POST בלי גוף', g.check(req({})), null);
  t.eq('cross-site fetch', g.check(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' })).status, 403);
  t.eq('מנהרה על לולאה מקומית', g.check({ ...req({ 'x-forwarded-for': '1.2.3.4' }), socket: { remoteAddress: '127.0.0.1' } }).status, 403);
  t.eq('readCookie לא זורק על %E0%A4%A', createGuard.readCookie('rtl_device=%E0%A4%A', 'rtl_device'), '');
  t.eq('readCookie רגיל', createGuard.readCookie('a=1; rtl_device=ab%20c', 'rtl_device'), 'ab c');
}

t.section('תקרת ניחושי קישור לפי כתובת');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-hard-'));
  let clock = 1_000_000;
  const a = createDeviceAuth({ file: path.join(dir, 'd.json'), now: () => clock });
  const { code } = a.issuePairCode('x');
  for (let i = 0; i < 40; i++) a.consumePairCode('AAAAAAAA', { ip: '10.0.0.9' });
  t.ok('הקוד שרד 40 ניחושים מכתובת אחת', !!a.currentPairCode());
  t.ok('הכתובת חסומה', a.pairBlockedFor('10.0.0.9') > 0);
  t.eq('חסומה גם עם הקוד הנכון', a.consumePairCode(code, { ip: '10.0.0.9' }), null);
  t.ok('כתובת אחרת מצליחה', !!a.consumePairCode(code, { ip: '10.0.0.10' }));
  clock += 61_000;
  t.eq('החסימה פגה', a.pairBlockedFor('10.0.0.9'), 0);
  t.ok('Secure כשמבקשים', a.cookieFor('c', 'v', { secure: true }).includes('; Secure'));
  t.ok('בלי Secure כברירת מחדל', !a.cookieFor('c', 'v').includes('Secure'));
  // מטמון: קובץ ששונה מבחוץ נקלט
  const f = path.join(dir, 'd.json');
  fs.writeFileSync(f, JSON.stringify({ devices: [] }));
  t.eq('מטמון נקלט אחרי שינוי חיצוני', a.readDevices().length, 0);
  atomicWriteSync(path.join(dir, 'x.json'), '{"a":1}');
  t.eq('כתיבה אטומית', fs.readFileSync(path.join(dir, 'x.json'), 'utf8'), '{"a":1}');
  t.eq('הרשאות 600', fs.statSync(path.join(dir, 'x.json')).mode & 0o777, 0o600);
  t.eq('בלי קובצי tmp', fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------- שרת אמיתי ---------- */
const PORT = Number(process.env.SIM_HARD_PORT || 4851);
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-hard-srv-'));
const ROOT = new URL('..', import.meta.url).pathname;
const secure = fs.existsSync(path.join(ROOT, 'certs', 'cert.pem'));
const mod = secure ? https : http;
const BASE = `${secure ? 'https' : 'http'}://127.0.0.1:${PORT}`;
const RBASE = `${secure ? 'https' : 'http'}://127.0.0.1:${PORT + 1}`;
const WSURL = `${secure ? 'wss' : 'ws'}://127.0.0.1:${PORT}`;

const BIN = path.join(HOME, 'bin');
fs.mkdirSync(BIN);
const PIDFILE = path.join(HOME, 'claude.pid');
fs.writeFileSync(path.join(BIN, 'claude'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (!args.includes('stream-json')) process.exit(0);
require('fs').appendFileSync(${JSON.stringify(PIDFILE)}, process.pid + '\\n');
const sid = 'fake-' + process.pid;
const out = (o) => process.stdout.write(JSON.stringify({ session_id: sid, ...o }) + '\\n');
let buf = '', started = false;
process.stdin.on('data', (d) => {
  buf += d;
  if (started || buf.indexOf('\\n') < 0) return;
  started = true;
  out({ type: 'system', subtype: 'init', cwd: process.cwd() });
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  out(null);                       // JSON תקין שאינו אירוע: הפיל את השרת
  process.stdout.write('12345\\n[1,2]\\n');
  setInterval(() => {}, 1000);
});
`, { mode: 0o755 });

const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: {
    ...process.env, HOME, PATH: BIN + path.delimiter + process.env.PATH,
    PORT: String(PORT), REMOTE_PORT: String(PORT + 1), RTL_HOST: '127.0.0.1',
    OMNIROUTE_BASE_URL: '', LOCAL_BASE_URL: 'http://127.0.0.1:9999/v1', CCR_GATEWAY_URL: '', CURSOR_SESSION_TOKEN: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvOut = '';
srv.stdout.on('data', (b) => { srvOut += b; });
srv.stderr.on('data', (b) => { srvOut += b; });
let srvExited = false;
srv.on('exit', () => { srvExited = true; });
const killFakes = () => {
  let pids = [];
  try { pids = fs.readFileSync(PIDFILE, 'utf8').split('\n').filter(Boolean).map(Number); } catch {}
  for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch {} }
};
const cleanup = () => {
  killFakes();
  try { process.kill(srv.pid); } catch {}
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
};
process.on('exit', cleanup);

/** בקשה גולמית: שולטים בכותרות (Host, Origin, Cookie) כמו שדפדפן או תוקף היו עושים. */
function raw(base, method, p, headers = {}, body) {
  return new Promise((resolve) => {
    const u = new URL(base);
    const req = mod.request({ host: u.hostname, port: u.port, method, path: p, headers, rejectUnauthorized: false }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ status: -1 }); });
    if (body != null) req.write(body);
    req.end();
  });
}
const alive = async () => (await raw(BASE, 'GET', '/api/store')).status === 200;

let up = false;
for (let k = 0; k < 100 && !up; k++) { up = await alive(); if (!up) await sleep(100); }
if (!up) { console.error('השרת לא עלה:\n' + srvOut); cleanup(); process.exit(1); }

t.section('עוגייה פגומה ב-upgrade לא מפילה את השרת');
{
  // לוחצים יד גולמית עם Cookie שבור על המאזין המרוחק (שם הקוד שקרא ל-readCookie)
  const sock = await new Promise((resolve) => {
    const req = mod.request({ host: '127.0.0.1', port: PORT + 1, path: '/', headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      Cookie: 'rtl_device=%E0%A4%A',
    }, rejectUnauthorized: false });
    req.on('response', (res) => resolve(res.statusCode));
    req.on('upgrade', () => resolve(101));
    req.on('error', (e) => resolve(e.message));
    req.setTimeout(5000, () => { req.destroy(); resolve('timeout'); });
    req.end();
  });
  t.ok('נדחה בלי להתרסק', sock === 401 || String(sock).includes('socket') || sock === 'timeout' || sock === 0, sock);
  await sleep(300);
  t.ok('השרת חי', await alive() && !srvExited, srvOut.slice(-400));
  const plain = await raw(BASE, 'GET', '/api/store', { Cookie: 'rtl_device=%E0%A4%A' });
  t.eq('HTTP עם עוגייה שבורה', plain.status, 200);
  const bad = await raw(BASE, 'POST', '/api/client-log', { 'Content-Type': 'application/json', 'Content-Length': 5 }, '{bad}');
  t.eq('JSON שבור = 400 בלי עקבות מחסנית', bad.status, 400);
  t.ok('אין נתיבי קבצים בתשובה', !/\/home\/|node_modules|at /.test(bad.body), bad.body);
}

t.section('פריימי WebSocket שבורים');
{
  const ws = new WebSocket(WSURL, { rejectUnauthorized: false });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'hardconv' }));
  await sleep(200);
  const frames = ['null', '5', '[]', '"x"', 'not json',
    JSON.stringify({ type: 'user', text: 'x', cwd: 5 }),
    JSON.stringify({ type: 'queue_add', text: 5 }),
    JSON.stringify({ type: 'queue_add', text: 'a', images: 'x' }),
    JSON.stringify({ type: 'schedule_add', text: {}, at: 'x' }),
    JSON.stringify({ type: 'duet_start', cfg: 'x' }),
    JSON.stringify({ type: 'set_model', model: 5, effort: [] }),
    JSON.stringify({ type: 'ui', field: 5, value: null }),
    JSON.stringify({ type: 'subscribe', conversationId: 7, sinceSeq: 'x' }),
    JSON.stringify({ type: ['user'] }),
  ];
  for (const f of frames) ws.send(f);
  await sleep(500);
  t.ok('השרת שרד את כל הפריימים', await alive() && !srvExited, srvOut.slice(-600));
  t.ok('החיבור עדיין פתוח', ws.readyState === ws.OPEN);
  ws.close();
}

t.section('סטרימינג מה-CLI עם שורות שאינן אירועים + הכיבוי הורג את ה-CLI');
let fakePid = 0;
{
  const work = fs.mkdtempSync(path.join(HOME, 'work-'));
  const ws = new WebSocket(WSURL, { rejectUnauthorized: false });
  const inbox = [];
  ws.on('message', (r) => { try { inbox.push(JSON.parse(r.toString())); } catch {} });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'clistream' }));
  await sleep(200);
  const sync = inbox.find((m) => m.kind === 'sync');
  t.ok('seq מבוסס שעון (לא מתחיל מ-0)', sync && sync.seq > 1e12, sync && sync.seq);
  ws.send(JSON.stringify({ type: 'user', text: 'start', cwd: work, permissionMode: 'god' }));
  for (let k = 0; k < 50 && !fs.existsSync(PIDFILE); k++) await sleep(100);
  await sleep(500);
  t.ok('ה-CLI עלה', fs.existsSync(PIDFILE));
  fakePid = Number(fs.readFileSync(PIDFILE, 'utf8').split('\n').filter(Boolean)[0]);
  t.ok('השרת שרד null / 12345 / [1,2] מה-CLI', await alive() && !srvExited, srvOut.slice(-600));
  t.ok('לא הופצו פריימי raw עבור ערכים שאינם אירועים', !inbox.some((m) => m.kind === 'raw' && /^\d|^\[/.test(m.line || '')));

  // catchup עם seq של ריצה ישנה מוכר כ-reset
  ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'clistream', sinceSeq: 3 }));
  await sleep(250);
  const syncs = inbox.filter((m) => m.kind === 'sync');
  t.eq('seq ישן (3) מקבל reset ולא catchup', syncs[syncs.length - 1].mode, 'reset');
  ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'clistream', sinceSeq: syncs[0].seq, boot: 'other-boot' }));
  await sleep(250);
  const s2 = inbox.filter((m) => m.kind === 'sync');
  t.eq('boot של הפעלה אחרת = reset', s2[s2.length - 1].mode, 'reset');
  ws.close();
}

t.section('Host / Origin / סוג תוכן / כותרות');
{
  const evil = await raw(BASE, 'GET', '/api/store', { Host: 'evil.example' });
  t.eq('Host זר (rebinding)', evil.status, 421);
  const xo = await raw(BASE, 'POST', '/api/rc/trust', { Origin: 'https://evil.example', 'Content-Type': 'text/plain', 'Content-Length': 1 }, 'x');
  t.ok('POST חוצה-אתרים נדחה', xo.status === 403 || xo.status === 415, xo.status);
  const ct = await raw(BASE, 'POST', '/api/client-log', { 'Content-Type': 'text/plain', 'Content-Length': 1 }, 'x');
  t.eq('text/plain עם גוף', ct.status, 415);
  const ok = await raw(BASE, 'POST', '/api/client-log', { 'Content-Type': 'application/json', Origin: BASE, 'Content-Length': 11 }, '{"rows":[]}');
  t.eq('בקשת JSON מאותו מוצא', ok.status, 200);
  const hdr = await raw(BASE, 'GET', '/api/store');
  t.ok('X-Frame-Options', hdr.headers['x-frame-options'] === 'DENY');
  t.ok('CSP עם frame-ancestors', /frame-ancestors 'none'/.test(hdr.headers['content-security-policy'] || ''));
  t.ok('בלי X-Powered-By', !hdr.headers['x-powered-by']);
  const proxied = await raw(BASE, 'GET', '/api/store', { 'X-Forwarded-For': '8.8.8.8' });
  t.eq('בקשה עם כותרת פרוקסי על הלולאה המקומית', proxied.status, 403);

  const evilWs = await new Promise((resolve) => {
    const w = new WebSocket(WSURL, { rejectUnauthorized: false, headers: { Origin: 'https://evil.example' } });
    w.on('open', () => { w.close(); resolve('open'); });
    w.on('unexpected-response', (_q, res) => resolve(res.statusCode));
    w.on('error', () => resolve('error'));
  });
  t.ok('WebSocket עם Origin זר נדחה', evilWs !== 'open', evilWs);
  const goodWs = await new Promise((resolve) => {
    const w = new WebSocket(WSURL, { rejectUnauthorized: false, headers: { Origin: BASE } });
    w.on('open', () => { w.close(); resolve('open'); });
    w.on('error', () => resolve('error'));
  });
  t.eq('WebSocket מאותו מוצא', goodWs, 'open');
}

t.section('ReDoS ביומן');
{
  await raw(BASE, 'POST', '/api/client-log', { 'Content-Type': 'application/json' }, JSON.stringify({ rows: [{ tag: 'redos\nFORGED', data: 'a'.repeat(35) }] }));
  const t0 = Date.now();
  const r = await raw(BASE, 'GET', '/api/logs?grep=' + encodeURIComponent('(a+)+b'));
  t.ok('חוזר מיד', r.status === 200 && Date.now() - t0 < 3000, { s: r.status, ms: Date.now() - t0 });
  const lit = await raw(BASE, 'GET', '/api/logs?grep=REDOS');
  t.ok('חיפוש מילולי ללא רגישות לאותיות', lit.body.includes('redos'));
  t.ok('אין שורה מזויפת', !/^FORGED/m.test(lit.body));
}

t.section('קישור מכשיר: הקלדת הקוד בדפדפן אמיתי');
if (findBrowser()) {
  const issued = await raw(BASE, 'POST', '/api/remote/pair', { 'Content-Type': 'application/json', 'Content-Length': 2 }, '{}');
  const br = await launch();
  try {
    const page = await newPage(br);
    await page.goto(RBASE + '/');
    await page.eval(`document.querySelector('[name=code]').value = ${JSON.stringify(JSON.parse(issued.body).pairCode)}; document.querySelector('form').submit()`);
    await sleep(1500);
    const after = await page.eval('location.pathname + " " + document.body.innerText.slice(0, 80)');
    t.ok('הטופס קישר את המכשיר', after.startsWith('/ ') && !after.includes('origin-not-allowed'), after);
  } finally { await br.close(); }
}

t.section('קישור מכשיר: חסימת כתובת לא שורפת את הקוד');
{
  const pairRes = await raw(BASE, 'POST', '/api/remote/pair', { 'Content-Type': 'application/json', 'Content-Length': 2 }, '{}');
  let code = '';
  try { code = JSON.parse(pairRes.body).pairCode || ''; } catch {}
  t.ok('הונפק קוד', !!code, pairRes.body.slice(0, 200));
  const form = (c) => 'code=' + encodeURIComponent(c);
  const post = (c) => raw(RBASE, 'POST', '/__pair', { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form(c)) }, form(c));
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await post('AAAAAAAA')).status;
  t.eq('אחרי חמישה כשלונות: 429', last, 429);
  const st = JSON.parse((await raw(BASE, 'GET', '/api/remote/status')).body);
  t.ok('הקוד עדיין חי', !!st.pairCode);
}

t.section('כיבוי הורג את תהליכי ה-CLI');
{
  const isAlive = (pid) => { try { process.kill(pid, 0); return !/^[ZX]/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim()); } catch { return false; } };
  t.ok('ה-CLI המדומה חי לפני הכיבוי', isAlive(fakePid), fakePid);
  process.kill(srv.pid, 'SIGTERM');
  for (let k = 0; k < 60 && !srvExited; k++) await sleep(100);
  t.ok('השרת נסגר', srvExited);
  await sleep(300);
  t.ok('ה-CLI נהרג עם השרת', !isAlive(fakePid), fakePid);
}

t.done();
