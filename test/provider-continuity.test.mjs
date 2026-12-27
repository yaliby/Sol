// Real server and fake CLIs: no account access or model calls.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const t = runner('רציפות סשן Codex ומעבר ספקים');
const root = new URL('..', import.meta.url).pathname;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-continuity-'));
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
const record = path.join(home, 'calls.jsonl');
const quota = path.join(home, 'quota.json');
const blocked = path.join(home, 'blocked');
const retryStartup = path.join(home, 'retry-startup');
const pending = path.join(home, '.claude/sol/pending-resume.json');
const port = 4909;
const scheme = fs.existsSync(path.join(root, 'certs/cert.pem')) ? 'https' : 'http';
const base = `${scheme}://127.0.0.1:${port}`;
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, label) => {
  const until = Date.now() + 12000;
  while (Date.now() < until) { const val = await fn(); if (val) return val; await sleep(25); }
  throw new Error('Timed out: ' + label + '\n' + output.slice(-2000));
};
const common = `const fs = require('fs');
const record = (o) => fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(o) + '\\n');
const args = process.argv.slice(2);
const out = (o) => console.log(JSON.stringify(o));
`;
fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
${common}
if (args.includes('--help')) { console.log('--no-session-persistence --safe-mode'); process.exit(0); }
if (args.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (!args.includes('stream-json')) process.exit(0);
if (args.includes('--thinking-display') && fs.existsSync(${JSON.stringify(retryStartup)})) {
  fs.unlinkSync(${JSON.stringify(retryStartup)});
  console.error('unknown option --thinking-display'); process.exit(1);
}
const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'claude-' + process.pid;
out({ type: 'system', subtype: 'init', session_id: sid });
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    if (msg.type !== 'user') continue;
    record({ agent: 'claude', args, prompt: msg.message.content, sid, cwd: process.cwd(), noMd: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS });
    out({ type: 'user', isReplay: true, message: msg.message });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'claude-answer' }] } });
    out({ type: 'result', session_id: sid, subtype: 'success', result: 'claude-answer' });
  }
});
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
${common}
if (args[0] === 'debug') { console.log(JSON.stringify({ models: [] })); process.exit(0); }
let buf = '';
if (args[0] === 'app-server') {
  process.stdin.on('data', (d) => {
    buf += d; let nl;
    while ((nl = buf.indexOf('\\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
      if (m.id === 1) out({ id: 1, result: {} });
      if (m.id === 2) { record({ agent: 'usage-codex' }); out({ id: 2, result: JSON.parse(fs.readFileSync(${JSON.stringify(quota)}, 'utf8')) }); }
    }
  });
} else if (args[0] === 'exec') {
  process.stdin.on('data', (d) => { buf += d; });
  process.stdin.on('end', () => {
    const sid = args.includes('resume') ? args[args.indexOf('resume') + 1] : 'codex-' + process.pid;
    record({ agent: 'codex', args, prompt: buf, sid });
    out({ type: 'thread.started', thread_id: sid }); out({ type: 'turn.started' });
    if (fs.existsSync(${JSON.stringify(blocked)})) {
      out({ type: 'turn.failed', error: { code: 'usage_limit_reached', message: 'Account blocked' } });
    } else {
      out({ type: 'item.completed', item: { id: 'text', type: 'agent_message', text: 'codex-answer' } });
      out({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
    }
  });
} else process.exit(0);
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'cursor-agent'), `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
const reset = Math.floor(Date.now() / 1000) + 3600;
fs.writeFileSync(quota, JSON.stringify({ rateLimits: {
  primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset },
  secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: reset + 86400 },
} }));

let srv;
let output = '';
const sockets = new Set();
const calls = () => fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
async function start() {
  srv = spawn(process.execPath, ['server.js'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, HOME: home, PATH: bin + path.delimiter + process.env.PATH,
    CODEX_BIN: path.join(bin, 'codex'), PORT: String(port), REMOTE_PORT: String(port + 1),
    OMNIROUTE_BASE_URL: '', LOCAL_BASE_URL: '', CCR_GATEWAY_URL: '', CURSOR_SESSION_TOKEN: '',
  } });
  srv.stdout.on('data', (d) => { output += d; });
  srv.stderr.on('data', (d) => { output += d; });
  await waitFor(async () => { try { return (await fetch(base + '/api/store')).ok; } catch { return false; } }, 'server startup');
}
async function stop() {
  for (const ws of sockets) ws.terminate();
  sockets.clear();
  if (srv && srv.exitCode == null) { const done = once(srv, 'exit'); srv.kill(); await done; }
}
async function conversation(id) {
  const ws = new WebSocket(base.replace('http', 'ws'), { rejectUnauthorized: false });
  sockets.add(ws);
  const frames = [];
  ws.on('message', (raw) => frames.push(JSON.parse(String(raw))));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'subscribe', conversationId: id }));
  await waitFor(() => frames.some((m) => m.kind === 'sync'), 'subscription');
  return {
    ws, frames,
    async turn(text, model, effort = '') {
      frames.length = 0;
      ws.send(JSON.stringify({ type: 'user', text, model, effort, cwd: home }));
      await waitFor(() => frames.some((m) => m.kind === 'event' && m.evt.type === 'result'), 'turn result');
      return calls().filter((c) => c.agent === 'claude' || c.agent === 'codex').at(-1);
    },
  };
}
const historyOf = (prompt) => JSON.parse(prompt.split('<sol_conversation_history>\n')[1].split('\n</sol_conversation_history>')[0]);
process.on('exit', () => { try { srv?.kill(); } catch {} });
try {
  await start();
  t.section('מעבר הלוך ושוב בלי שמירה מהדפדפן');
  const c = await conversation('continuity');
  const first = await c.turn('Remember blue', 'claude-test');
  const second = await c.turn('Which color?', 'codex/test');
  t.ok('לא מעבירים מזהה Claude ל־Codex', !second.args.includes('resume'));
  t.eq('היסטוריית המשתמש עוברת ל־Codex', historyOf(second.prompt)[0].text, 'Remember blue');
  t.eq('תשובת Claude עוברת ל־Codex', historyOf(second.prompt)[1].blocks[0].text, 'claude-answer');
  const third = await c.turn('Keep going', 'codex/other', 'high');
  t.ok('מודל ומאמץ חדשים באותו thread', third.args.includes(second.sid) && third.args.includes('model_reasoning_effort="high"'));
  t.ok('היסטוריה מוזרקת פעם אחת', !third.prompt.includes('<sol_conversation_history>'));
  const fourth = await c.turn('Return to Claude', 'claude-test');
  t.ok('לא מעבירים מזהה Codex ל־Claude', !fourth.args.includes('--resume'));
  t.eq('כל שלושת התורות עוברים חזרה', historyOf(fourth.prompt).length, 6);
  t.eq('תשובת Codex כלולה', historyOf(fourth.prompt)[3].blocks[0].text, 'codex-answer');
  t.ok('סשן Claude החדש אינו הסשן הישן', fourth.sid !== first.sid);

  t.section('צ׳אט אנונימי נקי: בלי כלים, MCP והתאמות, גם כשהלקוח מבקש');
  const anon = await conversation('anon-clean');
  anon.ws.send(JSON.stringify({ type: 'user', text: 'clean?', model: 'claude-test', cwd: home, tools: true, mcp: ['Sol', 'x'], permissionMode: 'plan' }));
  const run = await waitFor(() => calls().find((r) => r.prompt && JSON.stringify(r.prompt).includes('clean?')), 'anon turn');
  const flag = (name) => run.args[run.args.indexOf(name) + 1];
  t.ok('דגלי הניתוק', ['--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'].every((x) => run.args.includes(x)));
  t.eq('אין כלים', flag('--tools'), '');
  t.eq('מצב ההרשאות של הבורר המוסתר לא נכנס', flag('--permission-mode'), 'manual');
  t.eq('אין שרתי MCP', flag('--mcp-config'), JSON.stringify({ mcpServers: {} }));
  t.ok('הנחיית המערכת מוחלפת ולא מתווספת', run.args.includes('--system-prompt') && !run.args.includes('--append-system-prompt'));
  t.eq('לא רץ בתיקיית הפרויקט', run.cwd, path.join(home, '.sol', 'chat'));
  t.eq('CLAUDE.md כבוי', run.noMd, '1');
  const other = await conversation('anon-codex');
  other.ws.send(JSON.stringify({ type: 'user', text: 'no codex', model: 'codex/test', cwd: home }));
  await waitFor(() => other.frames.some((m) => JSON.stringify(m).includes('אין מצב נקי')), 'anon codex refusal');
  t.ok('Codex לא הופעל באנונימי', !calls().some((r) => r.agent === 'codex' && r.prompt.includes('no codex')));

  t.section('שמירת בעלות על מזהה ושחזור אחרי אתחול');
  const save = await fetch(base + '/api/conversations/saved', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    id: 'saved', sessionId: 'saved-codex-thread', sessionAgent: 'codex', model: 'claude-test', cwd: home,
    messages: [{ role: 'user', text: 'Saved context' }, { role: 'assistant', model: 'codex/test', blocks: [{ type: 'text', text: 'saved-answer' }] }],
  }) });
  t.eq('sessionAgent נשמר בשרת', (await save.json()).meta.sessionAgent, 'codex');
  await stop(); await start();
  const restored = await conversation('saved');
  const resumed = await restored.turn('After restart', 'claude-test');
  t.ok('המזהה השמור אינו נשלח לספק האחר', !resumed.args.includes('--resume'));
  t.eq('ההיסטוריה מהדיסק עוברת אחרי אתחול', historyOf(resumed.prompt)[0].text, 'Saved context');

  t.section('ניסיון הפעלה חוזר אחרי מעבר ספק');
  const retry = await conversation('retryswitch');
  await retry.turn('Before startup retry', 'codex/test');
  fs.writeFileSync(retryStartup, 'yes');
  const retried = await retry.turn('After startup retry', 'claude-test');
  t.ok('ניסיון חוזר אינו מחזיר מזהה של ספק אחר', !retried.args.includes('--resume'));
  t.eq('ההקשר שורד ניסיון הפעלה חוזר', historyOf(retried.prompt)[0].text, 'Before startup retry');

  t.section('מכסת Codex ותזמון המשך ששורד אתחול');
  fs.writeFileSync(blocked, 'yes');
  const limited = await conversation('codexlimit');
  await limited.turn('Finish task', 'codex/test');
  await waitFor(() => limited.frames.some((m) => m.kind === 'limit' && m.limit), 'Codex limit detection');
  const state = JSON.parse(fs.readFileSync(pending, 'utf8'));
  const rec = state.find((r) => r.convId === 'codexlimit');
  t.eq('איפוס המכסה מגיע מ־Codex', rec.limit.resetsAt, reset * 1000);
  t.eq('פתיחת תור ריק אינה נחשבת פלט', rec.limit.produced, false);
  t.eq('בעלות הסשן נשמרת להמשך', rec.cliAgent, 'codex');
  t.eq('היסטוריה ממתינה נשמרת גם בלי דפדפן', rec.context[0].text, 'Finish task');
  t.ok('בוצעה קריאה למכסת Codex', calls().some((r) => r.agent === 'usage-codex'));
  await stop();
  fs.unlinkSync(blocked);
  rec.limit.resetsAt = Date.now() - 45000 + 2000;
  rec.schedules[0].at = rec.limit.resetsAt + 45000;
  rec.schedules[0].msg.resetsAt = rec.limit.resetsAt;
  fs.writeFileSync(pending, JSON.stringify(state));
  const before = calls().filter((r) => r.agent === 'codex').length;
  await start();
  await waitFor(() => calls().filter((r) => r.agent === 'codex').length > before, 'automatic Codex resume');
  const auto = calls().filter((r) => r.agent === 'codex').at(-1);
  t.ok('ההמשך האוטומטי משתמש באותו thread אחרי אתחול', auto.args.includes('resume') && auto.args.includes(rec.cliSessionId));
  t.ok('תור שנחסם בלי פלט נשלח מחדש', auto.prompt.endsWith('Finish task'));
  await waitFor(async () => !(await (await fetch(base + '/api/schedules')).json()).pending.some((r) => r.convId === 'codexlimit'), 'schedule consumed');

  t.section('המשך ממתין שעובר מ־Codex לספק אחר');
  fs.writeFileSync(blocked, 'yes');
  const switching = await conversation('limitswitch');
  await switching.turn('Paused work', 'codex/test');
  await waitFor(() => switching.frames.some((m) => m.kind === 'limit' && m.limit), 'switching limit');
  const row = (await (await fetch(base + '/api/schedules')).json()).pending.find((r) => r.convId === 'limitswitch');
  const post = (endpoint, body) => fetch(base + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  t.eq('אפשר לשנות את ספק ההמשך הממתין', (await post('/api/schedules/update', { convId: 'limitswitch', id: row.id, model: 'claude-test' })).status, 200);
  const countBefore = calls().filter((r) => r.agent === 'claude').length;
  await post('/api/schedules/run-now', { convId: 'limitswitch', id: row.id });
  await waitFor(() => calls().filter((r) => r.agent === 'claude').length > countBefore, 'resume on another provider');
  const switched = calls().filter((r) => r.agent === 'claude').at(-1);
  t.ok('לא שולחים את מזהה Codex לספק החדש', !switched.args.includes('--resume'));
  t.eq('המשימה שנעצרה עוברת עם ההקשר', historyOf(switched.prompt)[0].text, 'Paused work');

  t.section('מכסה שבועית של Codex נשארת ללא המשך אוטומטי');
  const weeklyQuota = JSON.parse(fs.readFileSync(quota, 'utf8'));
  weeklyQuota.rateLimits.secondary.usedPercent = 100;
  fs.writeFileSync(quota, JSON.stringify(weeklyQuota));
  const weekly = await conversation('codexweekly');
  await weekly.turn('Weekly task', 'codex/test');
  await waitFor(() => weekly.frames.some((m) => m.kind === 'limit_info' && m.scope === 'weekly'), 'weekly Codex limit');
  t.ok('אין תזמון אוטומטי למכסה שבועית', !(await (await fetch(base + '/api/schedules')).json()).pending.some((r) => r.convId === 'codexweekly'));
  fs.unlinkSync(blocked);

  t.section('דופק המכסה אינו מערבב חשבונות');
  const src = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const tick = src.slice(src.indexOf('async function limitTick()'), src.indexOf('setInterval(() => { limitTick()'));
  const watched = { id: 'test', limit: { agent: 'codex', resetsAt: Date.now() + 300000 }, schedules: [{ kind: 'limit_resume' }] };
  const providers = [];
  let fires = 0;
  const sandbox = { sessions: new Map([['test', watched]]), RESUME_GRACE_MS: 45000, LIMIT_PCT: 95,
    usageForAgent: async (agent) => { providers.push(agent); return { windows: [{ kind: 'session', pct: 100 }] }; },
    agentOfModel: () => 'claude', isLimitResume: () => true, upsertLimitResumeSchedule: () => {}, resumeAfterLimit: () => { fires++; },
  };
  vm.runInNewContext(tick + '\nthis.tick = limitTick;', sandbox);
  await sandbox.tick();
  t.eq('נבדקת רק מכסת הספק שנחסם', providers, ['codex']);
  t.eq('Codex חסום נשאר ממתין', fires, 0);
  sandbox.usageForAgent = async () => ({ windows: [{ kind: 'session', pct: 10 }, { kind: 'weekly_all', pct: 100 }] });
  await sandbox.tick();
  t.eq('מכסה שבועית מונעת המשך מוקדם', fires, 0);
  sandbox.usageForAgent = async () => ({ windows: [{ kind: 'session', pct: 10 }] });
  await sandbox.tick();
  t.eq('מכסת Codex שהתפנתה מפעילה המשך מוקדם', fires, 1);
  t.ok('אין חריגות שרת', !/TypeError|ReferenceError|UnhandledPromise/.test(output), output.slice(-500));
} finally {
  await stop();
  fs.rmSync(home, { recursive: true, force: true });
}
t.done();
