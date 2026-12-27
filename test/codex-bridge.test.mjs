/**
 * גשר Codex (`codex-bridge.js`) — רשימת מודלים, מיפוי הרשאות, תרגום אירועים,
 * ותור מלא מול CLI מזויף שמדפיס JSONL כמו `codex exec --json`.
 *
 * אירועי ה-JSONL נלקחו מסכמת ה-SDK הרשמי (`@openai/codex-sdk` 0.164.0), והשם
 * `thread.started` אומת גם מול הבינארי עצמו.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const t = runner('גשר Codex');

// CLI מזויף: רושם את argv ואת ה-stdin לקובץ, ומדפיס תור סטנדרטי
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-test-'));
const fake = path.join(dir, 'fake-codex.cjs');
const record = path.join(dir, 'record.json');
fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), stdin: input, solToken: process.env.SOL_MCP_TOKEN }));
  const ev = (o) => console.log(JSON.stringify(o));
  ev({ type: 'thread.started', thread_id: 'thr-1' });
  ev({ type: 'turn.started' });
  ev({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls', aggregated_output: '', status: 'in_progress' } });
  ev({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls', aggregated_output: 'a.txt', exit_code: 0, status: 'completed' } });
  ev({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'סיימתי' } });
  ev({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0 } });
});
`);

fs.chmodSync(fake, 0o755);
process.env.CODEX_BIN = fake;
const { _internal, permFlags, isCodexModel, bareModel, PREFIX, CODEX_GROUP } = require('../codex-bridge.js');
const { parseModels, Translator, CodexChild } = _internal;

// ---------------------------------------------------------------------------
t.section('רשימת מודלים: `codex debug models`');
{
  const out = JSON.stringify({ models: [
    { slug: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
    { slug: 'codex-auto-review', display_name: 'Auto Review', visibility: 'hide', supported_reasoning_levels: [] },
    { slug: '', display_name: 'ריק', visibility: 'list' },
  ] });
  const list = parseModels(out);
  t.eq('רק מודלים גלויים נכנסים לבורר', list.map((m) => m.id), ['codex/gpt-5.5']);
  t.eq('התחילית מופיעה במזהה', isCodexModel(list[0].id), true);
  t.eq('המאמצים נלקחים מהמודל', list[0].efforts, ['low', 'high']);
  t.eq('הקבוצה היא של Codex', list[0].group, CODEX_GROUP);
  t.eq('bareModel מסיר את התחילית', bareModel('codex/gpt-5.5'), 'gpt-5.5');
  t.eq('מודל של Claude אינו של Codex', isCodexModel('claude-opus'), false);
  t.eq('התחילית היא codex/', PREFIX, 'codex/');
}

// ---------------------------------------------------------------------------
t.section('מיפוי הרשאות לסנדבוקס');
{
  t.ok('plan → קריאה בלבד', permFlags('plan').includes('sandbox_mode="read-only"'));
  t.ok('manual → קריאה בלבד (אין מי שיאשר כתיבה)', permFlags('manual').includes('sandbox_mode="read-only"'));
  t.ok('acceptEdits → כתיבה בתוך התיקייה', permFlags('acceptEdits').includes('sandbox_mode="workspace-write"'));
  t.ok('בכל מצב שאינו GOD אין אישורים', permFlags('acceptEdits').includes('approval_policy="never"'));
  t.eq('GOD → בלי סנדבוקס', permFlags('god'), ['--dangerously-bypass-approvals-and-sandbox']);
  t.eq('bypassPermissions → בלי סנדבוקס', permFlags('bypassPermissions'), ['--dangerously-bypass-approvals-and-sandbox']);
}

// ---------------------------------------------------------------------------
t.section('תרגום אירועים לסכמת Claude');
{
  const out = [];
  const child = { sessionId: '', _line: (o) => out.push(o), _err: () => {} };
  const tr = new Translator(child, { cwd: '/x', model: 'codex/gpt-5.5', permissionMode: 'acceptEdits' });
  const feed = (e) => tr.line(JSON.stringify(e));

  feed({ type: 'thread.started', thread_id: 'thr-9' });
  t.eq('מזהה התהליך נלקח מ-thread.started', child.sessionId, 'thr-9');
  t.eq('init מסמן את הסוכן codex', out.find((o) => o.subtype === 'init')?.agent, 'codex');

  feed({ type: 'turn.started' });
  feed({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'exit 1', aggregated_output: '', status: 'in_progress' } });
  feed({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'exit 1', aggregated_output: 'boom', exit_code: 1, status: 'failed' } });
  const res = out.find((o) => o.type === 'user')?.message?.content?.[0];
  t.eq('תוצאת פקודה נכשלת מסומנת כשגיאה', res && res.is_error, true);
  t.eq('תוצאת הפקודה מכילה את הפלט', res && res.content, 'boom');
  const useBlock = out.find((o) => o.type === 'stream_event' && o.event.type === 'content_block_start' && o.event.content_block.type === 'tool_use');
  t.eq('הפקודה נפתחת ככלי Bash', useBlock && useBlock.event.content_block.name, 'Bash');
  t.eq('מזהה הכלי זהה בין הפתיחה לתוצאה', useBlock && useBlock.event.content_block.id, res && res.tool_use_id);

  feed({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'שלום' } });
  const delta = out.find((o) => o.type === 'stream_event' && o.event.delta && o.event.delta.type === 'text_delta');
  t.eq('הודעת הסוכן מגיעה כטקסט', delta && delta.event.delta.text, 'שלום');

  feed({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0 } });
  const result = out.find((o) => o.type === 'result');
  t.eq('התור מסתיים בתוצאה מוצלחת', [result.subtype, result.is_error], ['success', false]);
  t.eq('התוצאה היא הודעת הסוכן האחרונה', result.result, 'שלום');
  t.eq('הקלט בלי המטמון (כמו Claude)', result.usage.input_tokens, 60);
  t.eq('המטמון מדווח בנפרד', result.usage.cache_read_input_tokens, 40);
  t.eq('פלט נשאר כמו שהוא', result.usage.output_tokens, 7);
}

// ---------------------------------------------------------------------------
t.section('כשל בתור');
{
  const out = [];
  const child = { sessionId: '', _line: (o) => out.push(o), _err: () => {} };
  const tr = new Translator(child, { cwd: '/x', model: 'codex/gpt-5.5' });
  tr.line(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }));
  const result = out.find((o) => o.type === 'result');
  t.eq('turn.failed הופך לתוצאת שגיאה', [result.is_error, result.result], [true, 'usage limit reached']);
  t.eq('סימון finished מונע תוצאה כפולה', tr.finished, true);
}

t.section('שגיאת מכסה מובנית עם ניסוח שאינו תואם את הביטוי');
{
  const out = [];
  const tr = new Translator({ sessionId: 'thr-limit', _line: (o) => out.push(o), _err: () => {} }, {});
  tr.line(JSON.stringify({ type: 'turn.failed', error: {
    code: 'usage_limit_reached', message: 'Account blocked', resets_at: 1794906000,
  } }));
  const info = out.find((e) => e.type === 'rate_limit_event')?.rate_limit_info;
  t.eq('קוד מכסה הופך לאות rejected', info?.status, 'rejected');
  t.eq('שעת איפוס מובנית נשמרת', info?.resetsAt, 1794906000000);
  t.eq('טקסט השגיאה נשמר להצגה', info?.message, 'Account blocked');
  t.eq('אות המכסה נשלח לפני סיום התור', out[0].type, 'rate_limit_event');

  const other = [];
  new Translator({ _line: (e) => other.push(e), _err: () => {} }, {}).line(JSON.stringify({
    type: 'turn.failed', error: { message: 'Network disconnected' },
  }));
  t.ok('שגיאת רשת אינה הופכת למכסה', !other.some((e) => e.type === 'rate_limit_event'));
}

// ---------------------------------------------------------------------------
t.section('תור מלא מול CLI מזויף');
{
  const child = new CodexChild({ cwd: dir, model: 'codex/gpt-5.5', effort: 'high', permissionMode: 'acceptEdits', imageDir: dir,
    solMcp: { command: process.execPath, args: ['/sol-mcp.js'], env: { SOL_MCP_TOKEN: 'fixture-token' } },
  });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
  });
  const done = new Promise((resolve) => {
    const iv = setInterval(() => {
      if (lines.some((l) => l.type === 'result')) { clearInterval(iv); resolve(); }
    }, 20);
  });
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'שלום' } }) + '\n');
  await done;

  const rec = JSON.parse(fs.readFileSync(record, 'utf8'));
  const a = rec.argv;
  t.ok('הרצה ראשונה היא exec עם JSON', a[0] === 'exec' && a.includes('--json'));
  t.ok('בלי resume בתור הראשון', !a.includes('resume'));
  t.ok('המודל הוא השם בלי התחילית', a.includes('gpt-5.5') && !a.includes('codex/gpt-5.5'));
  t.ok('המאמץ נשלח כתצורה', a.includes('model_reasoning_effort="high"'));
  const solConfig = a.find((arg) => arg.startsWith('mcp_servers.Sol='));
  t.ok('הסימון מאשר את Sol בלבד', solConfig?.includes('default_tools_approval_mode = "approve"'));
  t.ok('מדיניות הסנדבוקס נשמרת', a.includes('sandbox_mode="workspace-write"') && a.includes('approval_policy="never"'));
  t.ok('האסימון עובר בסביבה בלבד', rec.solToken === 'fixture-token' && !a.some((arg) => arg.includes(rec.solToken)));
  t.ok('הפרומפט נכנס דרך stdin ולא כארגומנט', a[a.length - 1] === '-' && rec.stdin.includes('שלום'));
  t.ok('נתיב לא-git לא עוצר את ההרצה', a.includes('--skip-git-repo-check'));
  const init = lines.find((l) => l.subtype === 'init');
  t.eq('שורת init נושאת את מזהה התהליך', init && init.session_id, 'thr-1');
  t.eq('התוצאה מגיעה לשרת כ-result', lines.at(-1).type, 'result');

  // תור שני: ממשיך את אותו תהליך דרך resume
  lines.length = 0;
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'עוד' } }) + '\n');
  await new Promise((resolve) => {
    const iv = setInterval(() => { if (lines.some((l) => l.type === 'result')) { clearInterval(iv); resolve(); } }, 20);
  });
  const rec2 = JSON.parse(fs.readFileSync(record, 'utf8'));
  t.ok('התור השני הוא exec resume עם המזהה', rec2.argv.includes('resume') && rec2.argv.includes('thr-1'));
  t.ok('האישור ל-Sol נשמר גם בהמשך סשן', rec2.argv.includes(solConfig));
  child.kill();
}

fs.rmSync(dir, { recursive: true, force: true });
t.done();
