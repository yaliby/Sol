/**
 * מסירת קובץ ותמונה מכלי — מקצה לקצה: שרת אמיתי, ‎claude‎ מדומה ב-PATH.
 * ה-CLI המדומה כותב קובץ, מכריז עליו ב-<sol-file/> בתוך דלתות טקסט, וכותב
 * תמונה דרך כלי Write. בודקים מה מגיע לדפדפן, מה מוגש, ומה נאמר למודל.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const PORT = Number(process.env.SIM_OUTFILE_PORT || 4917);
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-outfile-e2e-'));
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const _warn = process.emitWarning;
process.emitWarning = (w, ...r) => { if (!String(w).includes('NODE_TLS_REJECT_UNAUTHORIZED')) _warn.call(process, w, ...r); };
const ROOT = new URL('..', import.meta.url).pathname;
const secure = fs.existsSync(path.join(ROOT, 'certs', 'cert.pem'));
const BASE = `${secure ? 'https' : 'http'}://127.0.0.1:${PORT}`;
const WSURL = `${secure ? 'wss' : 'ws'}://127.0.0.1:${PORT}`;
const PNG64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const BIN = path.join(HOME, 'bin');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'claude'), `#!${process.execPath}
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (!args.includes('stream-json')) process.exit(0);
fs.writeFileSync(path.join(process.cwd(), 'argv.json'), JSON.stringify(args));
const sid = 'fake-' + process.pid;
const out = (o) => process.stdout.write(JSON.stringify({ session_id: sid, ...o }) + '\\n');
const se = (event) => out({ type: 'stream_event', event });
out({ type: 'system', subtype: 'init', cwd: process.cwd() });
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.type !== 'user') continue;
    const text = typeof m.message.content === 'string' ? m.message.content : '';
    out({ type: 'user', isReplay: true, message: { role: 'user', content: text } });
    fs.writeFileSync(path.join(process.cwd(), 'report.txt'), 'שורה ראשונה\\n');
    se({ type: 'message_start', message: { role: 'assistant', content: [] } });
    se({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tw1', name: 'Write', input: {} } });
    se({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'chart.png', content: '...' }) } });
    se({ type: 'content_block_stop', index: 0 });
    se({ type: 'message_stop' });
    fs.writeFileSync(path.join(process.cwd(), 'chart.png'), Buffer.from('${PNG64}', 'base64'));
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tw1', content: 'File created successfully' }] } });
    se({ type: 'message_start', message: { role: 'assistant', content: [] } });
    se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'הנה הדוח:\\n<sol-file path="rep' } });
    se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ort.txt" />\\n<sol-file path="' + process.env.HOME + '/.claude/sol/settings.json" />' } });
    se({ type: 'content_block_stop', index: 0 });
    se({ type: 'message_stop' });
    out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: '' });
  }
});
`, { mode: 0o755 });

const t = runner('מסירת קבצים מקצה לקצה');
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
const cleanup = () => { try { process.kill(srv.pid); } catch {} try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} };
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let up = false;
for (let k = 0; k < 100 && !up; k++) { try { up = (await fetch(BASE + '/api/store')).ok; } catch {} if (!up) await sleep(100); }
if (!up) { console.error('השרת לא עלה:\n' + srvOut); cleanup(); process.exit(1); }
fs.writeFileSync(path.join(HOME, '.claude', 'sol', 'settings.json'), '{}');

const work = fs.mkdtempSync(path.join(HOME, 'work-'));
const ws = new WebSocket(WSURL, { rejectUnauthorized: false });
const inbox = [];
ws.on('message', (raw) => { try { inbox.push(JSON.parse(raw.toString())); } catch {} });
await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'outfile1' }));
for (let k = 0; k < 50 && !inbox.some((m) => m.kind === 'sync'); k++) await sleep(20);
inbox.length = 0;
ws.send(JSON.stringify({ type: 'user', text: 'תכין דוח', cwd: work }));
for (let k = 0; k < 300 && !inbox.some((m) => m.kind === 'busy' && m.running === false); k++) await sleep(20);
await sleep(100);
const evts = inbox.filter((m) => m.kind === 'event').map((m) => m.evt);

const files = evts.filter((e) => e.type === 'sol_file').map((e) => e.file);
t.eq('שני אירועי קובץ', files.length, 2);
const good = files.find((f) => f.id);
const bad = files.find((f) => !f.id);
t.eq('הדוח נמסר', good && [good.name, good.kind, good.mime], ['report.txt', 'text', 'text/plain']);
t.eq('קובץ ממאגר Sol נחסם', bad && bad.error, 'הנתיב חסום');
const resIdx = evts.findIndex((e) => e.type === 'result');
const fileIdx = evts.findIndex((e) => e.type === 'sol_file');
t.ok('אירוע הקובץ לפני result', fileIdx >= 0 && fileIdx < resIdx, { fileIdx, resIdx });

const tr = evts.find((e) => e.type === 'user' && Array.isArray(e.message && e.message.content) && e.message.content[0] && e.message.content[0].tool_use_id === 'tw1');
const c = tr && tr.message.content[0].content;
const img = Array.isArray(c) && c.find((x) => x.type === 'image');
t.ok('התמונה שנכתבה צורפה לתוצאת הכלי', img && img.source.type === 'media' && img.name === 'chart.png', c);

if (good) {
  const r = await fetch(`${BASE}/api/outfile/${good.id}`);
  t.eq('הקובץ מוגש', [r.status, (await r.text())], [200, 'שורה ראשונה\n']);
}
if (img) {
  const r = await fetch(`${BASE}/api/media/${img.source.id}`);
  t.eq('התמונה מוגשת', [r.status, r.headers.get('content-type')], [200, 'image/png']);
}
const argv = JSON.parse(fs.readFileSync(path.join(work, 'argv.json'), 'utf8'));
const sp = argv[argv.indexOf('--append-system-prompt') + 1] || '';
t.ok('המודל קיבל את ההנחיה', argv.includes('--append-system-prompt') && sp.includes('<sol-file path='), argv);

ws.close();
await sleep(100);
t.ok('אין שגיאות חריגות בשרת', !/UnhandledPromiseRejection|TypeError|ReferenceError/.test(srvOut), srvOut.slice(-500));
try { process.kill(srv.pid); } catch {}
await Promise.race([new Promise((r) => srv.once('exit', r)), sleep(2000)]);
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
t.done();
