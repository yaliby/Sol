import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// agy מזויף שמדבר ACP (JSON-RPC על stdio) כמו ‎agy acp‎ 1.5: רושם כל בקשה, ומתנהג לפי הפרומפט
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fake-'));
const fake = path.join(tmp, 'agy');
const LOG = path.join(tmp, 'log');
fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const up = (sessionId, update) => out({ method: 'session/update', params: { sessionId, update } });
let waitPerm = null, waitCancel = null;
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ spawn: process.argv.slice(2) }) + '\\n');
rl.on('line', (l) => {
  const m = JSON.parse(l);
  fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(m) + '\\n');
  if (m.id != null && !m.method) { if (waitPerm) { const f = waitPerm; waitPerm = null; f(m.result); } return; }
  const p = m.params || {};
  if (m.method === 'session/cancel') { if (waitCancel) waitCancel(); return; }
  if (m.method === 'initialize') return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (m.method === 'session/new') {
    if (process.env.FAKE_NOAUTH) return out({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
    up('sess-1', { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal', description: 'Run until done' }] });
    return out({ id: m.id, result: { sessionId: 'sess-1' } });
  }
  if (m.method === 'session/load') {
    // ההיסטוריה מושמעת שוב לפני התשובה — אסור שתגיע למסך
    up(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED' } });
    return out({ id: m.id, result: {} });
  }
  if (m.method === 'session/set_model' || m.method === 'session/set_mode') return out({ id: m.id, result: {} });
  if (m.method === 'session/prompt') {
    const sid = p.sessionId;
    const text = (p.prompt.find((b) => b.type === 'text') || {}).text || '';
    const done = (stopReason, usage) => out({ id: m.id, result: { stopReason, usage } });
    if (text.endsWith('perm')) {
      const call = { toolCallId: 'c1', name: 'run_command', rawInput: { CommandLine: 'echo hi' }, status: 'pending', kind: 'execute', title: 'echo hi' };
      up(sid, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
      out({ id: 900, method: 'session/request_permission', params: { sessionId: sid, toolCall: call, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
      waitPerm = (r) => {
        const ok = r.outcome.optionId === 'allow';
        up(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'run_command', status: ok ? 'completed' : 'failed', rawOutput: ok ? { output: 'hi' } : {} });
        up(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ok ? 'ran' : 'denied' } });
        done('end_turn', {});
      };
      return;
    }
    if (text.endsWith('slow')) { waitCancel = () => done('cancelled', {}); return; }
    up(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'חושב' } });
    up(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'שלום ' } });
    up(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'עולם' } });
    up(sid, { sessionUpdate: 'tool_call', toolCallId: 'e1', name: 'edit_file', rawInput: { Path: '/x/a.txt' }, status: 'in_progress', kind: 'edit' });
    up(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'e1', name: 'edit_file', status: 'completed', content: [{ type: 'diff', path: '/x/a.txt', oldText: 'hello', newText: 'world' }] });
    up(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' });
    up(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'סיימתי' } });
    return done('end_turn', { inputTokens: 10, outputTokens: 5, cachedReadTokens: 4, cachedWriteTokens: 0, thoughtTokens: 2 });
  }
});
`, { mode: 0o755 });
process.env.AGY_BIN = fake;
process.env.HOME = tmp;   // מטמון פקודות ה-slash נכתב לבית הזמני
const a = createRequire(import.meta.url)('../antigravity-bridge.js');

// מצבי הרשאה
assert.equal(a.acpMode('acceptEdits'), 'accept-edits');
assert.equal(a.acpMode('god'), 'default', 'GOD מקבל כל בקשה בשרת, כדי שהשומר והיומן יחולו');
assert.equal(a.acpMode('manual'), 'default');
assert.equal(a.acpMode('plan'), 'plan');
assert.equal(a.acpMode('bypassPermissions'), 'auto');

// כלים
assert.deepEqual(a.mapTool('run_command', { CommandLine: 'ls' }), ['Bash', { command: 'ls' }]);
assert.deepEqual(a.mapTool('read_file', { Path: '/a' }), ['Read', { file_path: '/a' }]);
assert.deepEqual(a.mapTool('write_file', { Path: '/b', Content: 'hi' }), ['Write', { file_path: '/b', content: 'hi' }]);
assert.deepEqual(a.mapTool('edit_file', { Path: '/c', Target: 'x', Replacement: 'y' })[1], { file_path: '/c', old_string: 'x', new_string: 'y' });

// MCP → ACP
assert.deepEqual(a.acpServers(null), []);
assert.deepEqual(a.acpServers({ pw: { command: 'npx', args: ['pw'], env: { A: 1 } }, web: { type: 'http', url: 'http://x', headers: { H: 'v' } } }), [
  { name: 'pw', command: 'npx', args: ['pw'], env: [{ name: 'A', value: '1' }] },
  { type: 'http', name: 'web', url: 'http://x', headers: [{ name: 'H', value: 'v' }] },
]);

// רשימת המודלים (פלט הטקסט של agy models)
const ms = a._internal.parseModels('Fetching available models...\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\ngemini-pro-orchestrator        Orchestrator (Carbon)\n');
assert.deepEqual(ms.map((m) => m.id), ['agy/gemini-3.8-flash-medium', 'agy/gemini-pro-orchestrator']);

{ // /usage כ-JSON: דליים מובנים, חלון 5 שעות מול שבועי נקבע לפי window
  const j = JSON.stringify({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-11-27T16:41:56Z' }, { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5, reset_time: '2026-11-20T20:00:00Z' }] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-27T17:04:06Z' }] }] } } });
  const u = a._internal.parseUsageJson(j);
  assert.deepEqual(u.windows.map((w) => [w.id, w.kind, w.pct]), [['agy-gemini-weekly', 'weekly_all', 25], ['agy-gemini-session', 'session', 50], ['agy-claude-gpt-weekly', 'weekly_all', 0]]);
  assert.equal(a._internal.parseUsageJson('not json'), null);
  // גיבוי: פלט הטקסט
  assert.equal(a._internal.parseUsage('Gemini Models\tWeekly Limit Remaining\t96%\t2026-11-27T16:41:56Z\n').windows[0].pct, 4);
}

// ---------- תהליך מדומה מול agy acp ----------
const reader = (child) => {
  const lines = []; let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  return lines;
};
const until = async (fn, label) => { for (let i = 0; i < 300; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timeout: ' + label); };
const send = (child, o) => child.stdin.write(JSON.stringify(o) + '\n');
const user = (child, content) => send(child, { type: 'user', message: { role: 'user', content } });
const rpc = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').map(JSON.parse);

const ch = a.spawnAgy({ cwd: tmp, model: 'agy/gemini-3.8-flash-medium', permissionMode: 'acceptEdits', systemPrompt: 'SYS' });
const out = reader(ch);
user(ch, 'היי');
const res = await until(() => out.find((o) => o.type === 'result'), 'turn 1');
assert.equal(res.subtype, 'success');
assert.equal(res.session_id, 'sess-1');
assert.equal(res.result, 'שלום עולם\n\nסיימתי');
assert.deepEqual(res.usage, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 }, 'outputTokens כבר כולל חשיבה');
assert.equal(out.find((o) => o.subtype === 'init').agent, 'antigravity');
assert.equal(out.filter((o) => o.event?.delta?.type === 'thinking_delta').map((o) => o.event.delta.thinking).join(''), 'חושב');
const uses = out.filter((o) => o.event?.content_block?.type === 'tool_use');
assert.equal(uses.length, 1, 'עדכון כפול לא פותח כרטיס שני');
assert.deepEqual(uses[0].event.content_block.input, { file_path: '/x/a.txt', old_string: 'hello', new_string: 'world' }, 'ה-diff של agy ממלא את כרטיס העריכה');
assert.equal(out.filter((o) => o.message?.content?.[0]?.type === 'tool_result').length, 1);
let log = rpc();
assert.deepEqual(log[0].spawn, ['acp']);
assert.deepEqual(log.find((m) => m.method === 'session/set_model').params.modelId, 'gemini-3.8-flash-medium');
assert.equal(log.find((m) => m.method === 'session/set_mode').params.modeId, 'accept-edits');
assert.match(log.find((m) => m.method === 'session/prompt').params.prompt[0].text, /^SYS[\s\S]*היי$/);
assert.deepEqual(a.listCommands(), [{ name: '/goal', desc: 'Run until done', scope: 'Antigravity' }]);

// תור שני: אותו תהליך, בלי פתיח, ותמונה כבלוק ACP
out.length = 0;
user(ch, [{ type: 'text', text: 'שוב' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
await until(() => out.find((o) => o.type === 'result'), 'turn 2');
log = rpc();
assert.equal(log.filter((m) => m.spawn).length, 1, 'תהליך ACP אחד לכל השיחה');
const p2 = log.filter((m) => m.method === 'session/prompt')[1].params.prompt;
assert.deepEqual(p2, [{ type: 'text', text: 'שוב' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }]);

// כרטיס אישור: request_permission → can_use_tool → תשובת השרת → optionId
out.length = 0;
user(ch, 'perm');
const ask = await until(() => out.find((o) => o.type === 'control_request'), 'permission');
assert.equal(ask.request.subtype, 'can_use_tool');
assert.equal(ask.request.tool_name, 'Bash');
assert.deepEqual(ask.request.input, { command: 'echo hi' });
assert.equal(ask.request.permission_suggestions[0].rules[0].ruleContent, 'echo hi');
send(ch, { type: 'control_response', response: { subtype: 'success', request_id: ask.request_id, response: { behavior: 'allow', updatedInput: {}, updatedPermissions: ask.request.permission_suggestions } } });
const r3 = await until(() => out.find((o) => o.type === 'result'), 'perm turn');
assert.equal(r3.result, 'ran');
assert.equal(rpc().find((m) => m.id === 900 && !m.method).result.outcome.optionId, 'allow');
// «אשר תמיד» לאותה פקודה — בלי כרטיס בפעם הבאה
out.length = 0;
user(ch, 'perm');
await until(() => out.find((o) => o.type === 'result'), 'perm again');
assert.ok(!out.some((o) => o.type === 'control_request'), 'כלל «אשר תמיד» חל על אותה פקודה');

// עצירה: session/cancel, והתור נסגר כ-interrupted
out.length = 0;
user(ch, 'slow');
await until(() => rpc().filter((m) => m.method === 'session/prompt').length === 5, 'slow sent');
send(ch, { type: 'control_request', request_id: 'i1', request: { subtype: 'interrupt' } });
const r4 = await until(() => out.find((o) => o.type === 'result'), 'cancel');
assert.equal(r4.subtype, 'interrupted');
assert.equal(r4.is_error, false);
ch.kill();

// המשך בתהליך חדש: session/load, וההיסטוריה המושמעת לא מגיעה למסך
const ch3 = a.spawnAgy({ cwd: tmp, model: 'agy/default', resume: 'sess-1', permissionMode: 'god' });
const out3 = reader(ch3);
user(ch3, 'המשך');
await until(() => out3.find((o) => o.type === 'result'), 'resume');
log = rpc();
assert.equal(log.find((m) => m.method === 'session/load').params.sessionId, 'sess-1');
assert.ok(!out3.some((o) => o.event?.delta?.text === 'REPLAYED'), 'היסטוריה מושמעת נבלעת');
assert.equal(log.filter((m) => m.method === 'session/set_mode').at(-1).params.modeId, 'default');
assert.equal(log.filter((m) => m.method === 'session/prompt').at(-1).params.prompt[0].text, 'המשך', 'שיחה שממשיכה לא מקבלת פתיח שוב');
ch3.kill();

// לא מחובר → כרטיס התחברות (401)
process.env.FAKE_NOAUTH = '1';
const ch2 = a.spawnAgy({ cwd: tmp, model: 'agy/default', env: process.env });
const out2 = reader(ch2);
user(ch2, 'x');
const r2 = await until(() => out2.find((o) => o.type === 'result'), 'noauth');
assert.equal(r2.api_error_status, 401);
assert.match(r2.result, /Authentication required/);
ch2.kill();

fs.rmSync(tmp, { recursive: true, force: true });
console.log('antigravity-bridge ok');
